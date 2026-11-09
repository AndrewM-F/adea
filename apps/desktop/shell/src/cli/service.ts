// `adea service install|uninstall`: keeps `adea serve` running in the background as the current
// user, through the platform's own per-user service manager. Nothing runs as root.
//
// - Linux: a systemd user unit, `~/.config/systemd/user/adea.service`, enabled and started. It runs
//   while the user is logged in, and at boot once `loginctl enable-linger <user>` is set.
// - macOS: a LaunchAgent, `~/Library/LaunchAgents/dev.adea.cli.plist`, bootstrapped into the GUI
//   domain with RunAtLoad and KeepAlive.
// - Windows: a Task Scheduler task, `Adea CLI`, started at logon.
//
// The service runs the same command the operator could run by hand (`adea serve`, with the data
// directory pinned), so the secret store and workspace the operator chose are the ones it uses.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const SYSTEMD_UNIT = 'adea.service'
const LAUNCHD_LABEL = 'dev.adea.cli'
const WINDOWS_TASK = 'Adea CLI'

/** One service manager run; a non-zero status is a failure the operator sees verbatim. */
type ServiceRun = Readonly<{ status: number | null; stderr: string }>
export type ServiceRunner = (argv: readonly string[]) => ServiceRun

function runCommand(argv: readonly string[]): ServiceRun {
  try {
    const result = Bun.spawnSync([...argv], { stdout: 'ignore', stderr: 'pipe', timeout: 30_000 })
    return { status: result.exitCode, stderr: result.stderr.toString().trim() }
  } catch (error) {
    return { status: null, stderr: (error as Error).message }
  }
}

export type ServicePlan = Readonly<{
  /** The file the service manager reads. */
  path: string
  contents: string
  /** Commands run after writing the file, in order. */
  start: ReadonlyArray<readonly string[]>
  /** Commands run before removing the file; their failures are tolerated. */
  stop: ReadonlyArray<readonly string[]>
  /** What the operator may still need to do. */
  notes: readonly string[]
}>

function systemdQuote(argument: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(argument)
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
  }>
): ServicePlan {
  const home = input.home ?? homedir()
  if (input.platform === 'linux') {
    const path = join(home, '.config', 'systemd', 'user', SYSTEMD_UNIT)
    return {
      path,
      contents: [
        '[Unit]',
        'Description=Adea: this machine’s Pi agent (adea serve)',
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
      start: [
        ['systemctl', '--user', 'daemon-reload'],
        ['systemctl', '--user', 'enable', '--now', SYSTEMD_UNIT],
      ],
      stop: [
        ['systemctl', '--user', 'disable', '--now', SYSTEMD_UNIT],
        ['systemctl', '--user', 'daemon-reload'],
      ],
      notes: [
        `To keep it running after you log out and start it at boot: loginctl enable-linger ${input.user ?? '$USER'}`,
        `Logs: journalctl --user -u ${SYSTEMD_UNIT} -f`,
      ],
    }
  }
  if (input.platform === 'darwin') {
    const path = join(home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`)
    const domain = `gui/${input.uid ?? process.getuid?.() ?? 501}`
    const logPath = join(input.dataDir, 'cli', 'serve.log')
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
        '  <key>Umask</key><integer>63</integer>',
        `  <key>StandardErrorPath</key><string>${xmlEscape(logPath)}</string>`,
        '</dict>',
        '</plist>',
        '',
      ].join('\n'),
      start: [['launchctl', 'bootstrap', domain, path]],
      stop: [['launchctl', 'bootout', `${domain}/${LAUNCHD_LABEL}`]],
      notes: [`Logs: ${logPath}`],
    }
  }
  if (input.platform === 'win32') {
    const path = join(input.dataDir, 'cli', 'service.cmd')
    return {
      path,
      contents: [
        '@echo off',
        `set "ADEA_DATA_DIR=${input.dataDir}"`,
        input.command.map(windowsQuote).join(' '),
        '',
      ].join('\r\n'),
      start: [
        ['schtasks', '/Create', '/TN', WINDOWS_TASK, '/SC', 'ONLOGON', '/TR', path, '/F'],
        ['schtasks', '/Run', '/TN', WINDOWS_TASK],
      ],
      stop: [
        ['schtasks', '/End', '/TN', WINDOWS_TASK],
        ['schtasks', '/Delete', '/TN', WINDOWS_TASK, '/F'],
      ],
      notes: [],
    }
  }
  throw new Error(`adea service is not supported on ${input.platform}`)
}

export type ServiceResult = Readonly<{ ok: boolean; lines: string[] }>

export function installService(plan: ServicePlan, run: ServiceRunner = runCommand): ServiceResult {
  mkdirSync(dirname(plan.path), { recursive: true, mode: 0o700 })
  writeFileSync(plan.path, plan.contents, { mode: 0o600 })
  const lines = [`Wrote ${plan.path}`]
  for (const argv of plan.start) {
    const result = run(argv)
    if (result.status !== 0) {
      lines.push(`${argv.join(' ')} failed${result.stderr ? `: ${result.stderr}` : ''}`)
      return { ok: false, lines }
    }
  }
  lines.push('The service is installed and started.', ...plan.notes)
  return { ok: true, lines }
}

export function uninstallService(
  plan: ServicePlan,
  run: ServiceRunner = runCommand
): ServiceResult {
  // A service that is already stopped or was never loaded still gets its file removed.
  for (const argv of plan.stop) run(argv)
  rmSync(plan.path, { force: true })
  return { ok: true, lines: [`Removed ${plan.path}`, 'The service is stopped and uninstalled.'] }
}

/**
 * The command that runs this CLI again: the compiled binary alone, or the runtime plus this
 * script for a repo run.
 */
export function selfCommand(
  execPath: string = process.execPath,
  mainPath: string | undefined = Bun.main
): string[] {
  const compiled =
    !mainPath || mainPath.startsWith('/$bunfs/') || /^[A-Z]:[\\/]~BUN[\\/]/.test(mainPath)
  return compiled ? [execPath] : [execPath, mainPath]
}
