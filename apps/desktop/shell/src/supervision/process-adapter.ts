// The real (packaged-lane) SupervisionAdapter for desktop platforms: turns the
// supervision engine's deterministic seam into actual process side effects —
// spawn, observe, signal. `supervisor.ts` keeps every decision on the seam so
// restart policy and PID-reuse races stay unit-testable; this adapter is the
// only place real OS state enters (packaged smoke lane, M10 #185/#34).
//
// On Windows, a bounded CIM query observes creation-time ticks and the full
// executable path from one process row; no process group is invented.
// On POSIX, identity observations use `ps` (the same source the terminal sidecar's
// self-recorded start identity uses):
// - `lstart=` — process start time; a reused PID gets a new start identity.
//   Resolution is one second, which is the same fidelity the sidecar records;
//   the durable launch record plus generation fencing bound any same-second
//   same-binary reuse residual.
// - `comm=` — the executable path; a swapped artifact at the same start
//   identity breaks the ownership proof.
// - `pgid=` — observable process group; joins the ownership proof when
//   present. This adapter does not setpgid (no portable setsid on darwin), so
//   the recorded group is the child's real observed group, not a fresh one.
// Every field is validated against its expected row shape (macOS ps can
// intermittently print header lines) and an unparseable observation fails
// closed to `null` — an identity is never guessed.
//
// No secrets, paths beyond the resolved command, or output content ever enter
// the audit trail: the adapter returns identity facts only.
import { signalHostProcess } from '../flatpak-host'
import { envValue } from '../env-path'
import { closeSync, mkdirSync, openSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

import { captureOutput } from './capture'
import { observeWindowsProcessIdentity } from './windows-process-identity'
import type { ComponentSpec } from './component-manifest'
import type { ProcessIdentity } from './records'
import type { CurrentProcessIdentity, SupervisionAdapter } from './supervisor'

/** What the packaging lane resolves for one component: the exact argv to
 *  launch plus optional environment/cwd. The production manifest lane owns
 *  install-location resolution; this type is the seam the smoke and the
 *  packaged lane both fill. */
export type ComponentCommand = {
  argv: string[]
  env?: Record<string, string>
  cwd?: string
  /** Where the child's stdout and stderr go, appended, owner-only. Without it both are discarded. */
  logFile?: string
}

/** A component log past this size is moved to `<file>.1` (replacing the older one) at the next launch. */
export const COMPONENT_LOG_ROTATE_BYTES = 5 * 1024 * 1024

/** Opens a component's log for appending, rotating it once when it is too large. */
export function openComponentLog(file: string): number {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  try {
    if (statSync(file).size > COMPONENT_LOG_ROTATE_BYTES) renameSync(file, `${file}.1`)
  } catch {
    // No log yet.
  }
  return openSync(file, 'a', 0o600)
}

/** Env keys a component child may inherit from the shell process — the same
 *  positive allowlist the terminal spawn lane fences with (docs/specs/
 *  dev-runtime.md, "Shell integration and input": the environment starts from
 *  a positive allowlist). */
const INHERIT_ENV_ALLOWLIST = [
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'SHELL',
  'PATH',
] as const

/**
 * The component spawn environment is a positive allowlist, never an inherited
 * whole (issue #33: unbounded environment inheritance is rejected). Only
 * allowlisted host keys are rebuilt, then the packaging lane's declared
 * component additions are layered on top; every other inherited key —
 * secret-shaped, IDE-injected, or hostile — stays in the shell process.
 */
export function buildComponentEnv(
  inherited: Record<string, string | undefined>,
  additions?: Record<string, string>
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of INHERIT_ENV_ALLOWLIST) {
    // Windows spells PATH `Path`; a copied environment keeps that spelling.
    const value = envValue(inherited, key)
    if (typeof value === 'string') env[key] = value
  }
  for (const [key, value] of Object.entries(additions ?? {})) env[key] = value
  return env
}

/** Generous for one `ps` row; a stuck query stops being waited for. */
const PS_QUERY_BOUNDS = { timeoutMs: 5_000, maxBytes: 64 * 1024 } as const
const PS_IDENTITY_ATTEMPTS = 20
const PS_IDENTITY_RETRY_MS = 50

/** macOS `ps` start-time shape ("Sat Sep 19 16:30:31 2026"; single-digit days
 *  are space-padded). macOS ps intermittently emits a header line ("STARTED
 *  PPID PGID ...") above the data row even with `=`-suppressed names, so a
 *  raw first line must never be trusted: only a row matching this shape — or
 *  numeric ppid/pgid below — counts as an observation, and anything else
 *  fails closed (unobservable). */
const LSTART_PATTERN = /^[A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/

/** The last non-empty ps line whose leading columns are real data rows:
 *  header lines fail the shape check and are skipped. */
function lastDataRow(stdout: string, valid: (tokens: string[]) => boolean): string | null {
  const lines = stdout.split('\n').filter((line) => line.trim().length > 0)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const tokens = lines[index]?.trim().split(/\s+/) ?? []
    if (valid(tokens)) return lines[index] ?? null
  }
  return null
}

/** Observe process identity. Windows query failures throw rather than claim
 *  absence; POSIX retains its existing unparseable-observation null contract. */
async function observeIdentity(pid: number): Promise<CurrentProcessIdentity | null> {
  if (process.platform === 'win32') return observeWindowsProcessIdentity(pid)
  // Both queries at once, neither holding the main thread.
  const ps = async (columns: string) =>
    (await captureOutput(['ps', '-o', columns, '-p', String(pid)], PS_QUERY_BOUNDS)).stdout
  const [started, rest] = await Promise.all([ps('lstart='), ps('ppid=,pgid=,comm=')])
  const startLine = lastDataRow(started, (tokens) => {
    const joined = tokens.join(' ')
    return LSTART_PATTERN.test(joined)
  })
  if (!startLine) return null
  const restLine = lastDataRow(rest, (tokens) => {
    return tokens.length >= 3 && /^\d+$/.test(tokens[0] ?? '') && /^\d+$/.test(tokens[1] ?? '')
  })
  if (!restLine) return null
  const tokens = restLine.trim().split(/\s+/)
  const pgid = tokens[1] ?? ''
  const comm = tokens.slice(2).join(' ')
  if (!pgid || !comm) return null
  return {
    pid,
    pidStartIdentity: startLine.trim(),
    executableIdentity: comm,
    processGroup: pgid,
  }
}

/** Creates the real (packaged-lane) supervision adapter over the packaged commands. */
export function createProcessAdapter(
  commands: Record<string, ComponentCommand>
): SupervisionAdapter {
  return {
    async spawn(spec: ComponentSpec) {
      const command = commands[spec.id]
      if (!command) throw new Error(`no packaged command registered for component ${spec.id}`)
      // A log that cannot be opened never blocks the launch: the output is discarded as before.
      let log: number | undefined
      if (command.logFile)
        try {
          log = openComponentLog(command.logFile)
        } catch {
          log = undefined
        }
      let child: ReturnType<typeof Bun.spawn>
      try {
        child = Bun.spawn(command.argv, {
          // argv arrays go to Bun.spawn verbatim — never interpolated shell
          // text — and the environment is the positive allowlist plus the
          // declared additions, never the shell's inherited whole.
          env: buildComponentEnv(process.env, command.env),
          cwd: command.cwd,
          stdout: log ?? 'ignore',
          stderr: log ?? 'ignore',
        })
      } finally {
        // The child holds its own copy of the descriptor.
        if (log !== undefined) closeSync(log)
      }
      // The child may not have exec'd when the first ps lands; retry briefly
      // so the launch record always carries an observed (never assumed)
      // identity. Failing that, the spawn is torn down and reported failed.
      let identity: CurrentProcessIdentity | null = null
      try {
        for (let attempt = 0; attempt < PS_IDENTITY_ATTEMPTS; attempt += 1) {
          identity = await observeIdentity(child.pid)
          if (identity) break
          await new Promise<void>((resolve) => setTimeout(resolve, PS_IDENTITY_RETRY_MS))
        }
      } catch (error) {
        child.kill(9)
        throw error
      }
      if (!identity) {
        child.kill(9)
        throw new Error(`spawned component ${spec.id} was never observable at pid ${child.pid}`)
      }
      return {
        identity: {
          pid: identity.pid,
          pidStartIdentity: identity.pidStartIdentity,
          executableIdentity: identity.executableIdentity,
        },
        processGroup: identity.processGroup ?? `pid-${identity.pid}`,
      }
    },

    async currentIdentity(pid: number) {
      return observeIdentity(pid)
    },

    async probe(_spec: ComponentSpec, identity: ProcessIdentity) {
      return (await observeIdentity(identity.pid)) ? 'responsive' : 'unresponsive'
    },

    async signalIdentity(identity: ProcessIdentity, signalName) {
      try {
        signalHostProcess(identity.pid, signalName)
      } catch (error) {
        // The supervisor rechecks the ownership proof immediately before the
        // signal; if the process still died inside that residual window,
        // ESRCH is the OS confirming the exit the observation loop is about
        // to see. Anything else (EPERM, for instance) surfaces.
        if ((error as { code?: string }).code === 'ESRCH') return
        throw error
      }
    },
  }
}
