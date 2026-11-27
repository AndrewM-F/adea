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
// directory pinned), so the secret store and workspace the operator chose are the ones it uses. An
// installed CLI is started through its stable launcher link (`ADEA_BIN_DIR/adea`, or
// `bin\adea.cmd` on Windows), never a versioned release directory, so the unit keeps working after
// `adea update` switches the link and removes older releases.
import { existsSync, rmSync } from 'node:fs'
import { dirname, posix } from 'node:path'

import { writeFileDurably } from '../durable-file'
import { LAUNCHD_LABEL, serviceUnitPath, SYSTEMD_UNIT, WINDOWS_TASK } from './service-units'
import { cliPlatform, installedLauncher, locateCliInstall } from './update'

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
}>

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
    }
  }
  if (input.platform === 'win32') {
    const path = unitPath!
    return {
      path,
      contents: [
        '@echo off',
        `set "ADEA_DATA_DIR=${input.dataDir}"`,
        input.command.map(windowsQuote).join(' '),
        '',
      ].join('\r\n'),
      // `/Run` does nothing while the task runs, so a running one is ended first.
      replace: [['schtasks', '/End', '/TN', WINDOWS_TASK]],
      start: [
        ['schtasks', '/Create', '/TN', WINDOWS_TASK, '/SC', 'ONLOGON', '/TR', path, '/F'],
        ['schtasks', '/Run', '/TN', WINDOWS_TASK],
      ],
      restart: [],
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

/**
 * Writes the unit and starts it. Over an existing unit (a reinstall, or the move to a new release
 * after `adea update`) the running service is stopped first or restarted after, so the process
 * left running is always the one the new unit describes.
 */
export function installService(plan: ServicePlan, run: ServiceRunner = runCommand): ServiceResult {
  const replacing = existsSync(plan.path)
  // A service that is not running, or not loaded, has nothing to let go of.
  if (replacing) for (const argv of plan.replace) run(argv)
  // Written whole and renamed in, so a service manager never reads a half-written unit.
  writeFileDurably(plan.path, plan.contents, { mode: 0o600 })
  const lines = [`Wrote ${plan.path}`]
  for (const argv of [...plan.start, ...(replacing ? plan.restart : [])]) {
    const result = run(argv)
    if (result.status !== 0) {
      lines.push(`${argv.join(' ')} failed${result.stderr ? `: ${result.stderr}` : ''}`)
      return { ok: false, lines }
    }
  }
  lines.push(
    replacing
      ? 'The service is reinstalled and restarted.'
      : 'The service is installed and started.',
    ...plan.notes
  )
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
