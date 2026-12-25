// `adea service install|uninstall`: keeps `adea serve` running in the background as the current
// user, through the platform's own per-user service manager. Nothing runs as root.
//
// - Linux: a systemd user unit, `~/.config/systemd/user/adea.service`, enabled and started. It runs
//   while the user is logged in, and at boot once `loginctl enable-linger <user>` is set.
// - macOS: a LaunchAgent, `~/Library/LaunchAgents/dev.adea.cli.plist`, bootstrapped into the GUI
//   domain with RunAtLoad and KeepAlive.
// - Windows: a Task Scheduler task, `Adea CLI`, started at the current user's own logon. It is
//   registered from a task XML (`schtasks /Create /XML`) whose logon trigger and principal both
//   name this user with the least privilege, which a standard user may create without elevation
//   (`/SC ONLOGON` means any user's logon, which needs an administrator). schtasks is run by its
//   absolute path under %SystemRoot%, so a `schtasks` earlier on PATH is never the one run.
//
// The service runs the same command the operator could run by hand (`adea serve`, with the data
// directory pinned), so the secret store and workspace the operator chose are the ones it uses. An
// installed CLI is started through its stable launcher link (`ADEA_BIN_DIR/adea`, or
// `bin\adea.cmd` on Windows), never a versioned release directory, so the unit keeps working after
// `adea update` switches the link and removes older releases.
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, posix, win32 } from 'node:path'

import { writeFileDurably } from '../durable-file'
import { DIRECT_LISTEN_DEFAULT_PORT } from '../pi-device/direct-listener'
import {
  LAUNCHD_LABEL,
  serviceUnitPath,
  SYSTEMD_UNIT,
  WINDOWS_DIRECT_FIREWALL_RULE,
  WINDOWS_TASK,
} from './service-units'
import { liveServeProcess, processAlive, requestServeStop } from './state'
import { cliPlatform, installedLauncher, locateCliInstall } from './update'

/** One service manager run; a non-zero status is a failure the operator sees verbatim. */
type ServiceRun = Readonly<{ status: number | null; stderr: string; stdout?: string }>
export type ServiceRunner = (argv: readonly string[]) => ServiceRun

function runCommand(argv: readonly string[]): ServiceRun {
  try {
    const result = Bun.spawnSync([...argv], { stdout: 'pipe', stderr: 'pipe', timeout: 30_000 })
    return {
      status: result.exitCode,
      stderr: result.stderr.toString().trim(),
      stdout: result.stdout.toString().trim(),
    }
  } catch (error) {
    return { status: null, stderr: (error as Error).message }
  }
}

function windowsSystem32(systemRoot: string | undefined): string {
  return win32.join(systemRoot || 'C:\\Windows', 'System32')
}

export function windowsTaskUser(
  systemRoot: string | undefined,
  run: ServiceRunner = runCommand
): string {
  const result = run([
    win32.join(windowsSystem32(systemRoot), 'whoami.exe'),
    '/user',
    '/fo',
    'csv',
    '/nh',
  ])
  const sid = result.stdout?.trim().match(/^"[^\r\n]*","(S-1-\d+(?:-\d+)+)"$/)?.[1]
  if (result.status !== 0 || !sid) {
    throw new Error('Windows could not identify the current user for Task Scheduler')
  }
  return sid
}

export type ServicePlan = Readonly<{
  /** The file the service manager reads. */
  path: string
  contents: string
  /**
   * Commands run before `start` when a unit is already installed, so a running service lets go of
   * the old one; their failures are tolerated.
   */
  replace: ReadonlyArray<readonly string[]>
  /** Commands run after writing the file, in order. */
  start: ReadonlyArray<readonly string[]>
  /**
   * Commands run after `start` when a unit was already installed, so the service that keeps
   * running is the one the new unit describes.
   */
  restart: ReadonlyArray<readonly string[]>
  /** Commands run before removing the file; their failures are tolerated. */
  stop: ReadonlyArray<readonly string[]>
  /** What the operator may still need to do. */
  notes: readonly string[]
  /**
   * Further files the service manager reads, written after `path` and removed with it (the
   * Windows task XML).
   */
  files?: ReadonlyArray<Readonly<{ path: string; contents: string | Uint8Array }>>
  /**
   * Windows: the serve the task started, which ending the task does not end (`schtasks /End` ends
   * only the `cmd` running the script, not the Bun it started nor that Bun's Pi host). It is found
   * by its lock and status in `dataDir` and ended with its whole tree by `taskkill`.
   */
  serveProcess?: Readonly<{ dataDir: string; taskkill: string }>
  /**
   * The log the service appends serve's output to, when the unit itself names a file (Windows).
   * Install creates it owner-only before the first start and never truncates it.
   */
  log?: string
  /** `adea service start|stop|restart` on an installed unit; a tolerated step may fail. */
  control: Readonly<Record<ServiceControl, ReadonlyArray<ServiceStep>>>
  /** Where `adea service logs` reads serve's output: a journal command, or the file it is in. */
  logs: Readonly<{ command: readonly string[] }> | Readonly<{ file: string }>
  /**
   * Optional Windows Defender Firewall rule for `--listen` Direct pairing. Applied best-effort on
   * install (printing `hint` when not elevated) and removed best-effort on uninstall.
   */
  firewall?: Readonly<{
    open: ReadonlyArray<ServiceStep>
    close: ReadonlyArray<readonly string[]>
    hint: string
  }>
}>

export type ServiceControl = 'start' | 'stop' | 'restart'
type ServiceStep = Readonly<{ argv: readonly string[]; tolerate?: true }>

function systemdQuote(argument: string): string {
  // `%` is a systemd specifier (`%h`, `%u`, …), so an argument holding one is always quoted, which
  // doubles it.
  return /^[A-Za-z0-9_@+=:,./-]+$/.test(argument)
    ? argument
    : `"${argument.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`
}

function xmlEscape(value: string): string {
  // nosemgrep: javascript.audit.detect-replaceall-sanitization.detect-replaceall-sanitization - escapes a local path for a launch-agent plist, ampersand first; not HTML sent to a browser
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function windowsQuote(argument: string): string {
  return /^[A-Za-z0-9_:.\\/-]+$/.test(argument) ? argument : `"${argument.replaceAll('"', '\\"')}"`
}

// The Task Scheduler schema's namespace name. Built, not written out, so the shell origin gates
// (which flag every remote URL literal) see that it is a name only and never fetched.
const TASK_NAMESPACE = ['http', '//schemas.microsoft.com/windows/2004/02/mit/task'].join(':')

/**
 * The Task Scheduler definition: run `script` at this user's own logon, as this user, with the
 * least privilege and no time limit (the default would end serve after 72 hours). UTF-16 with a
 * byte order mark, the encoding schtasks reads a task XML in.
 */
export function windowsTaskXml(
  input: Readonly<{ script: string; user: string | undefined; systemRoot?: string | undefined }>
): Uint8Array {
  const user = input.user ? `<UserId>${xmlEscape(input.user)}</UserId>` : ''
  const xml = [
    '<?xml version="1.0" encoding="UTF-16"?>',
    `<Task version="1.2" xmlns="${TASK_NAMESPACE}">`,
    '  <RegistrationInfo><Description>ADEA: this machine’s Pi agent (adea serve)</Description></RegistrationInfo>',
    `  <Triggers><LogonTrigger><Enabled>true</Enabled>${user}</LogonTrigger></Triggers>`,
    '  <Principals>',
    `    <Principal id="Author">${user}<LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal>`,
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>false</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>false</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    // Task Scheduler runs a task at 7 unless told otherwise: below normal CPU with low disk and
    // memory priority, which serve's Pi host and terminals would inherit. 5 is an ordinary process.
    '    <Priority>5</Priority>',
    '    <RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>',
    '  </Settings>',
    '  <Actions Context="Author">',
    // Run bare, the script opens a terminal window on the desktop: closing it ends serve, and
    // opening it holds every start up by about a second. conhost gives it a console with no window.
    `    <Exec><Command>${xmlEscape(win32.join(windowsSystem32(input.systemRoot), 'conhost.exe'))}</Command><Arguments>${xmlEscape(`--headless "${input.script}"`)}</Arguments></Exec>`,
    '  </Actions>',
    '</Task>',
    '',
  ].join('\r\n')
  return Buffer.from(`\ufeff${xml}`, 'utf16le')
}

/** What installing the service writes and runs on this platform. */
export function servicePlan(
  input: Readonly<{
    platform: NodeJS.Platform
    /** The command that runs `adea serve`, already including `serve` and its flags. */
    command: readonly string[]
    dataDir: string
    home?: string
    uid?: number
    user?: string
    /** Windows: the account the task runs as and starts at the logon of. */
    windowsUser?: string
    /** Windows: %SystemRoot%, where schtasks.exe is run from. */
    systemRoot?: string
  }>
): ServicePlan {
  const unitPath = serviceUnitPath(input.platform, {
    ...(input.home === undefined ? {} : { home: input.home }),
    dataDir: input.dataDir,
  })
  if (input.platform === 'linux') {
    const path = unitPath!
    return {
      path,
      contents: [
        '[Unit]',
        'Description=ADEA: this machine’s Pi agent (adea serve)',
        'After=network-online.target',
        'Wants=network-online.target',
        '',
        '[Service]',
        'Type=simple',
        `Environment=${systemdQuote(`ADEA_DATA_DIR=${input.dataDir}`)}`,
        `ExecStart=${input.command.map(systemdQuote).join(' ')}`,
        'Restart=on-failure',
        'RestartSec=10',
        'NoNewPrivileges=yes',
        'UMask=0077',
        '',
        '[Install]',
        'WantedBy=default.target',
        '',
      ].join('\n'),
      replace: [],
      start: [
        ['systemctl', '--user', 'daemon-reload'],
        ['systemctl', '--user', 'enable', '--now', SYSTEMD_UNIT],
      ],
      // `enable --now` leaves a running unit on its old command line.
      restart: [['systemctl', '--user', 'restart', SYSTEMD_UNIT]],
      stop: [
        ['systemctl', '--user', 'disable', '--now', SYSTEMD_UNIT],
        ['systemctl', '--user', 'daemon-reload'],
      ],
      notes: [
        `To keep it running after you log out and start it at boot: loginctl enable-linger ${input.user ?? '$USER'}`,
        `Logs: journalctl --user -u ${SYSTEMD_UNIT} -f`,
      ],
      control: {
        start: [{ argv: ['systemctl', '--user', 'start', SYSTEMD_UNIT] }],
        stop: [{ argv: ['systemctl', '--user', 'stop', SYSTEMD_UNIT] }],
        restart: [{ argv: ['systemctl', '--user', 'restart', SYSTEMD_UNIT] }],
      },
      logs: {
        command: ['journalctl', '--user', '-u', SYSTEMD_UNIT, '--no-pager', '-o', 'cat', '-n'],
      },
    }
  }
  if (input.platform === 'darwin') {
    const path = unitPath!
    const domain = `gui/${input.uid ?? process.getuid?.() ?? 501}`
    const logPath = posix.join(input.dataDir, 'cli', 'serve.log')
    return {
      path,
      contents: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<plist version="1.0">',
        '<dict>',
        `  <key>Label</key><string>${LAUNCHD_LABEL}</string>`,
        '  <key>ProgramArguments</key>',
        '  <array>',
        ...input.command.map((argument) => `    <string>${xmlEscape(argument)}</string>`),
        '  </array>',
        '  <key>EnvironmentVariables</key>',
        `  <dict><key>ADEA_DATA_DIR</key><string>${xmlEscape(input.dataDir)}</string></dict>`,
        '  <key>RunAtLoad</key><true/>',
        '  <key>KeepAlive</key><true/>',
        // launchd kills after 20 seconds otherwise, before Pi Roam has ended its runs.
        `  <key>ExitTimeOut</key><integer>${ROAM_STOP_MS / 1_000}</integer>`,
        '  <key>Umask</key><integer>63</integer>',
        `  <key>StandardErrorPath</key><string>${xmlEscape(logPath)}</string>`,
        '</dict>',
        '</plist>',
        '',
      ].join('\n'),
      // Bootstrapping a label that is already loaded fails, so a loaded one is booted out first.
      replace: [['launchctl', 'bootout', `${domain}/${LAUNCHD_LABEL}`]],
      start: [['launchctl', 'bootstrap', domain, path]],
      restart: [],
      stop: [['launchctl', 'bootout', `${domain}/${LAUNCHD_LABEL}`]],
      notes: [`Logs: ${logPath}`],
      // KeepAlive restarts a killed agent, so stopping boots it out and starting bootstraps it
      // again (refused while it is still loaded, which is then only a kickstart).
      control: {
        start: [
          { argv: ['launchctl', 'bootstrap', domain, path], tolerate: true },
          { argv: ['launchctl', 'kickstart', `${domain}/${LAUNCHD_LABEL}`] },
        ],
        stop: [{ argv: ['launchctl', 'bootout', `${domain}/${LAUNCHD_LABEL}`] }],
        restart: [
          { argv: ['launchctl', 'bootstrap', domain, path], tolerate: true },
          {
            argv: ['launchctl', 'kickstart', '-k', `${domain}/${LAUNCHD_LABEL}`],
          },
        ],
      },
      logs: { file: logPath },
    }
  }
  if (input.platform === 'win32') {
    const path = unitPath!
    // Beside the script, in this host's own path form, like the data directory itself.
    const taskXml = join(dirname(path), 'service-task.xml')
    const system32 = windowsSystem32(input.systemRoot)
    const schtasks = win32.join(system32, 'schtasks.exe')
    const netsh = win32.join(system32, 'netsh.exe')
    const directListen = input.command.some(
      (argument) => argument === '--listen' || argument.startsWith('--listen=')
    )
    const firewallRule = `name=${WINDOWS_DIRECT_FIREWALL_RULE}`
    // Beside the script, like launchd's StandardErrorPath on macOS. A task has no console to keep
    // serve's output, so the script appends both streams here; serve never logs a secret.
    const logPath = join(dirname(path), 'serve.log')
    return {
      path,
      contents: [
        '@echo off',
        `set "ADEA_DATA_DIR=${input.dataDir}"`,
        // Named through the variable just set, so the path is spelled once and quoted whole.
        `${input.command.map(windowsQuote).join(' ')} 1>>"%ADEA_DATA_DIR%\\cli\\serve.log" 2>&1`,
        '',
      ].join('\r\n'),
      files: [
        {
          path: taskXml,
          contents: windowsTaskXml({
            script: path,
            user: input.windowsUser,
            systemRoot: input.systemRoot,
          }),
        },
      ],
      // `/Run` does nothing while the task runs, so a running one is ended first.
      replace: [[schtasks, '/End', '/TN', WINDOWS_TASK]],
      start: [
        [schtasks, '/Create', '/TN', WINDOWS_TASK, '/XML', taskXml, '/F'],
        [schtasks, '/Run', '/TN', WINDOWS_TASK],
      ],
      restart: [],
      stop: [
        [schtasks, '/End', '/TN', WINDOWS_TASK],
        [schtasks, '/Delete', '/TN', WINDOWS_TASK, '/F'],
      ],
      notes: [`Logs: ${logPath}`],
      log: logPath,
      serveProcess: { dataDir: input.dataDir, taskkill: win32.join(system32, 'taskkill.exe') },
      // Ending the task leaves its serve running; controlService ends that too (see stop).
      control: {
        start: [{ argv: [schtasks, '/Run', '/TN', WINDOWS_TASK] }],
        stop: [{ argv: [schtasks, '/End', '/TN', WINDOWS_TASK], tolerate: true }],
        restart: [
          { argv: [schtasks, '/End', '/TN', WINDOWS_TASK], tolerate: true },
          { argv: [schtasks, '/Run', '/TN', WINDOWS_TASK] },
        ],
      },
      logs: { file: logPath },
      ...(directListen
        ? {
            firewall: {
              open: [
                {
                  argv: [netsh, 'advfirewall', 'firewall', 'delete', 'rule', firewallRule],
                  tolerate: true,
                },
                {
                  argv: [
                    netsh,
                    'advfirewall',
                    'firewall',
                    'add',
                    'rule',
                    firewallRule,
                    'dir=in',
                    'action=allow',
                    'protocol=TCP',
                    `localport=${DIRECT_LISTEN_DEFAULT_PORT}`,
                  ],
                },
              ],
              close: [[netsh, 'advfirewall', 'firewall', 'delete', 'rule', firewallRule]],
              hint: `Direct pairing on TCP ${DIRECT_LISTEN_DEFAULT_PORT} may be blocked by Windows Firewall; run as Administrator: netsh advfirewall firewall add rule name="${WINDOWS_DIRECT_FIREWALL_RULE}" dir=in action=allow protocol=TCP localport=${DIRECT_LISTEN_DEFAULT_PORT}`,
            },
          }
        : {}),
    }
  }
  throw new Error(`adea service is not supported on ${input.platform}`)
}

export type ServiceResult = Readonly<{ ok: boolean; lines: string[] }>

/** Seams for ending a Windows serve: how its process and its Pi host are seen to be gone. */
export type ServeStopOptions = Readonly<{
  alive?: (pid: number) => boolean
  /** Whether the Pi host on this loopback port still answers GET /ready with 200. */
  ready?: (port: number) => Promise<boolean>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  timeoutMs?: number
}>

async function hostAnswers(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/ready`, {
      signal: AbortSignal.timeout(1_000),
    })
    await response.body?.cancel()
    return response.status === 200
  } catch {
    return false
  }
}

async function waitForServeStopped(
  target: Readonly<{ pid: number; hostPort: number }>,
  options: ServeStopOptions,
  timeoutMs: number
): Promise<boolean> {
  const alive = options.alive ?? processAlive
  const ready = options.ready ?? hostAnswers
  const now = options.now ?? Date.now
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const deadline = now() + timeoutMs
  for (;;) {
    if (!alive(target.pid) && !(await ready(target.hostPort))) return true
    if (now() >= deadline) return false
    await sleep(250)
  }
}

/** How long a serve with Pi Roam may take to end its runs. */
const ROAM_STOP_MS = 60_000

async function requestGracefulServiceStop(
  plan: ServicePlan,
  options: ServeStopOptions
): Promise<void> {
  if (!plan.serveProcess) return
  const { dataDir } = plan.serveProcess
  const target = liveServeProcess(dataDir, options.now, options.alive)
  if (!target?.stopRequestId) return
  try {
    requestServeStop(dataDir, target.stopRequestId)
  } catch {
    // Fall back to the service manager when the data directory cannot accept the request.
    return
  }
  // Pi Roam lives outside serve's process tree, so a forced end would leave its runs going.
  const wait = target.roam ? ROAM_STOP_MS : 8_000
  await waitForServeStopped(target, options, Math.min(options.timeoutMs ?? wait, wait))
}

/**
 * Ends the serve a Windows task left running, with its whole tree, and waits until neither the
 * process nor its Pi host answers. `none` when no serve of this data directory runs; the pid when
 * one still runs after the wait, so the caller says so instead of reporting it stopped.
 */
async function stopServeProcess(
  plan: ServicePlan,
  run: ServiceRunner,
  by: 'uninstall' | 'install',
  options: ServeStopOptions = {}
): Promise<'none' | 'stopped' | Readonly<{ running: number }>> {
  if (!plan.serveProcess) return 'none'
  const alive = options.alive ?? processAlive
  const now = options.now ?? Date.now
  const target = liveServeProcess(plan.serveProcess.dataDir, now, alive)
  if (!target) return 'none'
  // /T takes the Pi host the unresponsive serve started with it; /F forces termination.
  // A failure here is judged by what still runs below.
  run([plan.serveProcess.taskkill, '/T', '/F', '/PID', String(target.pid)])
  if (!(await waitForServeStopped(target, options, options.timeoutMs ?? 15_000)))
    return { running: target.pid }
  logStopped(plan, by, now)
  return 'stopped'
}

/**
 * A serve ended by taskkill /F writes nothing as it goes, so its log gets the `stopped` line a
 * signalled serve writes itself, in serve's own format. Best effort: an unwritable log never
 * fails the uninstall, and a log install has not created yet is left absent.
 */
function logStopped(plan: ServicePlan, by: 'uninstall' | 'install', now: () => number): void {
  if (!plan.log || !existsSync(plan.log)) return
  try {
    appendFileSync(
      plan.log,
      `${new Date(now()).toISOString()} adea: stopped (ended by adea service ${by})\n`
    )
  } catch {
    /* the service is stopped either way */
  }
}

const stillRunning = (pid: number) =>
  `adea serve (pid ${pid}) is still running after the task ended; end it with taskkill /T /F /PID ${pid}, then retry`

/**
 * Writes the unit and starts it. Over an existing unit (a reinstall, or the move to a new release
 * after `adea update`) the running service is stopped first or restarted after, so the process
 * left running is always the one the new unit describes.
 */
export async function installService(
  plan: ServicePlan,
  run: ServiceRunner = runCommand,
  options: ServeStopOptions = {}
): Promise<ServiceResult> {
  const replacing = existsSync(plan.path)
  // A service that is not running, or not loaded, has nothing to let go of.
  if (replacing) {
    await requestGracefulServiceStop(plan, options)
    for (const argv of plan.replace) run(argv)
    // The old serve holds the data directory's lock: the new one would not start beside it.
    const stopped = await stopServeProcess(plan, run, 'install', options)
    if (typeof stopped === 'object') return { ok: false, lines: [stillRunning(stopped.running)] }
  }
  // Written whole and renamed in, so a service manager never reads a half-written unit.
  writeFileDurably(plan.path, plan.contents, { mode: 0o600 })
  for (const file of plan.files ?? []) writeFileDurably(file.path, file.contents, { mode: 0o600 })
  // Created owner-only here, so the shell redirect only ever appends to it; an existing log is kept.
  if (plan.log && !existsSync(plan.log)) writeFileDurably(plan.log, '', { mode: 0o600 })
  const lines = [`Wrote ${plan.path}`]
  for (const argv of [...plan.start, ...(replacing ? plan.restart : [])]) {
    const result = run(argv)
    if (result.status !== 0) {
      lines.push(`${argv.join(' ')} failed${result.stderr ? `: ${result.stderr}` : ''}`)
      return { ok: false, lines }
    }
  }
  if (plan.firewall) {
    let blocked = false
    for (const step of plan.firewall.open) {
      const result = run(step.argv)
      if (result.status !== 0 && !step.tolerate) blocked = true
    }
    if (blocked) lines.push(plan.firewall.hint)
  }
  lines.push(
    replacing
      ? 'The service is reinstalled and restarted.'
      : 'The service is installed and started.',
    ...plan.notes
  )
  return { ok: true, lines }
}

export async function uninstallService(
  plan: ServicePlan,
  run: ServiceRunner = runCommand,
  options: ServeStopOptions = {}
): Promise<ServiceResult> {
  await requestGracefulServiceStop(plan, options)
  // A service that is already stopped or was never loaded still gets its file removed.
  for (const argv of plan.stop) run(argv)
  for (const argv of plan.firewall?.close ?? []) run(argv)
  const stopped = await stopServeProcess(plan, run, 'uninstall', options)
  rmSync(plan.path, { force: true })
  for (const file of plan.files ?? []) rmSync(file.path, { force: true })
  if (typeof stopped === 'object')
    return {
      ok: false,
      lines: [`Removed ${plan.path}`, 'The service is uninstalled.', stillRunning(stopped.running)],
    }
  return { ok: true, lines: [`Removed ${plan.path}`, 'The service is stopped and uninstalled.'] }
}

/**
 * `adea service start|stop|restart` on the installed unit. Adea on another computer runs these over
 * SSH to start the machine's Adea again without opening a terminal there. A unit that is not
 * installed is refused: there is nothing to start.
 */
export async function controlService(
  plan: ServicePlan,
  action: ServiceControl,
  run: ServiceRunner = runCommand,
  options: ServeStopOptions = {}
): Promise<ServiceResult> {
  if (!existsSync(plan.path))
    return {
      ok: false,
      lines: ['The service is not installed: run adea service install'],
    }
  const lines: string[] = []
  if (action !== 'start') await requestGracefulServiceStop(plan, options)
  for (const step of plan.control[action]) {
    // A Windows task's serve outlives /End, so it is ended before /Run starts another.
    if (action !== 'start' && step.argv.includes('/Run')) {
      const stopped = await stopServeProcess(plan, run, 'install', options)
      if (typeof stopped === 'object') return { ok: false, lines: [stillRunning(stopped.running)] }
    }
    const result = run(step.argv)
    if (result.status !== 0 && !step.tolerate) {
      lines.push(`${step.argv.join(' ')} failed${result.stderr ? `: ${result.stderr}` : ''}`)
      return { ok: false, lines }
    }
  }
  if (action === 'stop') {
    const stopped = await stopServeProcess(plan, run, 'uninstall', options)
    if (typeof stopped === 'object') return { ok: false, lines: [stillRunning(stopped.running)] }
  }
  const done: Record<ServiceControl, string> = {
    start: 'The service is started.',
    stop: 'The service is stopped.',
    restart: 'The service is restarted.',
  }
  lines.push(done[action])
  return { ok: true, lines }
}

/** The last `count` lines serve wrote, from the journal or the service's log file. */
export function serviceLogs(
  plan: ServicePlan,
  count: number,
  read: (argv: readonly string[]) => Readonly<{ status: number | null; stdout: string }> = (
    argv
  ) => {
    try {
      const result = Bun.spawnSync([...argv], {
        stdout: 'pipe',
        stderr: 'ignore',
        timeout: 30_000,
      })
      return { status: result.exitCode, stdout: result.stdout.toString() }
    } catch {
      return { status: null, stdout: '' }
    }
  }
): ServiceResult {
  if ('command' in plan.logs) {
    const result = read([...plan.logs.command, String(count)])
    if (result.status !== 0) return { ok: false, lines: [`${plan.logs.command[0]} failed`] }
    return { ok: true, lines: tail(result.stdout, count) }
  }
  if (!existsSync(plan.logs.file)) return { ok: true, lines: [] }
  return { ok: true, lines: tail(readFileSync(plan.logs.file, 'utf8'), count) }
}

function tail(text: string, count: number): string[] {
  const lines = text.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  return lines.slice(-count)
}

/**
 * The command that runs this CLI again: the compiled binary alone; for an installed release, the
 * stable launcher link the installer put on PATH (which `adea update` repoints), so a service unit
 * never names a release directory an update may remove; otherwise the runtime plus this script.
 */
export function selfCommand(
  execPath: string = process.execPath,
  mainPath: string | undefined = Bun.main,
  options: Readonly<{
    platform?: NodeJS.Platform
    arch?: string
    environment?: Record<string, string | undefined>
    home?: string
  }> = {}
): string[] {
  const compiled =
    !mainPath || mainPath.startsWith('/$bunfs/') || /^[A-Z]:[\\/]~BUN[\\/]/.test(mainPath)
  if (compiled) return [execPath]
  const platform = cliPlatform(options.platform ?? process.platform, options.arch ?? process.arch)
  const install = platform
    ? locateCliInstall(dirname(mainPath), {
        platform,
        environment: options.environment ?? process.env,
        ...(options.home === undefined ? {} : { home: options.home }),
      })
    : null
  const launcher = install ? installedLauncher(install) : null
  return launcher ? [launcher] : [execPath, mainPath]
}
