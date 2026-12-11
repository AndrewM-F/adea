/*
 * Sandbox sessions on the wire (adea#329): what `dev.sandbox.status` and `dev.sandbox.restart`
 * answer about one session's Docker Sandboxes microVM, and which Dev reads the guest bridge
 * (`dev.sandbox.guest`, adea#338) serves from inside the guest.
 *
 * The host is the authority: the client never makes a sandbox context up from a path. A session
 * whose sandbox is starting, stopped, failed or gone reads as that state, never as ready, and a
 * stopped sandbox carries the `restart` action the person can take.
 */
import type { ExecutionContextState } from './execution-mode'
import {
  exactKeys,
  fail,
  integerValue,
  literal,
  record,
  stringValue,
} from './dev-runtime-validation-internal'

/**
 * How a sandbox gets the project's code (Settings › Machines › Execution › Sandbox code), the ways Docker
 * Sandboxes offers:
 * - `clone`: a private clone of the main checkout inside the sandbox; the project folder is
 *   mounted read-only and never changes (`sbx create --clone`). The default.
 * - `folder`: the project folder itself, mounted read-write: edits land in it at once.
 * - `worktree`: a new git worktree on this computer for the session, mounted read-write, with the
 *   repository's git folder beside it so git works in the sandbox.
 * - `forge`: no mount at all; the sandbox clones the project from its forge over https.
 */
export const SANDBOX_SOURCES = ['clone', 'folder', 'worktree', 'forge'] as const
export type SandboxSource = (typeof SANDBOX_SOURCES)[number]

export function isSandboxSource(value: unknown): value is SandboxSource {
  return typeof value === 'string' && (SANDBOX_SOURCES as readonly string[]).includes(value)
}

/**
 * The harnesses a sandbox can have (Settings › Machines › Execution › Sandbox agents): each is
 * Docker's own prebuilt agent kit for a `shell` sandbox (`sbx create --kit`), which carries the
 * agent, its network policy and its sign-in through the sandbox proxy. `services` are the sign-ins
 * the kit claims; two kits may not claim the same one in one sandbox.
 */
export const SANDBOX_HARNESSES = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    kit: 'docker.io/sbx/claude-mixin:latest',
    services: ['anthropic'],
  },
  { id: 'codex', name: 'Codex', kit: 'docker.io/sbx/codex-mixin:latest', services: ['openai'] },
  { id: 'pi', name: 'Pi', kit: 'docker.io/sbx/pi-mixin:latest', services: ['anthropic'] },
  { id: 'opencode', name: 'OpenCode', kit: 'docker.io/sbx/opencode-mixin:latest', services: [] },
  { id: 'copilot', name: 'Copilot CLI', kit: 'docker.io/sbx/copilot-mixin:latest', services: [] },
  { id: 'cursor', name: 'Cursor CLI', kit: 'docker.io/sbx/cursor-mixin:latest', services: [] },
  { id: 'droid', name: 'Droid', kit: 'docker.io/sbx/droid-mixin:latest', services: [] },
  { id: 'kiro', name: 'Kiro CLI', kit: 'docker.io/sbx/kiro-mixin:latest', services: [] },
] as const satisfies readonly Readonly<{
  id: string
  name: string
  kit: string
  services: readonly string[]
}>[]

export type SandboxHarnessId = (typeof SANDBOX_HARNESSES)[number]['id']

/**
 * The kits a sandbox gets for the chosen harnesses, in the order they are listed. A harness whose
 * sign-in another chosen kit already claims is left out (`left`), the earlier one kept: Docker
 * refuses a sandbox where two kits claim one credential.
 */
export function sandboxKitsFor(chosen: readonly string[]): Readonly<{
  kits: readonly string[]
  left: readonly SandboxHarnessId[]
}> {
  const claimed = new Set<string>()
  const kits: string[] = []
  const left: SandboxHarnessId[] = []
  for (const harness of SANDBOX_HARNESSES) {
    if (!chosen.includes(harness.id)) continue
    if (harness.services.some((service) => claimed.has(service))) {
      left.push(harness.id)
      continue
    }
    for (const service of harness.services) claimed.add(service)
    kits.push(harness.kit)
  }
  return { kits, left }
}

/** Claude Code and Codex until the person picks. */
export const DEFAULT_SANDBOX_HARNESSES: readonly SandboxHarnessId[] = Object.freeze([
  'claude-code',
  'codex',
])

export function isSandboxHarnessId(value: unknown): value is SandboxHarnessId {
  return SANDBOX_HARNESSES.some((harness) => harness.id === value)
}

/** Why Sandbox can or cannot start on a machine (the provider's capability states). */
export const SANDBOX_CAPABILITY_STATES = [
  'ready',
  'not_installed',
  'outdated',
  'signed_out',
  'virtualization_unavailable',
  'unsupported',
  'installing',
  'check_failed',
] as const
export type SandboxCapabilityState = (typeof SANDBOX_CAPABILITY_STATES)[number]

/** The context states a sandbox session can report. */
const SANDBOX_REPORT_STATES = [
  'preparing',
  'ready',
  'stopped',
  'failed',
  'archived',
  'unknown',
] as const satisfies readonly ExecutionContextState[]

export type SandboxSessionReport = Readonly<{
  runtimeSessionId: string
  state: (typeof SANDBOX_REPORT_STATES)[number]
  /** The sandbox's `sbx` name; empty before one exists. */
  sandboxId: string
  /** The working folder in the guest; empty until the guest named it. */
  guestPath: string
  generation: number
  /** `outside`: a Docker Sandboxes restart, or an `sbx stop` ADEA did not run. */
  stoppedBy?: 'adea' | 'outside'
  /** Panes whose guest tmux session is gone. */
  lostPanes?: readonly string[]
  /** `restart`: start the same sandbox again; its files are kept. */
  action?: 'restart'
  /** Why it failed, as a provider code and one short line. */
  failure?: Readonly<{ code: string; message: string }>
  /** The guest's login shell its panes run (`bash`), when the guest named it. */
  guestShell?: string
  /**
   * `docker_sandboxes`: a sandbox still being made after 15 s while Docker Sandboxes itself does
   * not answer (its daemon restarting); absent while it answers.
   */
  waitingOn?: 'docker_sandboxes'
}>

export function decodeSandboxSessionReport(
  value: unknown,
  path = 'reply.value'
): SandboxSessionReport {
  const item = record(value, path)
  exactKeys(
    item,
    ['runtimeSessionId', 'state', 'sandboxId', 'guestPath', 'generation'],
    ['stoppedBy', 'lostPanes', 'action', 'failure', 'guestShell', 'waitingOn'],
    path
  )
  stringValue(item.runtimeSessionId, `${path}.runtimeSessionId`, 1, 256)
  literal(item.state, SANDBOX_REPORT_STATES, `${path}.state`)
  stringValue(item.sandboxId, `${path}.sandboxId`, 0, 128)
  stringValue(item.guestPath, `${path}.guestPath`, 0, 4096)
  if (item.guestPath !== '' && !(item.guestPath as string).startsWith('/'))
    fail(`${path}.guestPath`, 'expected an absolute guest path')
  integerValue(item.generation, `${path}.generation`, 0)
  if (item.stoppedBy !== undefined)
    literal(item.stoppedBy, ['adea', 'outside'], `${path}.stoppedBy`)
  if (item.lostPanes !== undefined) {
    if (!Array.isArray(item.lostPanes) || item.lostPanes.length > 256)
      fail(`${path}.lostPanes`, 'expected array')
    item.lostPanes.forEach((pane, index) => stringValue(pane, `${path}.lostPanes[${index}]`, 1, 64))
  }
  if (item.action !== undefined) literal(item.action, ['restart'], `${path}.action`)
  if (item.guestShell !== undefined) stringValue(item.guestShell, `${path}.guestShell`, 1, 32)
  if (item.waitingOn !== undefined)
    literal(item.waitingOn, ['docker_sandboxes'], `${path}.waitingOn`)
  if (item.failure !== undefined) {
    const failure = record(item.failure, `${path}.failure`)
    exactKeys(failure, ['code', 'message'], [], `${path}.failure`)
    stringValue(failure.code, `${path}.failure.code`, 1, 64)
    stringValue(failure.message, `${path}.failure.message`, 0, 1024)
  }
  return value as SandboxSessionReport
}

/**
 * The Dev reads the guest bridge serves from inside a sandbox. Everything else that touches files
 * or git (writes, staging, commits, opening a file's bytes, watchers) stays unavailable in a
 * sandbox and says so; nothing is served from the host instead.
 */
export {
  SANDBOX_GUEST_OPERATIONS,
  isSandboxGuestOperation,
  type SandboxGuestOperation,
} from './sandbox-guest-operations'

/** The identity guest entries carry: the guest root has no host identity to prove. */
export const SANDBOX_GUEST_ROOT_IDENTITY = Object.freeze({ mtimeNs: '0', size: '0' })
