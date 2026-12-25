// The Docker Sandboxes CLI (`sbx`) as the Sandbox provider (adea#329) runs it: one bounded child
// per call, argv only (never shell text), and an environment built from a short allowlist.
//
// - Every child gets the telemetry opt-outs, `SBX_NO_TELEMETRY=1` among them.
// - No child gets `SSH_AUTH_SOCK` (or any SSH agent variable): sbx forwards the agent of whichever
//   client creates, starts or joins a sandbox, so a guest never sees the person's SSH keys through
//   ADEA. The person's own `sbx` settings still apply to sandboxes they start themselves.
// - Only stable verbs are used: create, run -d, exec, stop, rm --force, port, cp, inspect, ls.
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'

import {
  findExecutable,
  fileProbe,
  readHostFacts,
  toolEnv,
  type HostFacts,
} from '../../../prerequisites/host'
import { withTelemetryOptOut } from '../../../telemetry-opt-out'

export type SbxResult = Readonly<{ exitCode: number; stdout: string; stderr: string }>

type SbxRunOptions = Readonly<{
  /** Written to the child's stdin, then closed. */
  stdin?: string
  timeoutMs?: number
  signal?: AbortSignal
  /** How much stdout to keep (4 MiB by default); past it the call fails, never cut silently. */
  maxOutput?: number
  /** `latin1` keeps stdout byte for byte (one character per byte), for output that is not text. */
  stdoutEncoding?: 'latin1'
}>

/** Runs `sbx <args>`; resolves with its exit code and output, rejects only when it cannot start. */
export type SbxRun = (args: readonly string[], options?: SbxRunOptions) => Promise<SbxResult>

/** What `sbx` may read from ADEA's environment: where it keeps its state, and its sign-in store. */
const SBX_ENV_KEEP = [
  'USER',
  'LOGNAME',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  // The Secret Service that holds the Docker sign-in on a Linux desktop.
  'DBUS_SESSION_BUS_ADDRESS',
  'ProgramData',
  'windir',
  'ComSpec',
  'PATHEXT',
] as const

/** Never passed to `sbx`, whatever else changes: the guest must not reach the person's agent. */
const SBX_ENV_DROP = ['SSH_AUTH_SOCK', 'SSH_AGENT_PID'] as const

/** The child environment for `sbx`: tool PATH, HOME, locale, its state dirs, and the opt-outs. */
export function sbxChildEnv(facts: HostFacts): Record<string, string> {
  const env: Record<string, string> = toolEnv(facts)
  for (const name of SBX_ENV_KEEP) {
    const value = facts.env[name]
    if (value) env[name] = value
  }
  // Sizing settings Docker documents as environment variables (root and clone volume sizes).
  for (const [name, value] of Object.entries(facts.env))
    if (name.startsWith('DOCKER_SANDBOXES_') && value) env[name] = value
  for (const name of SBX_ENV_DROP) delete env[name]
  return withTelemetryOptOut(env)
}

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_OUTPUT = 4 * 1024 * 1024

/** Where `sbx` lands after an install, before the app's PATH knows about it: also for its check. */
export function sbxExtraDirs(facts: HostFacts): string[] {
  if (facts.platform === 'win32' && facts.env.LOCALAPPDATA)
    return [
      `${facts.env.LOCALAPPDATA}\\Microsoft\\WinGet\\Links`,
      `${facts.env.LOCALAPPDATA}\\DockerSandboxes\\bin`,
    ]
  return []
}

/** The `sbx` on this machine, or undefined. */
export function findSbx(facts: HostFacts = readHostFacts()): string | undefined {
  return findExecutable(facts, ['sbx'], fileProbe, sbxExtraDirs(facts))
}

/** Starts a Sandbox CLI command with the same restricted environment for streaming and bounded calls. */
export function spawnSbx(executable: string, args: readonly string[], facts: HostFacts) {
  return spawn(executable, args, {
    // The first call can start Docker's own background service, which outlives the app: in the
    // app's folder it would stop updates on Windows.
    cwd: homedir(),
    env: sbxChildEnv(facts),
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
  })
}

/** The real runner: finds `sbx` on each call (an install may have just put it there). */
export function createSbxRunner(facts: HostFacts = readHostFacts()): SbxRun {
  return (args, options = {}) =>
    new Promise((resolve, reject) => {
      const executable = findSbx(facts)
      if (!executable) {
        reject(new Error('Docker Sandboxes (sbx) is not installed'))
        return
      }
      const child = spawnSbx(executable, args, facts)
      // Kept as bytes until the end: a character split over two chunks decodes only as a whole.
      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let stdoutBytes = 0
      let stderrBytes = 0
      const stdoutText = () =>
        Buffer.concat(stdoutChunks).toString(options.stdoutEncoding ?? 'utf8')
      const stderrText = () => Buffer.concat(stderrChunks).toString('utf8')
      // Output past the cap is cut, and a cut answer is never a success: a delete's export must
      // not write a truncated patch and call the work saved.
      let cut = false
      child.stdout.on('data', (chunk: Buffer) => {
        if (stdoutBytes < (options.maxOutput ?? MAX_OUTPUT)) {
          stdoutChunks.push(chunk)
          stdoutBytes += chunk.byteLength
        } else cut = true
      })
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderrBytes >= MAX_OUTPUT) return
        stderrChunks.push(chunk)
        stderrBytes += chunk.byteLength
      })
      let settled = false
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        fn()
      }
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish(() =>
          resolve({
            exitCode: 124,
            stdout: stdoutText(),
            stderr: `${stderrText()}\nsbx timed out`,
          })
        )
      }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
      const onAbort = () => {
        child.kill('SIGTERM')
        finish(() => reject(options.signal?.reason ?? new Error('cancelled')))
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
      child.on('error', (error) => finish(() => reject(error)))
      child.on('close', (code) =>
        finish(() =>
          resolve(
            cut && code === 0
              ? {
                  exitCode: 125,
                  stdout: stdoutText(),
                  stderr: `${stderrText()}\nsbx output was cut short`,
                }
              : { exitCode: code ?? -1, stdout: stdoutText(), stderr: stderrText() }
          )
        )
      )
      // A child that ends before it read its input breaks the pipe; its exit code says why.
      child.stdin.on('error', () => undefined)
      child.stdin.end(options.stdin ?? '')
    })
}

/**
 * `sbx` keeps its Docker sign-in in the OS keychain: while the login keyring is locked (a Linux
 * machine after a reboot with no graphical login, #348) every create and list fails with "the OS
 * keychain is locked".
 */
export const SBX_KEYRING_LOCKED = /(?:keychain|keyring)[^\n]{0,40}\blocked\b/i
export const KEYRING_LOCKED_MESSAGE = 'Unlock your login keyring to use Docker Sandboxes.'
