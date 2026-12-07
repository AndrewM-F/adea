// Sandbox execution provider (adea#329): each Sandbox session runs in its own Docker Sandboxes
// microVM, driven through the `sbx` CLI on the project's host. What the device runs proved
// (docs/329 feasibility gate, sbx 0.55.0) shapes every step:
//
// - One sandbox per session, created detached (`sbx run -d`) so it outlives every client. Panes
//   run under tmux inside the guest, so a pane's process survives its client closing and a new
//   client reattaches to the same guest session. Many panes share one guest.
// - Clone mode only, from the project's main checkout: `sbx` refuses linked worktrees and bare
//   repositories as clone sources, and mounts the source read-only. The session's ref is chosen
//   after create, in the guest, by fetching it from `/run/sandbox/source`. The guest's working
//   directory is asked from the guest (`git rev-parse --show-toplevel`) and stored per session.
// - Forge mode (mountless) never exposes the base checkout: the guest clones from the project's
//   forge itself. The guest has no forge credentials, and the default network policy blocks some
//   hosts (package mirrors among them); a refusal is reported as `network_blocked`, never retried
//   silently or downgraded.
// - A Docker Sandboxes restart stops every sandbox and loses the guest's tmux state. A sandbox
//   found stopped that ADEA did not stop is reported as stopped by something else, with a
//   restart action; its panes are reported lost, never presented as surviving.
// - Stop is `sbx stop`, archive is stop and keep, delete exports the session's work first and only
//   then removes the sandbox with `sbx rm --force`: commits as `git format-patch`, uncommitted
//   tracked changes as a binary diff, untracked files (not ignored) as a tar with their list (read
//   first, and nothing touches the guest's index), and the
//   branch from the `sandbox-<name>` remote when it answers. Each part the guest's status says
//   exists must be written, or the delete is refused and the sandbox kept: a fetched branch never
//   stands in for uncommitted or untracked work (#336 Q18, an untracked guest file was lost).
//   `refs/sandboxes/*` left in the base repository are cleaned on delete. `sbx stop` drops the
//   git remote, so a delete starts a stopped sandbox to export it.
// - Published ports bind 127.0.0.1 on this host. A guest server that listens on loopback only
//   cannot be reached through them; that is reported (`loopback_only`) so the person can bind it
//   to 0.0.0.0.
import { createHash } from 'node:crypto'
import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'

import {
  assertExecutionUnchanged,
  ExecutionError,
  type ExecutionHostFacts,
  type ExecutionModeCapability,
  type ExecutionPrepareRequest,
  type ExecutionProvider,
  routableExecutionContext,
  type SessionExecutionContext,
} from '../../../../../../../packages/types/src/execution-mode'
import type { PrerequisiteStatus } from '../../../../../../../packages/types/src/dev-runtime-prerequisites'
import type { SessionWorkState } from '../../../../../../../packages/types/src/session-execution-routing'
import type { DevScope } from '../../authority'
import type { WorktreeService } from '../../worktrees/service'
import { assertOwnHost, ownHostId, ProviderExecutionError, repoForBase } from '../common'
import { porcelainPaths } from '../worktree-session-environment'
import { KEYRING_LOCKED_MESSAGE, SBX_KEYRING_LOCKED, type SbxResult, type SbxRun } from './sbx'
import type { SandboxRecord, SandboxStore } from './store'

/** The oldest `sbx` the provider runs: the release its device runs proved. */
const SANDBOX_MINIMUM_SBX = '0.55.0'

/** Where the guest reads the main checkout in clone mode. */
const GUEST_SOURCE = '/run/sandbox/source'

// ─── Capability ──────────────────────────────────────────────────────────────

/** The Docker Sandboxes prerequisite as the machine's #330 service reports it. */
export type DockerSandboxesStatus = Pick<
  PrerequisiteStatus,
  'state' | 'reason' | 'message' | 'version'
> &
  Readonly<{ job?: PrerequisiteStatus['job'] }>

/**
 * Why Sandbox can or cannot start on this machine:
 * `not_installed`, `outdated` (older than 0.55.0), `signed_out` (`sbx login` needed),
 * `virtualization_unavailable` (no KVM access on Linux, Windows Hypervisor Platform off),
 * `unsupported` (a Mac without Apple silicon or older than macOS 14, Windows 10, other OSes),
 * `installing`, `check_failed` (sbx did not answer). Only `ready` starts a session.
 */
export type SandboxCapabilityState =
  | 'ready'
  | 'not_installed'
  | 'outdated'
  | 'signed_out'
  | 'virtualization_unavailable'
  | 'unsupported'
  | 'installing'
  | 'check_failed'

export function sandboxCapabilityState(
  status: DockerSandboxesStatus | undefined
): Readonly<{ state: SandboxCapabilityState; hint: string }> {
  if (!status) return { state: 'check_failed', hint: 'Docker Sandboxes could not be checked.' }
  if (status.job?.state === 'running')
    return { state: 'installing', hint: 'Docker Sandboxes is installing.' }
  if (status.state === 'ready') return { state: 'ready', hint: '' }
  if (status.reason === 'outdated')
    return {
      state: 'outdated',
      hint: `Update Docker Sandboxes to ${SANDBOX_MINIMUM_SBX} or later.`,
    }
  if (status.state === 'missing')
    return { state: 'not_installed', hint: 'Install Docker Sandboxes.' }
  if (status.reason === 'sign_in')
    return { state: 'signed_out', hint: 'Sign in to Docker with sbx login.' }
  if (
    status.reason === 'virtualization' ||
    status.reason === 'permission' ||
    status.reason === 'elevation'
  )
    return {
      state: 'virtualization_unavailable',
      hint: status.message ?? 'Turn on hardware virtualization for Docker Sandboxes.',
    }
  if (status.state === 'unsupported')
    return {
      state: 'unsupported',
      hint: status.message ?? 'Docker Sandboxes cannot run on this machine.',
    }
  return {
    state: 'check_failed',
    hint: status.message ?? 'Docker Sandboxes did not answer.',
  }
}

/** The capability the contract shows. Everything but `ready` fails closed. */
export function sandboxCapability(
  status: DockerSandboxesStatus | undefined
): ExecutionModeCapability {
  const { state, hint } = sandboxCapabilityState(status)
  if (state === 'ready') return { mode: 'sandbox', state: 'ready' }
  if (state === 'unsupported')
    return { mode: 'sandbox', state: 'unsupported', reason: 'platform', hint }
  return { mode: 'sandbox', state: 'needs_setup', prerequisites: ['docker-sandboxes'], hint }
}

// ─── sbx output ──────────────────────────────────────────────────────────────

export type SbxListEntry = Readonly<{ name: string; state: 'running' | 'stopped' | 'other' }>

/** `sbx ls --json`: an array of sandboxes, or an object holding one. */
export function parseSbxList(stdout: string): readonly SbxListEntry[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim() || '[]')
  } catch {
    return []
  }
  const items = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && parsed !== null
      ? ((['sandboxes', 'items', 'Sandboxes'] as const)
          .map((key) => (parsed as Record<string, unknown>)[key])
          .find(Array.isArray) ?? [])
      : []
  const entries: SbxListEntry[] = []
  for (const item of items as unknown[]) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const name = record.name ?? record.Name
    const status = record.status ?? record.state ?? record.Status ?? record.State
    if (typeof name !== 'string') continue
    const text = typeof status === 'string' ? status.toLowerCase() : ''
    entries.push({
      name,
      state: /running|^up\b/.test(text)
        ? 'running'
        : /stopped|exited|created|^down\b/.test(text)
          ? 'stopped'
          : 'other',
    })
  }
  return entries
}

/** Why an `sbx` step failed, as a provider code the UI can label. */
export type SandboxFailure =
  | 'network_blocked'
  | 'packages_blocked'
  | 'signed_out'
  | 'keyring_locked'
  | 'not_main_checkout'
  | 'forge_refused'
  | 'sbx_failed'

export function classifySbxFailure(output: string): SandboxFailure {
  if (SBX_KEYRING_LOCKED.test(output)) return 'keyring_locked'
  if (/not (?:logged|signed) in|sbx login|unauthori[sz]ed|unauthenticated/i.test(output))
    return 'signed_out'
  if (/worktree|bare repo/i.test(output)) return 'not_main_checkout'
  if (
    /\b403\b|forbidden|blocked by (?:the )?(?:network )?policy|denied by policy|policy denied/i.test(
      output
    )
  )
    return 'network_blocked'
  if (
    /authentication failed|could not read username|repository not found|terminal prompts disabled/i.test(
      output
    )
  )
    return 'forge_refused'
  return 'sbx_failed'
}

const FAILURE_MESSAGES: Readonly<Record<SandboxFailure, string>> = {
  network_blocked:
    'The sandbox network policy blocked a host it needs. Allow it with sbx policy allow network.',
  packages_blocked:
    'tmux is missing in the sandbox and the network policy blocks its package mirrors.',
  signed_out: 'Sign in to Docker with sbx login.',
  keyring_locked: KEYRING_LOCKED_MESSAGE,
  not_main_checkout: "Sandboxes start from the project's main checkout.",
  forge_refused: 'The forge refused the clone. The sandbox has no forge credentials.',
  sbx_failed: 'Docker Sandboxes could not prepare the sandbox.',
}

function failure(code: SandboxFailure, detail?: string): ProviderExecutionError {
  const tail = detail?.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ')
  return new ProviderExecutionError(
    code === 'signed_out' || code === 'keyring_locked'
      ? 'prerequisite_missing'
      : code === 'not_main_checkout'
        ? 'unsupported_mode'
        : 'provider_failed',
    tail && code === 'sbx_failed' ? `${FAILURE_MESSAGES[code]} ${tail}` : FAILURE_MESSAGES[code],
    code,
    [],
    code === 'network_blocked' || code === 'sbx_failed'
  )
}

function outputOf(result: SbxResult): string {
  return `${result.stdout}\n${result.stderr}`
}

/** The last non-empty line, trimmed. */
function lastLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1) ?? ''
  )
}

/** Which addresses a guest port listens on, from `ss -ltn` or `netstat -ltn`. */
export function guestBinding(listing: string, port: number): GuestBinding {
  const addresses: string[] = []
  for (const line of listing.split(/\r?\n/)) {
    for (const field of line.trim().split(/\s+/)) {
      const match = /^(.*)[:.](\d+)$/.exec(field)
      if (match && Number(match[2]) === port) {
        addresses.push(match[1]!)
        break
      }
    }
  }
  if (addresses.length === 0) return 'not_listening'
  const wildcard = addresses.some((address) => ['0.0.0.0', '*', '[::]', '::', ''].includes(address))
  return wildcard ? 'all' : 'loopback_only'
}

// ─── Names and refs ──────────────────────────────────────────────────────────

/** The sandbox a session owns: stable, so a retry or a recovery finds the same one. */
export function sandboxName(sessionId: string): string {
  return `adea-${createHash('sha256').update(sessionId).digest('hex').slice(0, 12)}`
}

/** A ref or branch that is safe to pass to git as one argument. */
function safeRef(value: string, what: string): string {
  if (
    !/^[A-Za-z0-9._/@^~{}-]+$/.test(value) ||
    value.startsWith('-') ||
    value.includes('..') ||
    value.endsWith('/') ||
    value.endsWith('.lock')
  )
    throw new ExecutionError('context_unavailable', `${what} is not a valid git name`)
  return value
}

/** A tmux session name for a pane. */
function safePane(value: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value))
    throw new ExecutionError('context_unavailable', 'a pane id is letters, digits, - and _')
  return value
}

/** An https URL the guest can clone without host credentials. */
export function forgeCloneUrl(remote: string): string | undefined {
  const trimmed = remote.trim()
  const scp = /^[^@\s]+@([^@\s:]+):(.+)$/.exec(trimmed)
  // The project's own forge, whatever it is: no fixed origin is named here.
  const https = (host: string, path: string) => `https:${'//'}${host}/${path.replace(/^\//, '')}`
  if (scp) return https(scp[1]!, scp[2]!)
  try {
    const url = new URL(trimmed)
    if (url.protocol === 'ssh:') return https(url.hostname, url.pathname)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
    url.username = ''
    url.password = ''
    return url.toString()
  } catch {
    return undefined
  }
}

// ─── Provider ────────────────────────────────────────────────────────────────

/** A host git command in the base checkout (handoff, ref cleanup). */
export type HostGit = (
  args: readonly string[],
  cwd: string
) => Promise<Readonly<{ exitCode: number; stdout: string; stderr: string }>>

type SandboxPrepareRequest = ExecutionPrepareRequest &
  Readonly<{
    /** The ref the session starts from; the project's default base ref when absent. */
    ref?: string
    /** `clone` (default): a private clone of the main checkout. `forge`: mountless. */
    source?: 'clone' | 'forge'
  }>

export type GuestBinding = 'all' | 'loopback_only' | 'not_listening' | 'unknown'

type SandboxPort = Readonly<{
  hostPort: number
  guestPort: number
  /** Loopback on this host only. */
  url: string
  /** Whether the guest server can be reached: it must listen on 0.0.0.0 or [::]. */
  guestBinding: GuestBinding
}>

/** What the session's sandbox is doing now, beyond what the context says. */
type SandboxSessionStatus = Readonly<{
  state: 'running' | 'stopped' | 'missing' | 'unknown'
  /** Who stopped it: `outside` is a Docker Sandboxes restart or an `sbx stop` ADEA did not run. */
  stoppedBy?: 'adea' | 'outside'
  /** Panes whose guest tmux session is gone. */
  lostPanes: readonly string[]
  /** `restart`: start the same sandbox again (its files are kept). */
  action?: 'restart'
}>

type SandboxHandoff = Readonly<{
  /** Commits after the session's start, as `git format-patch` output. */
  commitsPath?: string
  /** Uncommitted changes to tracked files, as a binary diff (untracked files are in the tar). */
  changesPath?: string
  /** Untracked files (not ignored), byte for byte, as a tar; their paths in `untracked.txt`. */
  untrackedPath?: string
  /** Where the branch was fetched in the base repository, when the sandbox remote answered. */
  ref?: string
}>

type SandboxPaneLaunch = Readonly<{
  /** `sbx` arguments for a host PTY; run them with `sbxChildEnv`. */
  args: readonly string[]
  tmuxSession: string
  /** The guest's login shell the pane runs, when the guest named it. */
  shell?: string
}>

export type SandboxExecutionProviderInput = Readonly<{
  scope: DevScope
  worktrees: Pick<WorktreeService, 'listRepos' | 'ensurePrimaryWorktree'>
  sbx: SbxRun
  /** The Docker Sandboxes prerequisite as this machine's #330 service reports it. */
  docker: (options?: Readonly<{ refresh?: boolean }>) => Promise<DockerSandboxesStatus | undefined>
  store: SandboxStore
  /** Where delete writes each sandbox's exported work. */
  handoffDir: string
  git: HostGit
  defaultBaseRef?: (projectId: string) => string | undefined
  /** A free loopback port on this host. */
  freePort?: () => Promise<number>
  now?: () => Date
  /** Waits between reads of a restarted sandbox's remote; a timer when absent. */
  sleep?: (ms: number) => Promise<void>
}>

export type SandboxExecutionProvider = ExecutionProvider &
  Readonly<{
    prepare(request: SandboxPrepareRequest): Promise<SessionExecutionContext>
    /** The stored context of a session's sandbox (state `unknown` until `resume`). */
    storedContext(sessionId: string): SessionExecutionContext | undefined
    /** The branch the session's sandbox works on in its guest, while ADEA keeps its record. */
    storedBranch(sessionId: string): string | undefined
    status(context: SessionExecutionContext): Promise<SandboxSessionStatus>
    /** Starts a stopped sandbox again; its panes start fresh. */
    restart(context: SessionExecutionContext): Promise<SessionExecutionContext>
    /** A restored session's sandbox: no longer archived, still stopped until it is restarted. */
    unarchive(context: SessionExecutionContext): Promise<SessionExecutionContext>
    /** The `sbx exec -it … tmux new-session -A` a pane runs: attaches when it exists. */
    paneLaunch(context: SessionExecutionContext, paneId: string): SandboxPaneLaunch
    /**
     * The pane a new host terminal shows: a pane whose guest tmux session is still running but
     * whose terminal is gone (an app or terminal host restart) is reattached, else a new one.
     */
    claimPane(
      context: SessionExecutionContext,
      terminalId: string,
      liveTerminalIds: readonly string[]
    ): Promise<SandboxPaneLaunch>
    /** Why Sandbox can or cannot start on this machine now. */
    readiness(): Promise<Readonly<{ state: SandboxCapabilityState; hint: string }>>
    /**
     * Whether Docker Sandboxes answers now (`sbx ls --json` succeeds within a few seconds): false
     * while its daemon is down or restarting.
     */
    answers(): Promise<boolean>
    /** Runs one `sh -c` script in the guest's working folder (`$1`); never starts a stopped one. */
    guestRun(
      context: SessionExecutionContext,
      script: string,
      args?: readonly string[],
      timeoutMs?: number
    ): Promise<SbxResult>
    publishPort(context: SessionExecutionContext, guestPort: number): Promise<SandboxPort>
    unpublishPort(context: SessionExecutionContext, hostPort: number): Promise<void>
    workState(context: SessionExecutionContext): Promise<SessionWorkState | undefined>
    /**
     * The guest's unsaved work for a delete confirmation, read even while the sandbox is stopped
     * (an archived session's always is): it is started for the read and stopped again after, so
     * a cancelled delete leaves it as it was. Undefined when the guest cannot be read.
     */
    workBeforeDelete(context: SessionExecutionContext): Promise<SessionWorkState | undefined>
    handoff(context: SessionExecutionContext): Promise<SandboxHandoff>
    /**
     * Retries the removal of sandboxes a failed create left behind (records still `creating`
     * that no create is running for), checked against `sbx ls --json`. A record is dropped only
     * once its sandbox is proven gone; while Docker Sandboxes does not answer, every record stays.
     * Resolves with the names it proved gone.
     */
    reconcile(): Promise<readonly string[]>
  }>

/** How long `answers` waits for `sbx ls` before it reads Docker Sandboxes as not answering. */
const SBX_ANSWER_TIMEOUT_MS = 5_000

/** A login shell path's program name (`/bin/bash` → `bash`); undefined for anything else. */
function guestShellName(path: string): string | undefined {
  const name = path.trim().split('/').at(-1) ?? ''
  return /^[a-z][a-z0-9._-]{0,31}$/.test(name) ? name : undefined
}

/** The record as running again: whoever stopped it no longer matters. */
function running(record: SandboxRecord): SandboxRecord {
  const next: { -readonly [K in keyof SandboxRecord]: SandboxRecord[K] } = { ...record }
  next.state = 'running'
  delete next.stoppedBy
  return next
}

function defaultFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => (port ? resolve(port) : reject(new Error('no free port'))))
    })
  })
}

/** A linked worktree has a `.git` file; the main checkout has a `.git` directory. */
function isMainCheckout(root: string): boolean {
  try {
    return statSync(join(root, '.git')).isDirectory()
  } catch {
    return false
  }
}

/**
 * The guest's status script: `git status` with every untracked file listed, then the commits
 * after the session's start (`1` when the start is unknown: assume there are some).
 */
/** How long Restart waits for a clone sandbox's host remote: 20 reads, half a second apart. */
const REMOTE_READY_ATTEMPTS = 20
const REMOTE_READY_INTERVAL_MS = 500

const WORK_STATUS_SCRIPT =
  'cd "$1" && git status --porcelain --untracked-files=all && echo "@@" && if [ -n "$2" ]; then git rev-list --count "$2..HEAD"; else echo 1; fi'

/** How much a delete's export may carry from the guest in one answer (patches, diff, tar). */
const EXPORT_MAX_OUTPUT = 256 * 1024 * 1024

/**
 * Tracked changes (staged and unstaged) against HEAD, as a binary diff. Read only: the index is
 * never changed, so untracked files stay untracked for their own tar.
 */
const CHANGES_DIFF_SCRIPT = 'cd "$1" && git diff --binary HEAD'

/** Untracked files that are not ignored, as a tar, base64 so it survives the text pipe. */
const UNTRACKED_TAR_SCRIPT =
  'cd "$1" && t=$(mktemp) && git ls-files --others --exclude-standard -z | tar --null -T - -cf "$t" && base64 "$t"; s=$?; rm -f "$t"; exit $s'

/** The work the status script found, or undefined for an answer it cannot read. */
export function parseWorkStatus(stdout: string):
  | (SessionWorkState &
      Readonly<{
        uncommitted: number
        untracked: number
        commits: number
        untrackedPaths: string[]
      }>)
  | undefined {
  const at = stdout.lastIndexOf('@@')
  if (at < 0) return undefined
  const commits = Number.parseInt(stdout.slice(at + 2).trim(), 10)
  if (!Number.isFinite(commits) || commits < 0) return undefined
  const lines = stdout
    .slice(0, at)
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
  const untrackedPaths = lines.filter((line) => line.startsWith('?? ')).map((line) => line.slice(3))
  const uncommitted = lines.length - untrackedPaths.length
  const files = porcelainPaths(lines)
  return {
    dirty: lines.length > 0,
    unpushed: commits > 0,
    uncommitted,
    untracked: untrackedPaths.length,
    commits,
    untrackedPaths,
    ...(files.length ? { files } : {}),
  }
}

export function createSandboxExecutionProvider(
  input: SandboxExecutionProviderInput
): SandboxExecutionProvider {
  const hostId = ownHostId(input.scope)
  const now = input.now ?? (() => new Date())
  const freePort = input.freePort ?? defaultFreePort
  /** Sessions whose create is running in this process: reconcile leaves their records alone. */
  const inFlight = new Set<string>()

  function save(record: SandboxRecord, changes: Partial<SandboxRecord>): SandboxRecord {
    const next: SandboxRecord = { ...record, ...changes, updatedAt: now().toISOString() }
    input.store.put(next)
    return next
  }

  function contextOf(
    record: SandboxRecord,
    state: SessionExecutionContext['state']
  ): SessionExecutionContext {
    return {
      sessionId: record.sessionId,
      projectId: record.projectId,
      hostId,
      mode: 'sandbox',
      resource: {
        kind: 'sandbox',
        sandboxId: record.name,
        name: record.name,
        guestPath: record.guestPath ?? '',
        ...(record.guestShell ? { shell: record.guestShell } : {}),
      },
      state,
      generation: record.generation,
    }
  }

  /** The session's own record, proven to be the sandbox the context names. */
  function requireRecord(context: SessionExecutionContext): SandboxRecord {
    assertExecutionUnchanged(
      { hostId: assertOwnHost(context.hostId, input.scope), mode: context.mode },
      { hostId, mode: 'sandbox' }
    )
    if (context.resource.kind !== 'sandbox')
      throw new ExecutionError('context_unavailable', 'a Sandbox session works in a sandbox')
    const record = input.store.get(context.sessionId)
    if (!record || record.state === 'removed' || record.name !== context.resource.sandboxId)
      throw new ExecutionError('context_unavailable', 'the session sandbox is gone')
    if (record.guestPath && record.guestPath !== context.resource.guestPath)
      throw new ExecutionError('context_unavailable', 'the session sandbox moved')
    return record
  }

  async function sbx(args: readonly string[], timeoutMs?: number): Promise<SbxResult> {
    try {
      return await input.sbx(args, timeoutMs ? { timeoutMs } : {})
    } catch (error) {
      throw new ProviderExecutionError(
        'prerequisite_missing',
        error instanceof Error ? error.message : 'Docker Sandboxes could not be run',
        'sbx_unavailable'
      )
    }
  }

  /** `sbx exec <name> sh -c <script> sh <args…>`: arguments never become shell text. */
  function guest(name: string, script: string, args: readonly string[] = [], timeoutMs?: number) {
    return sbx(['exec', name, 'sh', '-c', script, 'sh', ...args], timeoutMs)
  }

  /** A guest script whose whole answer is a delete's export: a larger cap, never cut silently. */
  async function guestExport(name: string, script: string, args: readonly string[]) {
    try {
      return await input.sbx(['exec', name, 'sh', '-c', script, 'sh', ...args], {
        timeoutMs: 300_000,
        maxOutput: EXPORT_MAX_OUTPUT,
      })
    } catch (error) {
      throw new ProviderExecutionError(
        'prerequisite_missing',
        error instanceof Error ? error.message : 'Docker Sandboxes could not be run',
        'sbx_unavailable'
      )
    }
  }

  async function listed(name: string): Promise<SbxListEntry | 'missing' | 'unknown'> {
    let result: SbxResult
    try {
      result = await input.sbx(['ls', '--json'])
    } catch {
      return 'unknown'
    }
    if (result.exitCode !== 0) return 'unknown'
    return parseSbxList(result.stdout).find((entry) => entry.name === name) ?? 'missing'
  }

  /** `sbx rm --force`, then proof: true only when the sandbox is gone. */
  async function removeHalfMade(name: string): Promise<boolean> {
    const removed = await input.sbx(['rm', '--force', name]).catch(() => undefined)
    if (removed?.exitCode === 0) return true
    return (await listed(name)) === 'missing'
  }

  async function reconcile(): Promise<readonly string[]> {
    const pending = input.store
      .list()
      .filter((record) => record.state === 'creating' && !inFlight.has(record.sessionId))
    if (pending.length === 0) return []
    let result: SbxResult
    try {
      result = await input.sbx(['ls', '--json'])
    } catch {
      return []
    }
    if (result.exitCode !== 0) return []
    const present = new Set(parseSbxList(result.stdout).map((entry) => entry.name))
    const gone: string[] = []
    for (const record of pending) {
      if (inFlight.has(record.sessionId)) continue
      if (present.has(record.name) && !(await removeHalfMade(record.name))) continue
      // Checked again: a create may have started for this session while `sbx` answered.
      if (inFlight.has(record.sessionId)) continue
      await cleanBaseRefs(record).catch(() => undefined)
      input.store.delete(record.sessionId)
      gone.push(record.name)
    }
    return gone
  }

  /**
   * After `sbx run -d` brings a stopped clone sandbox back, its `sandbox-<name>` remote in the
   * base repository answers a moment later, and an `sbx exec` before then warns that the host
   * remote "is not ready" in the pane (#336 Ubuntu run). Restart waits for the remote to answer,
   * a bounded while, before any pane launches. Best effort: a remote that never answers only
   * leaves the warning.
   */
  async function awaitSandboxRemote(record: SandboxRecord): Promise<void> {
    if (record.source !== 'clone') return
    const sleep =
      input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    for (let attempt = 0; attempt < REMOTE_READY_ATTEMPTS; attempt += 1) {
      const answered = await input
        .git(['ls-remote', '--heads', `sandbox-${record.name}`], record.basePath)
        .catch(() => undefined)
      if (answered?.exitCode === 0) return
      await sleep(REMOTE_READY_INTERVAL_MS)
    }
  }

  async function guestTopLevel(name: string, path: string): Promise<string | undefined> {
    const result = await guest(name, 'cd "$1" && git rev-parse --show-toplevel', [path])
    return result.exitCode === 0 ? lastLine(result.stdout) : undefined
  }

  async function tmuxSessions(name: string): Promise<readonly string[] | undefined> {
    const result = await guest(name, "tmux ls -F '#{session_name}' 2>/dev/null || true")
    if (result.exitCode !== 0) return undefined
    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  }

  async function forgeUrl(basePath: string, remote: string | undefined): Promise<string> {
    let url = remote ? forgeCloneUrl(remote) : undefined
    if (!url) {
      const read = await input.git(['remote', 'get-url', 'origin'], basePath)
      if (read.exitCode === 0) url = forgeCloneUrl(read.stdout)
    }
    if (!url)
      throw new ExecutionError(
        'unsupported_mode',
        'this project has no forge remote the sandbox can clone over https'
      )
    return url
  }

  /** Creates, detaches and provisions the sandbox; throws a labelled failure. */
  async function provision(
    record: SandboxRecord,
    repoRemote: string | undefined
  ): Promise<SandboxRecord> {
    const { name } = record
    const created = await sbx(
      record.source === 'clone'
        ? ['create', '--clone', '--name', name, 'shell', record.basePath]
        : ['create', '--name', name, 'shell'],
      600_000
    )
    if (created.exitCode !== 0)
      throw failure(classifySbxFailure(outputOf(created)), outputOf(created))
    // Detached for good: it keeps running when every client is gone.
    const detached = await sbx(['run', '-d', '--name', name], 300_000)
    if (detached.exitCode !== 0)
      throw failure(classifySbxFailure(outputOf(detached)), outputOf(detached))

    let selected: SbxResult
    if (record.source === 'clone') {
      const top = await sbx(['exec', name, 'git', 'rev-parse', '--show-toplevel'])
      const workdir = lastLine(top.stdout)
      if (top.exitCode !== 0 || !workdir.startsWith('/'))
        throw failure(classifySbxFailure(outputOf(top)), outputOf(top))
      selected = await guest(
        name,
        [
          'set -e',
          'cd "$1"',
          'if [ -n "$2" ]; then git fetch -q "$4" "$2"; git checkout -q -B "$3" FETCH_HEAD',
          'else git checkout -q -B "$3"; fi',
          'git rev-parse HEAD',
          'git rev-parse --show-toplevel',
        ].join('\n'),
        [workdir, record.ref ?? '', record.branch, GUEST_SOURCE],
        300_000
      )
    } else {
      const url = await forgeUrl(record.basePath, repoRemote)
      selected = await guest(
        name,
        [
          'set -e',
          'GIT_TERMINAL_PROMPT=0 git clone -q -- "$1" "$2"',
          'cd "$2"',
          'if [ -n "$3" ]; then git fetch -q origin "$3"; git checkout -q -B "$4" FETCH_HEAD',
          'else git checkout -q -B "$4"; fi',
          'git rev-parse HEAD',
          'git rev-parse --show-toplevel',
        ].join('\n'),
        [url, 'workspace', record.ref ?? '', record.branch],
        600_000
      )
    }
    if (selected.exitCode !== 0)
      throw failure(classifySbxFailure(outputOf(selected)), outputOf(selected))
    const lines = selected.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    const guestPath = lines.at(-1) ?? ''
    const baseSha = lines.at(-2)
    if (!guestPath.startsWith('/')) throw failure('sbx_failed', 'the guest named no working folder')

    // Panes need tmux in the guest to outlive their clients. The guest user's login shell, which
    // tmux runs in each pane, is printed last: pane tabs are named for it, not the host's shell.
    const tmux = await guest(
      name,
      [
        'command -v tmux >/dev/null 2>&1 || { sudo -n apt-get install -y -q tmux >/dev/null 2>&1 || { echo "tmux install failed"; sudo -n apt-get install -y -q tmux 2>&1 | tail -3; exit 1; }; }',
        'getent passwd "$(id -un)" 2>/dev/null | cut -d: -f7 || true',
      ].join('\n'),
      [],
      300_000
    )
    if (tmux.exitCode !== 0) {
      const code = classifySbxFailure(outputOf(tmux))
      throw failure(code === 'network_blocked' ? 'packages_blocked' : 'sbx_failed', outputOf(tmux))
    }
    const guestShell = guestShellName(lastLine(tmux.stdout))
    return save(record, {
      state: 'running',
      guestPath,
      ...(guestShell ? { guestShell } : {}),
      ...(baseSha && /^[0-9a-f]{40,64}$/.test(baseSha) ? { baseSha } : {}),
      generation: record.generation + 1,
    })
  }

  async function resume(context: SessionExecutionContext): Promise<SessionExecutionContext> {
    let record: SandboxRecord
    try {
      record = requireRecord(context)
    } catch (error) {
      if (error instanceof ExecutionError && error.code === 'context_unavailable')
        return { ...context, state: 'failed', generation: context.generation + 1 }
      throw error
    }
    if (record.archived) return contextOf(record, 'archived')
    if (record.state === 'creating') return contextOf(record, 'failed')
    const entry = await listed(record.name)
    if (entry === 'unknown') return contextOf(record, 'unknown')
    if (entry === 'missing')
      return contextOf(save(record, { generation: record.generation + 1 }), 'failed')
    if (entry.state !== 'running') {
      // Stopped under the session: the guest's processes and tmux sessions are gone.
      if (record.state === 'running')
        record = save(record, {
          state: 'stopped',
          stoppedBy: 'outside',
          generation: record.generation + 1,
        })
      return contextOf(record, 'stopped')
    }
    if (record.state === 'stopped')
      record = save(running(record), { generation: record.generation + 1 })
    // The exact working folder or nothing.
    const top = record.guestPath ? await guestTopLevel(record.name, record.guestPath) : undefined
    if (!top || top !== record.guestPath) return contextOf(record, 'failed')
    return contextOf(record, 'ready')
  }

  async function stopSandbox(record: SandboxRecord): Promise<SandboxRecord> {
    const stopped = await sbx(['stop', record.name], 300_000)
    if (stopped.exitCode !== 0) {
      const entry = await listed(record.name)
      if (entry === 'missing' || (entry !== 'unknown' && entry.state !== 'running'))
        return save(record, { state: 'stopped', stoppedBy: 'adea', panes: [] })
      throw failure(classifySbxFailure(outputOf(stopped)), outputOf(stopped))
    }
    return save(record, {
      state: 'stopped',
      stoppedBy: 'adea',
      panes: [],
      generation: record.generation + 1,
    })
  }

  async function exportWork(record: SandboxRecord): Promise<SandboxHandoff> {
    const dir = join(input.handoffDir, record.name)
    const exportFailed = (what: string) =>
      new ProviderExecutionError(
        'provider_failed',
        `the sandbox's ${what} could not be exported; it is kept`,
        'export_failed'
      )
    let commitsPath: string | undefined
    let changesPath: string | undefined
    let untrackedPath: string | undefined
    let ref: string | undefined
    // A sandbox already gone holds nothing left to save; any other must answer for its work.
    if (record.guestPath && (await listed(record.name)) !== 'missing') {
      // Exec starts a stopped sandbox first.
      const status = await guest(
        record.name,
        WORK_STATUS_SCRIPT,
        [record.guestPath, record.baseSha ?? ''],
        300_000
      )
      const work = status.exitCode === 0 ? parseWorkStatus(status.stdout) : undefined
      if (!work) throw exportFailed('work')
      const files: Array<[name: string, content: string | Buffer]> = []
      if (work.commits > 0) {
        const commits = await guestExport(
          record.name,
          'cd "$1" && if [ -n "$2" ]; then git format-patch --stdout "$2..HEAD"; else git format-patch --stdout --root HEAD; fi',
          [record.guestPath, record.baseSha ?? '']
        )
        if (commits.exitCode !== 0) throw exportFailed('commits')
        if (commits.stdout.trim()) files.push(['commits.patch', commits.stdout])
      }
      // Untracked files first, then the tracked changes, and neither touches the guest's index:
      // staging everything for the diff (`git add -A`) left no untracked file for the tar, so
      // `untracked.tar` came out empty (#336 Q18 recheck).
      if (work.untracked > 0) {
        const tar = await guestExport(record.name, UNTRACKED_TAR_SCRIPT, [record.guestPath])
        const bytes =
          tar.exitCode === 0 ? Buffer.from(tar.stdout.replace(/\s+/g, ''), 'base64') : undefined
        if (!bytes || bytes.byteLength === 0) throw exportFailed('untracked files')
        files.push(
          ['untracked.tar', bytes],
          ['untracked.txt', `${work.untrackedPaths.join('\n')}\n`]
        )
      }
      if (work.uncommitted > 0) {
        const changes = await guestExport(record.name, CHANGES_DIFF_SCRIPT, [record.guestPath])
        if (changes.exitCode !== 0 || !changes.stdout.trim()) throw exportFailed('changes')
        files.push(['changes.diff', changes.stdout])
      }
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      for (const [name, content] of files) writeFileSync(join(dir, name), content, { mode: 0o600 })
      if (files.some(([name]) => name === 'commits.patch')) commitsPath = join(dir, 'commits.patch')
      if (files.some(([name]) => name === 'changes.diff')) changesPath = join(dir, 'changes.diff')
      if (files.some(([name]) => name === 'untracked.tar'))
        untrackedPath = join(dir, 'untracked.tar')
      // Nothing to export, and that was proven.
      if (files.length === 0) writeFileSync(join(dir, 'empty'), '', { mode: 0o600 })
    }
    if (record.source === 'clone') {
      // The sandbox's own remote (present while it runs), into ADEA's handoff refs. A copy of the
      // branch besides the patches: never instead of them.
      const remote = `sandbox-${record.name}`
      const target = `refs/adea/sandboxes/${record.name}/${record.branch}`
      const fetched = await input.git(
        ['fetch', '-q', remote, `+refs/heads/${record.branch}:${target}`],
        record.basePath
      )
      if (fetched.exitCode === 0) ref = target
    }
    return {
      ...(commitsPath ? { commitsPath } : {}),
      ...(changesPath ? { changesPath } : {}),
      ...(untrackedPath ? { untrackedPath } : {}),
      ...(ref ? { ref } : {}),
    }
  }

  /** `refs/sandboxes/*` sbx leaves in the base repository for this sandbox, and its remote. */
  async function cleanBaseRefs(record: SandboxRecord): Promise<void> {
    if (record.source !== 'clone') return
    const refs = await input.git(
      ['for-each-ref', '--format=%(refname)', 'refs/sandboxes/'],
      record.basePath
    )
    if (refs.exitCode === 0)
      for (const refname of refs.stdout.split(/\r?\n/).map((line) => line.trim())) {
        if (!refname) continue
        const parts = refname.split('/')
        if (parts.includes(record.name) || parts.includes(`sandbox-${record.name}`))
          await input.git(['update-ref', '-d', refname], record.basePath)
      }
    await input.git(['remote', 'remove', `sandbox-${record.name}`], record.basePath)
  }

  /** The `sbx exec -it … tmux new-session -A` a pane runs. */
  function launchPane(context: SessionExecutionContext, paneId: string): SandboxPaneLaunch {
    const record = requireRecord(routableExecutionContext(context))
    if (record.state !== 'running')
      throw new ExecutionError('context_unavailable', 'the session sandbox is stopped')
    const tmuxSession = safePane(paneId)
    if (!record.panes.includes(tmuxSession)) save(record, { panes: [...record.panes, tmuxSession] })
    return {
      tmuxSession,
      ...(record.guestShell ? { shell: record.guestShell } : {}),
      args: [
        'exec',
        '-it',
        record.name,
        'tmux',
        'new-session',
        '-A',
        '-s',
        tmuxSession,
        '-c',
        record.guestPath!,
      ],
    }
  }

  return {
    mode: 'sandbox',

    async capability(facts: ExecutionHostFacts): Promise<ExecutionModeCapability> {
      if (!facts.reachable)
        return {
          mode: 'sandbox',
          state: 'unsupported',
          reason: 'host_offline',
          hint: 'This machine is offline.',
        }
      try {
        assertOwnHost(facts.hostId, input.scope)
      } catch {
        return {
          mode: 'sandbox',
          state: 'unsupported',
          reason: 'host_kind',
          hint: 'Sandboxes run on this computer only for now.',
        }
      }
      let status: DockerSandboxesStatus | undefined
      try {
        status = await input.docker()
      } catch {
        status = undefined
      }
      return sandboxCapability(status)
    },

    async prepare(request: SandboxPrepareRequest): Promise<SessionExecutionContext> {
      request.signal?.throwIfAborted()
      assertOwnHost(request.hostId, input.scope)
      let status: DockerSandboxesStatus | undefined
      try {
        status = await input.docker()
      } catch {
        status = undefined
      }
      const capability = sandboxCapability(status)
      if (capability.state !== 'ready')
        throw new ProviderExecutionError(
          capability.state === 'unsupported' ? 'unsupported_mode' : 'prerequisite_missing',
          capability.hint,
          sandboxCapabilityState(status).state
        )
      const existing = input.store.get(request.sessionId)
      if (existing && existing.state !== 'removed' && existing.state !== 'creating')
        return resume(contextOf(existing, 'unknown'))

      const repo = repoForBase(
        input.worktrees.listRepos(input.scope),
        request.projectId,
        request.basePath
      )
      if (repo.kind !== 'git')
        throw new ExecutionError('unsupported_mode', 'sandboxes need a git repository')
      if (repo.layout === 'bare_managed') throw failure('not_main_checkout', 'bare repository')
      const primary = await input.worktrees
        .ensurePrimaryWorktree({ scope: input.scope, repoId: repo.id })
        .catch(() => undefined)
      if (!primary)
        throw new ExecutionError('context_unavailable', 'the project folder is not a git checkout')
      if (!isMainCheckout(primary.canonicalRoot)) throw failure('not_main_checkout', 'worktree')

      const name = sandboxName(request.sessionId)
      const chosen = request.ref ?? input.defaultBaseRef?.(request.projectId)
      const record: SandboxRecord = {
        sessionId: request.sessionId,
        projectId: request.projectId,
        name,
        source: request.source ?? 'clone',
        basePath: primary.canonicalRoot,
        ...(chosen ? { ref: safeRef(chosen, 'the ref') } : {}),
        branch: safeRef(request.name ?? `adea/${name}`, 'the branch'),
        state: 'creating',
        archived: false,
        panes: [],
        ports: [],
        generation: 1,
        updatedAt: now().toISOString(),
      }
      // Half-made sandboxes other failed creates left behind, while Docker Sandboxes answers.
      await reconcile()
      // A create a crash or a failed cleanup interrupted left a half-made sandbox under this
      // name: start over only once it is proven gone, else keep its record and refuse.
      if (input.store.get(request.sessionId)?.state === 'creating' && !(await removeHalfMade(name)))
        throw failure('sbx_failed', 'an earlier sandbox for this session could not be removed')
      // Recorded before anything runs, so a crash leaves a sandbox ADEA can name.
      input.store.put(record)
      inFlight.add(request.sessionId)
      try {
        request.signal?.throwIfAborted()
        const ready = await provision(record, repo.remote)
        return contextOf(ready, 'ready')
      } catch (error) {
        // Nothing was done in it yet: remove it rather than leave a half-made sandbox. When the
        // removal cannot be proven (Docker Sandboxes gone too), the `creating` record stays so
        // `reconcile` and the next create of this session remove it later: ADEA never forgets
        // a sandbox it created.
        // `sbx create --clone` adds `refs/sandboxes/<name>/*` and a `sandbox-<name>` remote to
        // the project before it can fail (#336 Q15): they go with the half-made sandbox.
        if (await removeHalfMade(name)) {
          await cleanBaseRefs(record).catch(() => undefined)
          input.store.delete(request.sessionId)
        }
        throw error
      } finally {
        inFlight.delete(request.sessionId)
      }
    },

    reconcile,

    resume,

    storedBranch(sessionId) {
      const record = input.store.get(sessionId)
      return record && record.state !== 'removed' ? record.branch : undefined
    },

    storedContext(sessionId) {
      const record = input.store.get(sessionId)
      if (!record || record.state === 'removed') return undefined
      return contextOf(record, 'unknown')
    },

    async status(context): Promise<SandboxSessionStatus> {
      const record = requireRecord(context)
      const entry = await listed(record.name)
      if (entry === 'unknown') return { state: 'unknown', lostPanes: [] }
      if (entry === 'missing') return { state: 'missing', lostPanes: record.panes }
      if (entry.state !== 'running') {
        const stoppedBy = record.state === 'stopped' ? (record.stoppedBy ?? 'adea') : 'outside'
        return { state: 'stopped', stoppedBy, lostPanes: record.panes, action: 'restart' }
      }
      const live = await tmuxSessions(record.name)
      return {
        state: 'running',
        lostPanes: live ? record.panes.filter((pane) => !live.includes(pane)) : [],
      }
    },

    async restart(context): Promise<SessionExecutionContext> {
      let record = requireRecord(context)
      if (record.archived)
        throw new ExecutionError('context_unavailable', 'the session is archived')
      const started = await sbx(['run', '-d', '--name', record.name], 300_000)
      if (started.exitCode !== 0)
        throw failure(classifySbxFailure(outputOf(started)), outputOf(started))
      await awaitSandboxRemote(record)
      record = save(running(record), { panes: [], generation: record.generation + 1 })
      return resume(contextOf(record, 'unknown'))
    },

    async stop(context): Promise<SessionExecutionContext> {
      const record = requireRecord(context)
      if (record.state !== 'running')
        return contextOf(record, record.archived ? 'archived' : 'stopped')
      return contextOf(await stopSandbox(record), 'stopped')
    },

    async unarchive(context): Promise<SessionExecutionContext> {
      const record = requireRecord(context)
      if (!record.archived) return resume(contextOf(record, 'unknown'))
      return resume(
        contextOf(save(record, { archived: false, generation: record.generation + 1 }), 'unknown')
      )
    },

    async archive(context): Promise<SessionExecutionContext> {
      let record = requireRecord(context)
      if (record.state === 'running') record = await stopSandbox(record)
      record = save(record, { archived: true, generation: record.generation + 1 })
      return contextOf(record, 'archived')
    },

    async remove(context): Promise<void> {
      let record = requireRecord(context)
      // `sbx stop` drops the `sandbox-<name>` remote and `sbx run -d` restores it (device run,
      // sbx 0.55.0): start a stopped sandbox so its branch can be fetched before it goes.
      if (record.state === 'stopped' && record.source === 'clone') {
        const started = await sbx(['run', '-d', '--name', record.name], 300_000)
        if (started.exitCode === 0) {
          await awaitSandboxRemote(record)
          record = save(record, {})
        }
      }
      await exportWork(record)
      const removed = await sbx(['rm', '--force', record.name], 300_000)
      if (removed.exitCode !== 0 && (await listed(record.name)) !== 'missing')
        throw failure(classifySbxFailure(outputOf(removed)), outputOf(removed))
      save(record, { state: 'removed', panes: [], ports: [] })
      await cleanBaseRefs(record)
      input.store.delete(record.sessionId)
    },

    paneLaunch: launchPane,

    async claimPane(context, terminalId, liveTerminalIds): Promise<SandboxPaneLaunch> {
      const record = requireRecord(routableExecutionContext(context))
      if (record.state !== 'running')
        throw new ExecutionError('context_unavailable', 'the session sandbox is stopped')
      const live = new Set(liveTerminalIds)
      const kept: Record<string, string> = {}
      for (const [terminal, pane] of Object.entries(record.paneTerminals ?? {}))
        if (live.has(terminal)) kept[terminal] = pane
      const shown = new Set(Object.values(kept))
      const guestPanes = (await tmuxSessions(record.name)) ?? []
      const orphan = record.panes.find((pane) => guestPanes.includes(pane) && !shown.has(pane))
      const pane =
        orphan ?? `p-${createHash('sha256').update(terminalId).digest('hex').slice(0, 12)}`
      kept[terminalId] = pane
      // Panes whose guest session is gone are dropped; the claimed one is kept.
      const panes = record.panes.filter((entry) => guestPanes.includes(entry) || entry === pane)
      save(record, { paneTerminals: kept, panes: panes.includes(pane) ? panes : [...panes, pane] })
      return launchPane(context, pane)
    },

    async readiness() {
      let status: DockerSandboxesStatus | undefined
      try {
        status = await input.docker()
      } catch {
        status = undefined
      }
      return sandboxCapabilityState(status)
    },

    async answers() {
      const result = await input
        .sbx(['ls', '--json'], { timeoutMs: SBX_ANSWER_TIMEOUT_MS })
        .catch(() => undefined)
      return result?.exitCode === 0
    },

    async guestRun(context, script, args = [], timeoutMs): Promise<SbxResult> {
      const record = requireRecord(routableExecutionContext(context))
      if (record.state !== 'running' || !record.guestPath)
        throw new ExecutionError('context_unavailable', 'the session sandbox is stopped')
      // Exec would start a stopped sandbox: a guest read never does that behind the person.
      const entry = await listed(record.name)
      if (entry === 'missing' || (entry !== 'unknown' && entry.state !== 'running'))
        throw new ExecutionError('context_unavailable', 'the session sandbox is stopped')
      return guest(record.name, script, [record.guestPath, ...args], timeoutMs)
    },

    async publishPort(context, guestPort): Promise<SandboxPort> {
      const record = requireRecord(routableExecutionContext(context))
      if (!Number.isInteger(guestPort) || guestPort < 1 || guestPort > 65_535)
        throw new ExecutionError('context_unavailable', 'a port is 1 to 65535')
      const existing = record.ports.find((port) => port.guestPort === guestPort)
      const hostPort = existing?.hostPort ?? (await freePort())
      if (!existing) {
        const published = await sbx(['port', 'publish', record.name, `${hostPort}:${guestPort}`])
        if (published.exitCode !== 0)
          throw failure(classifySbxFailure(outputOf(published)), outputOf(published))
        save(record, { ports: [...record.ports, { hostPort, guestPort }] })
      }
      const listing = await guest(record.name, 'ss -ltnH 2>/dev/null || netstat -ltn 2>/dev/null')
      return {
        hostPort,
        guestPort,
        url: `http://127.0.0.1:${hostPort}`,
        guestBinding: listing.exitCode === 0 ? guestBinding(listing.stdout, guestPort) : 'unknown',
      }
    },

    async unpublishPort(context, hostPort): Promise<void> {
      const record = requireRecord(context)
      const port = record.ports.find((entry) => entry.hostPort === hostPort)
      if (!port) return
      const result = await sbx(['port', 'unpublish', record.name, `${hostPort}:${port.guestPort}`])
      if (result.exitCode !== 0)
        throw failure(classifySbxFailure(outputOf(result)), outputOf(result))
      save(record, { ports: record.ports.filter((entry) => entry.hostPort !== hostPort) })
    },

    async workState(context): Promise<SessionWorkState | undefined> {
      const record = requireRecord(context)
      if (!record.guestPath) return undefined
      const result = await guest(record.name, WORK_STATUS_SCRIPT, [
        record.guestPath,
        record.baseSha ?? '',
      ])
      if (result.exitCode !== 0) return undefined
      const work = parseWorkStatus(result.stdout)
      if (!work) return undefined
      const { untrackedPaths: _paths, ...state } = work
      return state
    },

    async workBeforeDelete(context): Promise<SessionWorkState | undefined> {
      let record = requireRecord(context)
      if (!record.guestPath) return undefined
      const entry = await listed(record.name)
      // Gone already: nothing in it to lose.
      if (entry === 'missing')
        return { dirty: false, unpushed: false, uncommitted: 0, untracked: 0, commits: 0 }
      if (entry === 'unknown') return undefined
      const wasRunning = entry.state === 'running'
      // Exec starts a stopped sandbox; it is stopped again after the read.
      const result = await guest(
        record.name,
        WORK_STATUS_SCRIPT,
        [record.guestPath, record.baseSha ?? ''],
        300_000
      )
      if (!wasRunning) {
        record = requireRecord(context)
        await stopSandbox(record).catch(() => undefined)
      }
      if (result.exitCode !== 0) return undefined
      const work = parseWorkStatus(result.stdout)
      if (!work) return undefined
      const { untrackedPaths: _paths, ...state } = work
      return state
    },

    async handoff(context): Promise<SandboxHandoff> {
      return exportWork(requireRecord(context))
    },
  }
}
