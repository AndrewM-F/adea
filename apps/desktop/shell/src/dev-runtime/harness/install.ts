// One-click install of a harness for a person (Pi, Codex, Claude Code and the rest of
// `HARNESS_CATALOG`), from the dev view and Settings.
//
// ADEA bundles and pins no harness. An install runs the harness's own official installer, the same
// command its project tells a person to paste into a terminal (or its npm package, for a harness
// that ships only there), so the result is an ordinary user install: it lands where that installer
// puts it, discovery finds it like any other harness, the person can run it from their own
// terminal, and it updates from Settings like any other harness.
//
// Some installers ask before they do something (Pi asks before it installs Node) and read the
// answer from a terminal, refusing to run without one. The person already said yes by pressing
// Install, so an installer runs in a pseudo-terminal and every yes/no question it asks is answered
// yes. Nothing a caller sends reaches the command line: the command comes from the catalog, and
// only the exit code crosses back.
import { envPath } from '../../env-path'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'

import type {
  DevError,
  HarnessInstallStatus,
  InstallableHarnessId,
} from '../../../../../../packages/types/src/dev-runtime'
import {
  harnessCatalogEntry,
  harnessInstallable,
  type HarnessInstallMethod,
} from '../../../../../../packages/types/src/harness-catalog'
import type { DevScope } from '../authority'
import { installLane, machineInstallerLanes, type InstallerLanes } from './installer-lanes'
import { prependPath } from '../discovery/probe'
import { withTelemetryOptOut } from '../../telemetry-opt-out'
import { devError } from '../dev-error'

/** An installer downloads the harness and maybe its runtime; ten minutes covers a slow link. */
const INSTALL_TIMEOUT_MS = 10 * 60_000
/** A yes/no question an installer asks (`Install Node.js now? [Y/n]`, `Continue? (y/N)`). */
const YES_NO_PROMPT = /[[(]\s*y(?:es)?\s*\/\s*n(?:o)?\s*[\])]/i
/** Where a GUI launch finds curl, sh, npm and Homebrew; a GUI app has no shell PATH. */
const POSIX_SYSTEM_DIRS = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
]

/**
 * How the POSIX script command says that no installer ran. Piping curl straight into the shell
 * loses a failed download: the shell reads nothing and exits 0, as if it had installed something.
 */
const NO_CURL_EXIT = 96
const DOWNLOAD_FAILED_EXIT = 97
/** npm exits with -EACCES when it may not write to its global folder. */
const NPM_NO_ACCESS_EXIT = 243

export type HarnessInstallRunner = (harnessId: InstallableHarnessId) => Promise<void>

function isDevError(value: unknown): value is DevError {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as DevError).code === 'string' &&
    typeof (value as DevError).message === 'string'
  )
}

/** Single-quotes a catalog value for `sh -c`; catalog values never hold a quote, but be exact. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/** The fixed argv and environment for an install method on this platform, or undefined. */
export function harnessInstallCommand(
  method: HarnessInstallMethod,
  platform: NodeJS.Platform = process.platform
): Readonly<{ argv: readonly string[]; env: Readonly<Record<string, string>> }> | undefined {
  if (method.kind === 'npm') {
    const argv = ['install', '-g', `${method.package}@latest`]
    return platform === 'win32'
      ? { argv: ['npm.cmd', ...argv], env: {} }
      : { argv: ['npm', ...argv], env: {} }
  }
  if (platform === 'win32') {
    if (!method.windowsUrl) return undefined
    return {
      argv: [
        'powershell',
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `irm ${method.windowsUrl} | iex`,
      ],
      env: method.env ?? {},
    }
  }
  const args = method.args?.length ? ` -s -- ${method.args.map(shellQuote).join(' ')}` : ''
  return {
    argv: [
      '/bin/sh',
      '-c',
      `command -v curl >/dev/null || exit ${NO_CURL_EXIT}; ` +
        `script=$(curl -fsSL ${shellQuote(method.url)}) || exit ${DOWNLOAD_FAILED_EXIT}; ` +
        `printf '%s\\n' "$script" | ${method.shell}${args}`,
    ],
    env: method.env ?? {},
  }
}

/**
 * Runs a harness's official installer and resolves when it exits 0. POSIX runs it in a
 * pseudo-terminal so its yes/no questions can be answered; Windows pipes the answers in.
 */
function runHarnessInstaller(
  harnessId: InstallableHarnessId,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}
): Promise<void> {
  const platform = options.platform ?? process.platform
  const entry = harnessCatalogEntry(harnessId)
  const command = entry?.install ? harnessInstallCommand(entry.install, platform) : undefined
  if (!entry || !command)
    return Promise.reject(devError('capability_unavailable', `${harnessId} has no installer here`))
  return runInstallerCommand(command, {
    name: entry.displayName,
    npm: entry.install?.kind === 'npm',
    platform,
    ...(options.env ? { env: options.env } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  })
}

/**
 * Runs one installer command and resolves when it exits 0. Exported for tests, which run a local
 * script in place of a download.
 */
export function runInstallerCommand(
  command: Readonly<{ argv: readonly string[]; env: Readonly<Record<string, string>> }>,
  options: Readonly<{
    name: string
    npm: boolean
    platform: NodeJS.Platform
    env?: NodeJS.ProcessEnv
    timeoutMs?: number
  }>
): Promise<void> {
  const { name, npm, platform } = options
  const env = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? INSTALL_TIMEOUT_MS
  const failed = (code: number | null): DevError => {
    if (npm && code === 127)
      return devError(
        'capability_unavailable',
        `${name} installs with npm, and npm was not found. Install Node.js first.`
      )
    if (npm && code === NPM_NO_ACCESS_EXIT)
      return devError(
        'capability_unavailable',
        `${name} installs with npm, and npm can’t write to its global folder.`
      )
    if (!npm && platform !== 'win32') {
      if (code === NO_CURL_EXIT)
        return devError(
          'capability_unavailable',
          `${name} installs with curl, and curl was not found. Install curl first.`
        )
      if (code === DOWNLOAD_FAILED_EXIT)
        return devError('remote_unavailable', `the ${name} installer could not be downloaded`, true)
    }
    return devError('unavailable', `the ${name} installer exited with ${code}`, true)
  }
  const notStarted = (): DevError =>
    npm
      ? devError(
          'capability_unavailable',
          `${name} installs with npm, and npm was not found. Install Node.js first.`
        )
      : devError('spawn_failed', `the ${name} installer could not start`, true)
  if (platform === 'win32') return runPiped(command, env, timeoutMs, failed, notStarted, name)
  // npm-installed harnesses are found again with the npm that Pi's installer may have set up.
  const path = prependPath(
    [...POSIX_SYSTEM_DIRS, `${homedir()}/.local/share/pi-node/bin`],
    envPath(env)
  )
  const [program, ...args] = command.argv
  return new Promise((resolve, reject) => {
    let tail = ''
    let settled = false
    let proc: ReturnType<typeof Bun.spawn> | undefined
    const settle = (error?: DevError): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve()
    }
    const timer = setTimeout(() => {
      proc?.kill('SIGTERM')
      settle(devError('timeout', `the ${name} installer did not finish in time`, true))
    }, timeoutMs)
    const decoder = new TextDecoder()
    try {
      proc = Bun.spawn([program!, ...args], {
        env: withTelemetryOptOut({
          ...env,
          ...command.env,
          PATH: path,
          TERM: env.TERM ?? 'xterm-256color',
        }),
        terminal: {
          cols: 120,
          rows: 40,
          data(terminal, data) {
            // Answer each question once: keep only the text after the last answered prompt.
            tail = (tail + decoder.decode(data, { stream: true })).slice(-512)
            if (YES_NO_PROMPT.test(tail)) {
              tail = ''
              terminal.write('y\n')
            }
          },
        },
      })
    } catch {
      settle(notStarted())
      return
    }
    void proc.exited.then(
      (code) => settle(code === 0 ? undefined : failed(code)),
      () => settle(notStarted())
    )
  })
}

function runPiped(
  command: Readonly<{ argv: readonly string[]; env: Readonly<Record<string, string>> }>,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  failed: (code: number | null) => DevError,
  notStarted: () => DevError,
  name: string
): Promise<void> {
  const [program, ...args] = command.argv
  return new Promise((resolve, reject) => {
    const child = spawn(program!, args, {
      stdio: ['pipe', 'ignore', 'ignore'],
      env: withTelemetryOptOut({ ...env, ...command.env }),
    })
    // Answers any question the script reads from standard input.
    child.stdin?.end('y\r\ny\r\ny\r\n')
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      reject(devError('timeout', `the ${name} installer did not finish in time`, true))
    }, timeoutMs)
    child.once('error', () => {
      clearTimeout(timer)
      reject(notStarted())
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(failed(code))
    })
  })
}

export type InstalledHarness = Readonly<{ installationId: string; version?: string }>

export type HarnessInstallerInput = Readonly<{
  scope: DevScope
  now?: () => number
  /** The platform deciding which harnesses install here; tests pass their own. */
  platform?: NodeJS.Platform
  /** Runs the official installer; tests pass their own. */
  run?: HarnessInstallRunner
  /** Probes the machine again so the new install is discovered; only this harness is executed. */
  rescan: (harnessId: InstallableHarnessId) => Promise<unknown>
  /** The harness as discovery last saw it installed here, if it is. */
  installed: (harnessId: InstallableHarnessId) => InstalledHarness | undefined
  /** Told when an install finishes, either way. */
  onSettled?: (status: HarnessInstallStatus) => void
  /** Orders runs of the same package manager (installer-lanes.ts); tests pass their own. */
  lanes?: InstallerLanes
}>

export type HarnessInstaller = Readonly<{
  /** Pure read: discovery decides `ready`; an install in flight or its failure decides the rest. */
  status(harnessId: InstallableHarnessId): HarnessInstallStatus
  /**
   * Starts the install unless the harness is installed or one is already running, and answers
   * at once; `status` reports the outcome. Throws only for a harness ADEA cannot install here.
   */
  install(harnessId: InstallableHarnessId): HarnessInstallStatus
  /** Every install in flight, for a caller that wants to wait (tests). */
  settled(): Promise<void>
}>

export function createHarnessInstaller(input: HarnessInstallerInput): HarnessInstaller {
  const now = input.now ?? Date.now
  const run = input.run ?? ((harnessId) => runHarnessInstaller(harnessId))
  const platform = input.platform ?? process.platform
  const lanes = input.lanes ?? machineInstallerLanes
  const inFlight = new Map<string, Promise<void>>()
  const failures = new Map<string, Readonly<{ code: DevError['code']; message: string }>>()

  function status(harnessId: InstallableHarnessId): HarnessInstallStatus {
    const base = { scope: input.scope, harnessId, observedAt: new Date(now()).toISOString() }
    let found: InstalledHarness | undefined
    try {
      found = input.installed(harnessId)
    } catch {
      // An unreadable inventory has nothing installed to report (fail closed).
    }
    if (found)
      return {
        ...base,
        state: 'ready',
        installationId: found.installationId,
        ...(found.version !== undefined ? { version: found.version } : {}),
      }
    if (inFlight.has(harnessId)) return { ...base, state: 'installing' }
    const failure = failures.get(harnessId)
    if (failure)
      return {
        ...base,
        state: 'failed',
        lastErrorCode: failure.code,
        lastError: failure.message.slice(0, 512),
      }
    return { ...base, state: 'absent' }
  }

  function install(harnessId: InstallableHarnessId): HarnessInstallStatus {
    if (!harnessInstallable(harnessId, platform))
      throw devError('capability_unavailable', `ADEA cannot install ${harnessId} on this device`)
    const current = status(harnessId)
    if (current.state === 'ready' || current.state === 'installing') return current
    const name = harnessCatalogEntry(harnessId)?.displayName ?? harnessId
    failures.delete(harnessId)
    // Started on the next microtask, so the job is in flight before a runner that throws at once
    // could settle it.
    const job = Promise.resolve().then(async () => {
      try {
        // Another harness's npm install waits its turn; a script installer runs at once.
        await lanes.run(installLane(harnessCatalogEntry(harnessId)?.install, harnessId), () =>
          run(harnessId)
        )
        await input.rescan(harnessId)
        if (!input.installed(harnessId))
          failures.set(harnessId, {
            code: 'not_found',
            message: `${name} installed, but ADEA could not find it on this device`,
          })
      } catch (error) {
        failures.set(
          harnessId,
          isDevError(error)
            ? { code: error.code, message: error.message }
            : { code: 'unavailable', message: `the ${name} install failed` }
        )
      } finally {
        inFlight.delete(harnessId)
        input.onSettled?.(status(harnessId))
      }
    })
    inFlight.set(harnessId, job)
    return status(harnessId)
  }

  return {
    status,
    install,
    settled: async () => {
      await Promise.all(inFlight.values())
    },
  }
}
