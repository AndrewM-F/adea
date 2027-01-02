import { buildDevCommand } from '@adea-ai/dev-view/browser'
import { createSignal, getOwner, onCleanup } from 'solid-js'
import { isExecutionMode } from '@adea-ai/types/execution-mode'
import type { MigrationSnapshotSection } from '@adea-ai/types'
import {
  captureNativeSessionSection,
  type NativeSessionInventoryPage,
  type NativeSessionInventoryScope,
  type NativeSessionInventorySession,
  type NativeSessionInventorySource,
} from '@adea-ai/types/native-session-inventory'
import type {
  NativeSessionInventoryDiagnosticResult,
  NativeSessionInventoryDiagnosticService,
} from '@adea-ai/workspace-ui/platform'
import {
  createUnavailableDevRuntimeService,
  type DevEventSubscription,
  type DevKeyringProblem,
  type DevGitStatusInvalidated,
  type DevProjectSource,
  type DevRuntimeService,
  type DevStreamTransport,
  type DevWorkspaceProjection,
} from '@adea-ai/dev-view/platform'
import {
  devOperationDecoders,
  type DevCommand,
  type DevErrorCode,
  type DevReply,
  type DevRuntimePage,
  type RuntimeSession,
  type Scope,
} from '@adea-ai/types/dev-runtime'

import { createDesktopStreamTransport } from './desktop-stream-transport'
import { createPeerRouter } from './desktop-peer-router'
import { accountPeerLink } from '@adea-ai/workspace-ui/account-peer-link'
import { sessionNameFor } from './session-name'
import type { DevScopeSelection } from './desktop-dev-scope'

const DESKTOP_SESSION_LIST_PAGE_LIMIT = 500
const DESKTOP_SESSION_INVENTORY_MAX_RECORDS = 10_000
const DESKTOP_SESSION_INVENTORY_TIMEOUT_MS = 15_000
const DESKTOP_NATIVE_SESSION_INVENTORY_RECORD_BOUND = 1_000
const DESKTOP_NATIVE_SESSION_INVENTORY_CAPTURE_TIMEOUT_MS = 30_000

const typingLost = (message: string) =>
  void import('@adea-ai/ui/components/ui/toast').then(({ toast }) =>
    toast.error(`That may not have been typed: ${message}`)
  )

/** The structural slice of the injected bridge this module touches. Declared
 *  locally, never imported: the boundary test pins that this module does not
 *  depend on the desktop-bridge module — the injected `window.__adeaDesktop`
 *  global is the only channel to the shell, and even a type-only import would
 *  start couples this file to its module graph. */
type BridgeLike = {
  invoke?: unknown
  devExecute?: unknown
  listen(event: string, handler: (payload: unknown) => void): Promise<() => void>
}

/** The shell event the git status-invalidation pushes ride (published by the
 *  composition's watcher lane; delivered over the gateway's authenticated
 *  SSE stream through the bridge's signed listen path). */

/**
 * The canonical `RuntimeSession.lifecycle` the projection may carry, plus the
 * projection-only `archived`. Kept as a runtime guard because the register can
 * add a lifecycle before this client learns it: an unknown value falls back to
 * `ready` rather than being passed through and rejected by the type.
 */
export const CANONICAL_SESSION_STATES: ReadonlySet<string> = new Set([
  'preparing',
  'ready',
  'active',
  'disconnected',
  'completed',
  'failed',
  'cancelled',
])

export function canonicalSessionState(lifecycle: unknown) {
  return typeof lifecycle === 'string' && CANONICAL_SESSION_STATES.has(lifecycle)
    ? (lifecycle as
        | 'preparing'
        | 'ready'
        | 'active'
        | 'disconnected'
        | 'completed'
        | 'failed'
        | 'cancelled')
    : 'ready'
}

export const GIT_STATUS_INVALIDATED_EVENT = 'git.statusInvalidated'

/** The capability that gates `dev.git.status` — and with it the push
 *  invalidation events derived from the same lane. */
const GIT_STATUS_CAPABILITY = 'dev.git.read'

const STATUS_INVALIDATED_REASONS: ReadonlySet<string> = new Set([
  'tree_changed',
  'refreshed',
  'degraded',
  'refenced',
  'stopped',
])

/** The most changed directories one decoded event keeps; past it, or malformed, it says `all`. */
const STATUS_INVALIDATED_DIRECTORIES_MAX = 256
const STATUS_INVALIDATED_DIRECTORY_LENGTH_MAX = 4_096

/**
 * The changed directories an event names. They only narrow what a pane re-lists, so a malformed
 * or oversized value widens to `all` (re-list everything) instead of dropping the invalidation.
 * An absent one stays absent, which consumers read as `all` too.
 */
function decodeChangedDirectories(value: unknown): readonly string[] | 'all' {
  if (!Array.isArray(value) || value.length > STATUS_INVALIDATED_DIRECTORIES_MAX) return 'all'
  const length = value.length
  const directories = Array.from({ length }) as string[]
  for (let index = 0; index < length; index += 1) {
    const directory = value[index]
    if (typeof directory !== 'string' || directory.length > STATUS_INVALIDATED_DIRECTORY_LENGTH_MAX)
      return 'all'
    directories[index] = directory
  }
  return directories
}

/**
 * Structural guard for the SSE event payload. Transport bytes are untrusted:
 * a payload that does not carry the four typed fields is dropped, never
 * delivered — a malformed frame can never reach a pane. Unknown extra fields
 * are tolerated (additive payload evolution), the known fields are required.
 */
export function decodeStatusInvalidated(value: unknown): DevGitStatusInvalidated | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const candidate = value as Record<string, unknown>
  const worktreeId = candidate.worktreeId
  if (typeof worktreeId !== 'string' || worktreeId.length === 0) return undefined
  const generation = candidate.generation
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation)) return undefined
  const revision = candidate.revision
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision)) return undefined
  const reason = candidate.reason
  if (typeof reason !== 'string' || !STATUS_INVALIDATED_REASONS.has(reason)) return undefined
  const directories = candidate.directories
  const event: {
    worktreeId: string
    generation: number
    revision: number
    reason: DevGitStatusInvalidated['reason']
    directories?: readonly string[] | 'all'
  } = {
    worktreeId,
    generation,
    revision,
    reason: reason as DevGitStatusInvalidated['reason'],
  }
  if (directories !== undefined) event.directories = decodeChangedDirectories(directories)
  return event
}

/** How long one capability snapshot read is shared between callers. */
const CAPABILITY_SNAPSHOT_TTL_MS = 2_000
/** Expired granted snapshots are pruned once enough scopes have accumulated. */
const CAPABILITY_SNAPSHOT_PRUNE_AT = 64

/**
 * One `dev.capability.snapshot` read per scope, shared. Opening Dev View read
 * the snapshot up to five times (the workspace, the utility host, and the
 * capability gate of every push subscriber). Concurrent callers share the
 * in-flight read, and a granted reply is reused for a short TTL; a refusal or
 * a failed read is never cached, so the next caller asks again.
 */
export function createCapabilitySnapshotReader(
  execute: (command: DevCommand) => Promise<DevReply>,
  options: { ttlMs?: number; now?: () => number } = {}
): (scope: Scope) => Promise<DevReply> {
  const ttlMs = options.ttlMs ?? CAPABILITY_SNAPSHOT_TTL_MS
  const now = options.now ?? Date.now
  type Entry = { pending: Promise<DevReply> } | { reply: DevReply; at: number }
  const entries = new Map<string, Entry>()
  let nextPruneAt = 0
  return (scope) => {
    const key = `${scope.accountId}\u0000${scope.workspaceId}\u0000${scope.runtimeNodeId}`
    const entry = entries.get(key)
    if (entry && 'pending' in entry) return entry.pending
    if (entry && now() - entry.at < ttlMs) return Promise.resolve(entry.reply)
    const pending = execute(
      buildDevCommand({ operation: 'dev.capability.snapshot', scope, body: {} })
    )
    const record: Entry = { pending }
    entries.set(key, record)
    pending.then(
      (reply) => {
        if (entries.get(key) !== record) return
        if (reply.ok) entries.set(key, { reply, at: now() })
        else entries.delete(key)
      },
      () => {
        if (entries.get(key) === record) entries.delete(key)
      }
    )
    if (entries.size >= CAPABILITY_SNAPSHOT_PRUNE_AT) {
      const at = now()
      if (at >= nextPruneAt) {
        nextPruneAt = at + ttlMs
        for (const [entryKey, candidate] of entries) {
          if ('reply' in candidate && at - candidate.at >= ttlMs) entries.delete(entryKey)
        }
      }
    }
    return pending
  }
}

/**
 * Builds the push-event surface from the injected bridge (M12): typed,
 * capability-checked, generation-fenced delivery of the shell's
 * `git.statusInvalidated` events over the bridge's existing signed listen
 * path. Capability check: a scope is subscribed only when its capability
 * snapshot (read through the authenticated command path) grants
 * `dev.git.read` — fail closed. Returns undefined when the bridge predates
 * the listen surface; consumers then keep generation-fenced pull.
 *
 * Every subscriber shares one bridge listener: the transport opens with the
 * first admitted subscriber, decodes each frame once and fans it out, and
 * closes when the last one leaves.
 */
export function createDesktopEventSurface(options: {
  bridge: BridgeLike
  execute: (command: DevCommand) => Promise<DevReply>
  /** The shared snapshot read; one is made from `execute` when absent. */
  readCapabilitySnapshot?: (scope: Scope) => Promise<DevReply>
}): DevEventSubscription | undefined {
  const { bridge } = options
  if (typeof bridge.listen !== 'function') return undefined
  const readGrants =
    options.readCapabilitySnapshot ?? createCapabilitySnapshotReader(options.execute)

  /** Capability gate: subscribe only when the scope may read git status. */
  async function maySubscribe(scope: Scope): Promise<boolean> {
    try {
      const reply = await readGrants(scope)
      if (!reply.ok) return false
      const snapshot = reply.value as { granted?: readonly string[] } | undefined
      return snapshot?.granted?.includes(GIT_STATUS_CAPABILITY) === true
    } catch {
      return false
    }
  }

  const listeners = new Set<(event: DevGitStatusInvalidated) => void>()
  let transport: Promise<(() => void) | undefined> | undefined

  function openTransport(): void {
    if (transport) return
    const opening: Promise<(() => void) | undefined> = bridge
      .listen(GIT_STATUS_INVALIDATED_EVENT, (message) => {
        const payload = (message as { payload?: unknown } | undefined)?.payload
        const parsed = decodeStatusInvalidated(payload)
        if (!parsed) return // malformed frame dropped, never trusted
        for (const listener of listeners) listener(parsed)
      })
      .then(
        (dispose) => {
          // Everyone left while the bind was in flight.
          if (transport !== opening) closeQuietly(dispose)
          return dispose
        },
        () => {
          // Push unavailable; pull remains the fallback. A later subscriber may try again.
          if (transport === opening) transport = undefined
          return undefined
        }
      )
    transport = opening
  }

  function closeTransportWhenIdle(): void {
    if (listeners.size > 0 || !transport) return
    const closing = transport
    transport = undefined
    void closing.then(closeQuietly)
  }

  return {
    on(event, scope, listener) {
      if (event !== 'git.statusInvalidated') return () => undefined
      let closed = false
      // A listener of its own, so one subscriber's teardown never removes another's.
      const deliver = (parsed: DevGitStatusInvalidated) => {
        if (!closed) listener(parsed)
      }
      void maySubscribe(scope).then((admitted) => {
        if (!admitted || closed) return // fail closed: no transport, no listener
        listeners.add(deliver)
        openTransport()
      })
      return () => {
        if (closed) return
        closed = true
        listeners.delete(deliver)
        closeTransportWhenIdle()
      }
    },
  }
}

function closeQuietly(dispose: (() => void) | undefined): void {
  try {
    dispose?.()
  } catch {
    /* teardown is best-effort */
  }
}

/** Refusals a retry cannot change: the cloud or the shell said no. */
const DEFINITIVE_REFUSALS: ReadonlySet<string> = new Set([
  'unauthorized',
  'forbidden',
  'identity_mismatch',
  'workspace_unavailable',
  'runtime_node_revoked',
])
const RETRY_DELAYS_MS: readonly number[] = [2_000, 4_000, 8_000, 16_000, 30_000]

/**
 * Binds Dev View to the shell's authenticated channel. The bridge is injected
 * only into the packaged desktop window; a normal web tab remains explicitly
 * unavailable rather than attempting a direct loopback connection.
 *
 * The scope is never read from a renderer global: the shell projects the
 * scope it verified against the cloud for the signed identity bind, and this
 * adapter consumes that projection. Until the shell reports a bound scope,
 * the service is truthfully unavailable — a guessed or synthetic scope is
 * never used to build commands (spec: provider invariant 4).
 */
export function createDesktopDevRuntimeService(
  options: {
    scope?: Scope
    /** The device workspace scope selection this runtime must wait for; the
     *  shell's scope is read only AFTER it settles (ADR 0011). A refusal keeps
     *  the service unavailable with the shell's typed reason. */
    scopeSelection?: Promise<DevScopeSelection>
    /** Selects the scope again after a refusal the cloud or the network may clear (not after a
     *  definitive no). Without it a refusal at launch would hold for the workspace's lifetime. */
    retrySelection?: () => Promise<DevScopeSelection>
    /** Delays before each retry; the retries stop after the last. Tests shorten it. */
    retryDelaysMs?: readonly number[]
    /** How often a shell that waits for room on a full disk is asked again. Tests shorten it. */
    faultRetryMs?: number
    /** The cloud workspace this runtime serves. A shell scope for any other
     *  workspace (a stale selection, a paired binding elsewhere) keeps the
     *  service unavailable instead of showing another workspace's Dev data. */
    expectedWorkspaceId?: string
  } = {}
): DevRuntimeService {
  const unavailable = createUnavailableDevRuntimeService({ reason: 'channel_unauthenticated' })
  const bridge = typeof window === 'undefined' ? undefined : window.__adeaDesktop
  const execute = bridge?.devExecute as ((command: DevCommand) => Promise<DevReply>) | undefined
  // The signed legacy invoke on the injected bridge object (never the shared
  // desktop-bridge module) carries the shell's scope projection.
  const bridgeInvoke = bridge?.invoke as
    | (<T>(cmd: string, args?: Record<string, unknown>) => Promise<T>)
    | undefined
  // Bulk-stream attach surface (#399 residue): present only when the injected
  // bridge carries the relay signing seam; otherwise panes keep the bounded
  // control path. The channel secret never crosses into this layer.
  const streams = bridge ? createDesktopStreamTransport({ bridge }) : undefined
  // Push-event surface (M12): typed, capability-checked, generation-fenced
  // delivery of `git.statusInvalidated` over the bridge's signed listen path.
  // Absent on a web non-desktop runtime — panes keep generation-fenced pull.
  const readCapabilitySnapshot = execute ? createCapabilitySnapshotReader(execute) : undefined
  const events =
    bridge && execute
      ? createDesktopEventSurface({ bridge, execute, readCapabilitySnapshot })
      : undefined

  if (options.scope) {
    // Commands for a machine this app controls go there; any other scope is refused (adea#315).
    const boundScope = options.scope
    const router = execute
      ? createPeerRouter({
          execute,
          self: () => boundScope,
          nameSession: sessionNameFor,
          account: () => accountPeerLink(boundScope.workspaceId),
          onTypingLost: typingLost,
        })
      : undefined
    return createBoundService({
      execute: router?.execute,
      shellScope: options.scope,
      streams: router ? router.streams(streams) : streams,
      events,
      readCapabilitySnapshot,
    })
  }
  if (!execute || !bridgeInvoke || typeof window === 'undefined') return unavailable
  const sharedSnapshot = readCapabilitySnapshot ?? createCapabilitySnapshotReader(execute)

  // Authoritative scope projection: the shell's verified binding, fetched
  // over the signed legacy channel. A refusal keeps the service unavailable
  // with the shell's reason — the renderer never self-asserts a scope.
  let shellScope: Scope | undefined
  let bindRefusal: { code: string; message: string } | undefined
  // The shell could not compose its Dev Runtime host (a fixed, typed reason; no detail).
  let runtimeFault: DevErrorCode | undefined
  let keyringProblem: DevKeyringProblem | undefined
  // The shell's disk was full: asking again lets it start its host once there is room.
  let faultRetrying = false
  // This app's own scope and the machines it controls (adea#315): every other scope is refused.
  const router = createPeerRouter({
    execute,
    self: () => shellScope,
    nameSession: sessionNameFor,
    account: () => accountPeerLink(shellScope?.workspaceId),
    onTypingLost: typingLost,
  })
  const routedStreams = router.streams(streams)
  // The scope projection settles after the first render of any view that reads `state()`, so
  // the state is a tracked read: a view that rendered "unavailable" re-reads when it settles.
  const [settled, setSettled] = createSignal(0)

  const KEYRING_PROBLEMS = new Set([
    'no_session_bus',
    'no_secret_service',
    'keyring_locked',
    'keyring_unknown',
  ])
  const readRuntimeFault = async (): Promise<
    { code: DevErrorCode; keyringProblem?: DevKeyringProblem } | undefined
  > => {
    try {
      const status = await bridgeInvoke<{
        status?: string
        reason?: string
        keyringProblem?: unknown
        retrying?: unknown
        broughtBack?: { kept?: unknown; copyFrom?: unknown }
      }>('desktop_dev_runtime_status')
      faultRetrying = status?.status === 'unavailable' && status.retrying === true
      if (status?.status !== 'unavailable') {
        const { kept, copyFrom } = status?.broughtBack ?? {}
        if (typeof kept === 'string' && typeof copyFrom === 'string')
          void import('./desktop-kept-chats').then(({ showBroughtBack }) =>
            showBroughtBack('projects and sessions', { kept, copyFrom })
          )
        return undefined
      }
      if (status.reason === 'corrupt_state' || status.reason === 'unsupported_version')
        return { code: status.reason }
      const problem = status.keyringProblem
      return typeof problem === 'string' && KEYRING_PROBLEMS.has(problem)
        ? { code: 'auth_required', keyringProblem: problem as DevKeyringProblem }
        : { code: 'auth_required' }
    } catch {
      // A shell without the command composes its host or fails to boot: no fault to report.
      return undefined
    }
  }
  const bind = async (selection: Promise<DevScopeSelection> | undefined) => {
    try {
      const picked = await (selection ?? Promise.resolve(undefined))
      if (picked && !picked.ok) {
        bindRefusal = { code: picked.code, message: picked.message }
        return undefined
      }
      const scope = await bridgeInvoke<Scope>('desktop_identity_scope')
      if (!scope) return undefined
      // The device-local identity is the shell's own and needs no workspace match; every other
      // scope must be the one the UI shows (fail closed against another workspace's data).
      const deviceLocal = picked?.ok === true && picked.kind === 'guest'
      const selectionChanged =
        picked?.ok === true &&
        (scope.accountId !== picked.scope.accountId ||
          scope.workspaceId !== picked.scope.workspaceId ||
          scope.runtimeNodeId !== picked.scope.runtimeNodeId)
      if (
        selectionChanged ||
        (!deviceLocal &&
          options.expectedWorkspaceId &&
          scope.workspaceId !== options.expectedWorkspaceId)
      ) {
        bindRefusal = {
          code: 'identity_mismatch',
          message: 'the shell scope belongs to a different workspace',
        }
        return undefined
      }
      bindRefusal = undefined
      shellScope = scope
      const fault = await readRuntimeFault()
      runtimeFault = fault?.code
      keyringProblem = fault?.keyringProblem
      return scope
    } catch (error: unknown) {
      bindRefusal = {
        code: 'unauthenticated',
        message: error instanceof Error ? error.message : 'identity scope is unbound',
      }
      return undefined
    }
  }
  // The current projection: a retry replaces it, so later reads follow the latest attempt.
  let projectedScope = bind(options.scopeSelection)
  const first = projectedScope
  const retryDelays = options.retryDelaysMs ?? RETRY_DELAYS_MS
  let retryAttempt = 0
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const scheduleRetry = () => {
    const delay = retryDelays[retryAttempt]
    if (
      stopped ||
      shellScope ||
      !options.retrySelection ||
      delay === undefined ||
      (bindRefusal && DEFINITIVE_REFUSALS.has(bindRefusal.code))
    )
      return
    retryAttempt += 1
    retryTimer = setTimeout(() => {
      if (stopped) return
      const next = bind(options.retrySelection!())
      projectedScope = next
      void next.then(() => {
        setSettled((tick) => tick + 1)
        scheduleRetry()
        askAgain()
      })
    }, delay)
  }
  const askAgain = () => {
    if (stopped || !shellScope || !faultRetrying) return
    retryTimer = setTimeout(() => {
      void readRuntimeFault().then((fault) => {
        if (faultRetrying) return askAgain()
        runtimeFault = fault?.code
        keyringProblem = fault?.keyringProblem
        setSettled((tick) => tick + 1)
      })
    }, options.faultRetryMs ?? 15_000)
  }
  void first.then(() => {
    setSettled((tick) => tick + 1)
    scheduleRetry()
    askAgain()
  })
  if (getOwner())
    onCleanup(() => {
      stopped = true
      clearTimeout(retryTimer)
    })

  return {
    ready: first.then(() => undefined),
    state: () => {
      settled()
      if (!shellScope)
        return { status: 'unavailable' as const, reason: 'channel_unauthenticated' as const }
      if (runtimeFault)
        return {
          status: 'unavailable' as const,
          reason: runtimeFault,
          ...(keyringProblem ? { keyringProblem } : {}),
          ...(faultRetrying ? { waitingForDisk: true as const } : {}),
        }
      return { status: 'ready' as const }
    },
    // Tracked like `state`: a view that read no scope while the shell was still binding must
    // re-read when the bind settles, or it keeps saying the runtime is not running.
    preferenceScope: () => {
      settled()
      return shellScope
    },
    ...(streams ? { streams: () => routedStreams } : {}),
    ...(events ? { events: () => events } : {}),
    projection: async (requestedScope) => {
      const scope = await projectedScope
      if (!scope) {
        throw new Error(bindRefusal?.message ?? 'identity scope is unbound')
      }
      if (!sameScope(scope, requestedScope)) {
        throw new Error('requested scope does not match the shell binding')
      }
      const [projects, sessions] = await Promise.all([
        executeOperation(execute, 'dev.project.list', scope, {}),
        executeAllSessionPages(execute, scope),
      ])
      return toProjection(projects, sessions)
    },
    capabilitySnapshot: async (requestedScope) => {
      const scope = await projectedScope
      if (!scope || !sameScope(scope, requestedScope)) {
        return unavailable.capabilitySnapshot(requestedScope)
      }
      const reply = await sharedSnapshot(scope)
      return reply.ok ? readSnapshot(reply, scope) : unavailable.capabilitySnapshot(requestedScope)
    },
    execute: async (command) => {
      try {
        return reviveBufferJson(await router.execute(command))
      } catch (error) {
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: false,
          error: {
            code: 'channel_unauthenticated',
            retryable: true,
            message: channelFailureText(error),
            observedAt: new Date().toISOString(),
          },
        }
      }
    },
  }
}

/** An explicitly provided scope (tests, future bind-aware entry) binds at
 *  construction; commands are still checked against the shell at the gate. */
function createBoundService(options: {
  execute?: (command: DevCommand) => Promise<DevReply>
  shellScope: Scope
  streams?: DevStreamTransport
  events?: DevEventSubscription
  readCapabilitySnapshot?: (scope: Scope) => Promise<DevReply>
}): DevRuntimeService {
  const { shellScope } = options
  const execute = options.execute
  const unavailable = createUnavailableDevRuntimeService({ reason: 'channel_unauthenticated' })
  if (!execute) return unavailable
  const readCapabilitySnapshot =
    options.readCapabilitySnapshot ?? createCapabilitySnapshotReader(execute)
  return {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => shellScope,
    ...(options.streams ? { streams: () => options.streams } : {}),
    ...(options.events ? { events: () => options.events } : {}),
    projection: async (requestedScope) => {
      const [projects, sessions] = await Promise.all([
        executeOperation(execute, 'dev.project.list', requestedScope, {}),
        executeAllSessionPages(execute, requestedScope),
      ])
      return toProjection(projects, sessions)
    },
    capabilitySnapshot: async (requestedScope) => {
      const reply = await readCapabilitySnapshot(requestedScope)
      return reply.ok
        ? readSnapshot(reply, requestedScope)
        : unavailable.capabilitySnapshot(requestedScope)
    },
    execute: async (command) => {
      try {
        return reviveBufferJson(await execute(command))
      } catch (error) {
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: false,
          error: {
            code: 'channel_unauthenticated',
            retryable: true,
            message: channelFailureText(error),
            observedAt: new Date().toISOString(),
          },
        }
      }
    },
  }
}

/** Panes show this text, so the browser's own words for a request nobody answered never reach it. */
function channelFailureText(error: unknown): string {
  if (error instanceof TypeError) return "ADEA isn't answering. Try again."
  return error instanceof Error ? error.message : 'authenticated desktop channel failed'
}

function sameScope(left: Scope, right: Scope): boolean {
  return (
    left.accountId === right.accountId &&
    left.workspaceId === right.workspaceId &&
    left.runtimeNodeId === right.runtimeNodeId
  )
}

function copyInventoryScope(scope: Scope): NativeSessionInventoryScope | undefined {
  if (
    typeof scope.accountId !== 'string' ||
    scope.accountId.length === 0 ||
    typeof scope.runtimeNodeId !== 'string' ||
    scope.runtimeNodeId.length === 0 ||
    typeof scope.workspaceId !== 'string' ||
    scope.workspaceId.length === 0
  ) {
    return undefined
  }
  return Object.freeze({
    accountId: scope.accountId,
    runtimeNodeId: scope.runtimeNodeId,
    workspaceId: scope.workspaceId,
  })
}

async function withDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let abortListener: (() => void) | undefined
  try {
    if (signal?.aborted) throw new Error('desktop session inventory read was cancelled')
    const races: Promise<T>[] = [
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('desktop session inventory read timed out')),
          timeoutMs
        )
      }),
    ]
    if (signal) {
      races.push(
        new Promise<never>((_, reject) => {
          abortListener = () => reject(new Error('desktop session inventory read was cancelled'))
          signal.addEventListener('abort', abortListener, { once: true })
          if (signal.aborted) abortListener()
        })
      )
    }
    const result = await Promise.race(races)
    if (signal?.aborted) throw new Error('desktop session inventory read was cancelled')
    return result
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (signal && abortListener) signal.removeEventListener('abort', abortListener)
  }
}

async function executeSessionListPage(
  execute: (command: DevCommand) => Promise<DevReply>,
  scope: Scope,
  input: Readonly<{ cursor?: string; limit: number }>,
  timeoutMs = DESKTOP_SESSION_INVENTORY_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<DevRuntimePage<RuntimeSession>> {
  if (
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > DESKTOP_SESSION_LIST_PAGE_LIMIT ||
    (input.cursor !== undefined &&
      (typeof input.cursor !== 'string' || input.cursor.length === 0 || input.cursor.length > 512))
  ) {
    throw new Error('desktop session inventory request is outside the supported bounds')
  }
  const command = buildDevCommand({
    operation: 'dev.session.list',
    scope,
    body: {
      ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      limit: input.limit,
    },
  })
  let rawReply: DevReply
  try {
    rawReply = await withDeadline(execute(command), timeoutMs, signal)
    if (signal?.aborted) throw new Error('desktop session inventory read was cancelled')
  } catch (error) {
    if (error instanceof Error && error.message === 'desktop session inventory read timed out') {
      throw error
    }
    throw new Error('desktop session inventory read is unavailable', {
      // The public message stays generic; capture serializes neither this
      // local cause nor host transport details into snapshot product data.
      cause: error,
    })
  }
  let reply: DevReply
  try {
    reply = devOperationDecoders['dev.session.list'].reply(rawReply)
  } catch {
    throw new Error('desktop session inventory returned a malformed runtime reply')
  }
  if (signal?.aborted) throw new Error('desktop session inventory read was cancelled')
  if (!reply.ok) throw new Error('desktop session inventory read is unavailable')
  const value = reply.value as unknown as DevRuntimePage<RuntimeSession>
  if (!value || typeof value !== 'object' || !Array.isArray(value.items)) {
    throw new Error('desktop session inventory returned a malformed or oversized page')
  }
  const items = value.items
  const nextCursor = value.nextCursor
  if (
    items.length > input.limit ||
    typeof value.observedAt !== 'string' ||
    (nextCursor !== undefined &&
      (typeof nextCursor !== 'string' || nextCursor.length === 0 || nextCursor.length > 512))
  ) {
    throw new Error('desktop session inventory returned a malformed or oversized page')
  }
  for (const session of items) {
    if (!sameScope(session.scope, scope))
      throw new Error('desktop session inventory returned a record outside the bound scope')
  }
  if (items.length === 0 && nextCursor !== undefined) {
    throw new Error('desktop session inventory returned an empty page with a continuation')
  }
  if (nextCursor !== undefined && items[items.length - 1]?.id !== nextCursor) {
    throw new Error('desktop session inventory cursor does not match the last returned identity')
  }
  return value
}

async function executeAllSessionPages(
  execute: (command: DevCommand) => Promise<DevReply>,
  scope: Scope
): Promise<{ items: readonly Record<string, unknown>[] }> {
  const items: RuntimeSession[] = []
  const seenIds = new Set<string>()
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  for (;;) {
    const page = await executeSessionListPage(execute, scope, {
      ...(cursor !== undefined ? { cursor } : {}),
      limit: DESKTOP_SESSION_LIST_PAGE_LIMIT,
    })
    for (const session of page.items) {
      if (seenIds.has(session.id))
        throw new Error('desktop session inventory returned duplicate ids')
      seenIds.add(session.id)
      items.push(session)
      if (items.length > DESKTOP_SESSION_INVENTORY_MAX_RECORDS)
        throw new Error('desktop session projection exceeded its supported bound')
    }
    if (page.nextCursor === undefined) return { items }
    if (page.items.length === 0)
      throw new Error('desktop session inventory returned an empty continuation page')
    if (seenCursors.has(page.nextCursor))
      throw new Error('desktop session inventory repeated a continuation cursor')
    seenCursors.add(page.nextCursor)
    cursor = page.nextCursor
  }
}

/**
 * Compose the snapshot inventory from the service's authenticated runtime
 * binding. The scope is read from the service itself and rechecked for every
 * page; callers cannot declare an arbitrary scope. Only allowlisted identity,
 * owner and lifecycle fields cross into the database snapshot adapter.
 */
export function createDesktopNativeSessionInventorySource(
  service: Pick<DevRuntimeService, 'execute' | 'preferenceScope' | 'state'>,
  options: Readonly<{ signal?: AbortSignal; timeoutMs?: number }> = {}
): NativeSessionInventorySource | undefined {
  const timeoutMs = options.timeoutMs ?? DESKTOP_SESSION_INVENTORY_TIMEOUT_MS
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > DESKTOP_SESSION_INVENTORY_TIMEOUT_MS
  ) {
    return undefined
  }
  let runtimeScope: Scope | undefined
  try {
    if (service.state().status !== 'ready') return undefined
    runtimeScope = service.preferenceScope?.()
  } catch {
    return undefined
  }
  const authorizedScope = runtimeScope ? copyInventoryScope(runtimeScope) : undefined
  if (!runtimeScope || !authorizedScope) return undefined
  const boundScope = Object.freeze({ ...runtimeScope })

  return Object.freeze({
    authorizedScopes: Object.freeze([authorizedScope]),
    listRuntimeSessions: async (
      input: Readonly<{ cursor?: string; limit: number }>
    ): Promise<NativeSessionInventoryPage> => {
      if (options.signal?.aborted) throw new Error('desktop session inventory read was cancelled')
      let currentScope: Scope | undefined
      try {
        if (service.state().status !== 'ready')
          throw new Error('desktop session inventory runtime is unavailable')
        currentScope = service.preferenceScope?.()
      } catch {
        throw new Error('desktop session inventory runtime is unavailable')
      }
      if (!currentScope || !sameScope(currentScope, boundScope))
        throw new Error('desktop session inventory runtime scope changed')

      const page = await executeSessionListPage(
        service.execute,
        boundScope,
        input,
        timeoutMs,
        options.signal
      )
      if (options.signal?.aborted) throw new Error('desktop session inventory read was cancelled')
      let verifiedScope: Scope | undefined
      try {
        if (service.state().status === 'ready') verifiedScope = service.preferenceScope?.()
      } catch {
        verifiedScope = undefined
      }
      if (!verifiedScope || !sameScope(verifiedScope, boundScope))
        throw new Error('desktop session inventory runtime scope changed during the read')
      const seenIds = new Set<string>()
      const safeItems: NativeSessionInventorySession[] = page.items.map((session) => {
        if (
          typeof session.id !== 'string' ||
          session.id.length === 0 ||
          !sameScope(session.scope, boundScope) ||
          seenIds.has(session.id)
        ) {
          throw new Error('desktop session inventory page violates its bound identity')
        }
        seenIds.add(session.id)
        return Object.freeze({
          activeHarnessRunId: session.activeHarnessRunId,
          agentProfileId: session.agentProfileId,
          agentProfileVersion: session.agentProfileVersion,
          archived: session.archived,
          generation: session.generation,
          harnessInstallationId: session.harnessInstallationId,
          id: session.id,
          lifecycle: session.lifecycle,
          projectId: session.projectId,
          scope: authorizedScope,
          version: session.version,
          worktreeId: session.worktreeId,
        })
      })
      return Object.freeze({
        items: Object.freeze(safeItems),
        ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      })
    },
  })
}

/**
 * On-demand local diagnostic used only by the workspace's machine list
 * (runtime-nodes-pane.tsx). Ownership comes from the service's signed preference scope;
 * the UI supplies only its workspace, independently of cloud host registration. The returned
 * section is allowlisted and bounded before it can be downloaded locally.
 */
export function createDesktopNativeSessionInventoryDiagnosticService(
  service: Pick<DevRuntimeService, 'execute' | 'preferenceScope' | 'state'>,
  options: Readonly<{
    authorizationContext?: () => string | undefined
    timeoutMs?: number
  }> = {}
): NativeSessionInventoryDiagnosticService {
  const timeoutMs = options.timeoutMs ?? DESKTOP_NATIVE_SESSION_INVENTORY_CAPTURE_TIMEOUT_MS
  const validTimeout =
    Number.isSafeInteger(timeoutMs) &&
    timeoutMs > 0 &&
    timeoutMs <= DESKTOP_NATIVE_SESSION_INVENTORY_CAPTURE_TIMEOUT_MS

  function readAuthorizationContext(): string | undefined {
    if (!options.authorizationContext) return undefined
    try {
      const value = options.authorizationContext()
      return typeof value === 'string' ? value : undefined
    } catch {
      return undefined
    }
  }

  const hasAuthorizationContext = options.authorizationContext !== undefined
  const boundAuthorizationContext = readAuthorizationContext()

  function authorizationContextMatches(): boolean {
    return (
      !hasAuthorizationContext ||
      (boundAuthorizationContext !== undefined &&
        readAuthorizationContext() === boundAuthorizationContext)
    )
  }

  function currentScope(): Scope | undefined {
    try {
      return service.state().status === 'ready' ? service.preferenceScope?.() : undefined
    } catch {
      return undefined
    }
  }

  let hasLastIdentity = false
  let lastAccountId: string | undefined
  let lastWorkspaceId: string | undefined
  let lastRuntimeNodeId: string | undefined
  let identityGeneration = 0

  function scopeIdentity(): string | undefined {
    if (!authorizationContextMatches()) return undefined
    const scope = currentScope()
    if (!scope) return undefined
    if (
      !hasLastIdentity ||
      scope.accountId !== lastAccountId ||
      scope.workspaceId !== lastWorkspaceId ||
      scope.runtimeNodeId !== lastRuntimeNodeId
    ) {
      hasLastIdentity = true
      lastAccountId = scope.accountId
      lastWorkspaceId = scope.workspaceId
      lastRuntimeNodeId = scope.runtimeNodeId
      identityGeneration += 1
    }
    // Keep account, workspace, and login identifiers out of UI state and
    // downloaded output. The opaque generation only fences this provider.
    return `native-session-binding-${identityGeneration}`
  }

  return Object.freeze({
    scopeIdentity,
    async capture(input): Promise<NativeSessionInventoryDiagnosticResult> {
      if (input.signal?.aborted) return { status: 'unknown', reason: 'cancelled' }
      if (!validTimeout) return { status: 'unknown', reason: 'unavailable' }
      if (!authorizationContextMatches()) {
        return { status: 'unknown', reason: 'ownership_mismatch' }
      }
      const boundScope = currentScope()
      if (!boundScope) return { status: 'unknown', reason: 'unavailable' }
      if (
        input.workspaceId !== boundScope.workspaceId ||
        (input.runtimeNodeId !== undefined && input.runtimeNodeId !== boundScope.runtimeNodeId)
      ) {
        return { status: 'unknown', reason: 'ownership_mismatch' }
      }

      const captureAbort = new AbortController()
      let timedOut = false
      const onAbort = () => captureAbort.abort()
      input.signal?.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => {
        timedOut = true
        captureAbort.abort()
      }, timeoutMs)

      try {
        const source = createDesktopNativeSessionInventorySource(service, {
          signal: captureAbort.signal,
          timeoutMs: Math.min(DESKTOP_SESSION_INVENTORY_TIMEOUT_MS, timeoutMs),
        })
        if (!source) return { status: 'unknown', reason: 'unavailable' }
        const contextBoundSource: NativeSessionInventorySource = Object.freeze({
          authorizedScopes: source.authorizedScopes,
          async listRuntimeSessions(pageInput) {
            if (!authorizationContextMatches()) {
              throw new Error('desktop authorization context changed')
            }
            const page = await source.listRuntimeSessions(pageInput)
            if (!authorizationContextMatches()) {
              throw new Error('desktop authorization context changed during the read')
            }
            return page
          },
        })
        const section = (await captureNativeSessionSection(
          contextBoundSource,
          DESKTOP_NATIVE_SESSION_INVENTORY_RECORD_BOUND,
          {
            pageTimeoutMs: Math.min(DESKTOP_SESSION_INVENTORY_TIMEOUT_MS, timeoutMs),
            signal: captureAbort.signal,
          }
        )) as MigrationSnapshotSection<'nativeSessions'>
        if (captureAbort.signal.aborted) {
          return { status: 'unknown', reason: timedOut ? 'timed_out' : 'cancelled' }
        }
        if (!authorizationContextMatches()) {
          return { status: 'unknown', reason: 'ownership_mismatch' }
        }
        const current = currentScope()
        if (!current || !sameScope(current, boundScope)) {
          return { status: 'unknown', reason: 'ownership_mismatch' }
        }
        return Object.freeze({ status: 'captured', section })
      } catch {
        if (input.signal?.aborted) return { status: 'unknown', reason: 'cancelled' }
        if (timedOut) return { status: 'unknown', reason: 'timed_out' }
        if (!authorizationContextMatches()) {
          return { status: 'unknown', reason: 'ownership_mismatch' }
        }
        const current = currentScope()
        if (!current || !sameScope(current, boundScope)) {
          return { status: 'unknown', reason: 'ownership_mismatch' }
        }
        return { status: 'unknown', reason: 'read_failed' }
      } finally {
        clearTimeout(timer)
        input.signal?.removeEventListener('abort', onAbort)
      }
    },
  })
}

async function executeOperation(
  execute: (command: DevCommand) => Promise<DevReply>,
  operation: 'dev.project.list' | 'dev.session.list',
  scope: Scope,
  body: Record<string, unknown>
) {
  const command = buildDevCommand({ operation, scope, body })
  const reply = (await execute(command)) as DevReply
  if (!reply.ok) throw new Error(reply.error.message)
  return reply.value as { items: readonly Record<string, unknown>[] }
}

/**
 * The project's code source from its register binding: a managed bare clone
 * (`layout: 'bare_managed'`) is `remote_only`, any other bound repository is
 * `local_repo`, and a binding without repositories is `none`.
 */
function projectSource(repos: readonly unknown[] | undefined, repoIds: unknown): DevProjectSource {
  if (repos) {
    for (let index = 0; index < repos.length; index += 1) {
      const repo = repos[index]
      if (
        typeof repo === 'object' &&
        repo !== null &&
        (repo as { layout?: unknown }).layout === 'bare_managed'
      )
        return 'remote_only'
    }
  }
  return (repos !== undefined && repos.length > 0) || (Array.isArray(repoIds) && repoIds.length > 0)
    ? 'local_repo'
    : 'none'
}

/**
 * The flat Dev projection: every project binding the register returns, in
 * register order, with its sessions. Nothing is dropped for lacking a parent:
 * the register has no groups, and names come from the host's cloud list.
 */
/**
 * The shell answers over JSON, which turns a Node Buffer into {type: 'Buffer', data: number[]}. A
 * file read carries its bytes that way, and the reply decoder wants a Uint8Array, so opening any file
 * ended on "operation failed / The file could not be opened". Buffer-shaped values become Uint8Array
 * again; everything else is left as it is.
 */
export function reviveBufferJson<T>(value: T): T {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1)
      value[index] = reviveBufferJson(value[index])
    return value
  }
  if (!value || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  if (record.type === 'Buffer') {
    const data = record.data
    if (Array.isArray(data)) {
      let ownKeys = 0
      for (const key in record) {
        if (Object.hasOwn(record, key)) {
          ownKeys += 1
          if (ownKeys > 2) break
        }
      }
      if (ownKeys === 2) {
        const length = data.length
        let valid = true
        for (let index = 0; index < length; index += 1) {
          const byte = data[index]
          if (!Number.isInteger(byte) || (byte as number) < 0 || (byte as number) > 255) {
            valid = false
            break
          }
        }
        if (valid) return new Uint8Array(data) as unknown as T
      }
    }
  } else if (ArrayBuffer.isView(value)) {
    return value
  }
  for (const key in record) {
    if (Object.hasOwn(record, key)) record[key] = reviveBufferJson(record[key])
  }
  return value
}

/** The directory name of the project's first bound repository, when the runtime reports one. */
function localProjectName(repos: readonly unknown[] | undefined): string | undefined {
  const root = (repos?.[0] as { canonicalRoot?: unknown } | undefined)?.canonicalRoot
  if (typeof root !== 'string') return undefined
  const length = root.length
  let end = length
  while (end > 0) {
    const code = root.charCodeAt(end - 1)
    if (code !== 47 && code !== 92) break
    end -= 1
  }
  if (end === 0) return undefined
  let start = end
  while (start > 0) {
    const code = root.charCodeAt(start - 1)
    if (code === 47 || code === 92) break
    start -= 1
  }
  const nameLength = end - start
  return nameLength > 0 && nameLength <= 120 ? root.slice(start, end) : undefined
}

type ProjectedSleep = NonNullable<
  DevWorkspaceProjection['projects'][number]['sessions'][number]['sleep']
>

/** A session's sleep record as the sidebar reads it (adea#394); anything malformed is awake. */
function projectedSleep(raw: unknown): ProjectedSleep | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const sleep = raw as Record<string, unknown>
  const reason = sleep.reason
  if (reason !== 'idle' && reason !== 'manual') return undefined
  const sleptAt = sleep.sleptAt
  if (typeof sleptAt !== 'string') return undefined
  const failure = sleep.wakeFailure as Record<string, unknown> | undefined
  const projected: { -readonly [K in keyof ProjectedSleep]: ProjectedSleep[K] } = {
    reason,
    sleptAt,
  }
  if (failure) {
    const code = failure.code
    const message = failure.message
    if (typeof code === 'string' && typeof message === 'string')
      projected.wakeFailure = { code, message }
  }
  return projected
}

export function toProjection(
  projectsReply: { items: readonly Record<string, unknown>[] },
  sessionsReply: { items: readonly Record<string, unknown>[] }
): DevWorkspaceProjection {
  type ProjectSessions = DevWorkspaceProjection['projects'][number]['sessions']
  type MutableSession = {
    -readonly [K in keyof ProjectSessions[number]]: ProjectSessions[number][K]
  }
  // Mutable element type: the buckets are filled in place below.
  const sessionsByProject = new Map<string, ProjectSessions[number][]>()
  for (const raw of sessionsReply.items) {
    const rawProjectId = raw.projectId
    const projectId = typeof rawProjectId === 'string' ? rawProjectId : ''
    // Mutate the bucket in place. Re-spreading it per session copied the
    // whole array once per row, so a project with n sessions cost O(n^2) on
    // every projection load.
    let sessions = sessionsByProject.get(projectId)
    if (!sessions) {
      sessions = []
      sessionsByProject.set(projectId, sessions)
    }
    const id = String(raw.id)
    const displayName = raw.displayName
    const terminalId = raw.terminalId
    const worktreeId = raw.worktreeId
    const generation = raw.generation
    const hasActivity = raw.hasActivity
    const executionMode = raw.executionMode
    const access = raw.access
    const sleep = projectedSleep(raw.sleep)
    const session: MutableSession = {
      id,
      title:
        typeof displayName === 'string' && displayName.trim() !== ''
          ? displayName
          : sessionNameFor(id),
      // Required on `RuntimeSession` upstream; the Files and Source Control
      // panes resolve their worktree from this.
      worktreeId: typeof worktreeId === 'string' ? worktreeId : '',
      // Carry the canonical lifecycle through. This used to collapse
      // `preparing | disconnected | completed | failed | cancelled` into
      // `ready`, so a session whose run had FAILED rendered with the green
      // ready dot and was announced to a screen reader as "ready" — the
      // projection type explicitly promises those states are "not coerced
      // into active/ready". `ready` is now only the fallback for a lifecycle
      // this build does not recognise.
      state: raw.archived === true ? 'archived' : canonicalSessionState(raw.lifecycle),
    }
    if (typeof terminalId === 'string' && terminalId.length > 0) session.terminalId = terminalId
    if (typeof generation === 'number' && Number.isSafeInteger(generation) && generation >= 0)
      session.generation = generation
    if (typeof hasActivity === 'boolean') session.hasActivity = hasActivity
    if (isExecutionMode(executionMode)) session.executionMode = executionMode
    if (access === 'locked_read_only') session.access = access
    if (sleep) session.sleep = sleep
    sessions.push(session)
  }
  type ProjectedProject = DevWorkspaceProjection['projects'][number]
  type MutableProject = { -readonly [K in keyof ProjectedProject]: ProjectedProject[K] }
  type BuildingProject = Omit<MutableProject, 'sessions'> & {
    sessions?: ProjectedProject['sessions']
  }
  return {
    projects: projectsReply.items.map((raw) => {
      const id = String(raw.id)
      const rawRepos = raw.repos
      const repos = Array.isArray(rawRepos) ? (rawRepos as readonly unknown[]) : undefined
      const rawRepoIds = raw.repoIds
      const rawDefaultBaseRef = raw.defaultBaseRef
      const rawVersion = raw.version
      const rawExecutionMode = raw.executionMode
      let repoIds: string[]
      if (Array.isArray(rawRepoIds)) {
        const length = rawRepoIds.length
        repoIds = Array.from({ length }) as string[]
        for (let index = 0; index < length; index += 1) {
          if (index in rawRepoIds) repoIds[index] = String(rawRepoIds[index])
        }
      } else {
        repoIds = []
      }
      // Build in field order without temporary spreads; sessions is attached last.
      const project: BuildingProject = {
        id,
        repoIds,
        branch: typeof rawDefaultBaseRef === 'string' ? rawDefaultBaseRef : '',
        source: projectSource(repos, rawRepoIds),
      }
      const localName = localProjectName(repos)
      if (localName) project.localName = localName
      if (typeof rawVersion === 'number') project.version = rawVersion
      if (isExecutionMode(rawExecutionMode)) project.executionMode = rawExecutionMode
      project.sessions = sessionsByProject.get(id) ?? []
      return project as MutableProject
    }),
  }
}

function readSnapshot(reply: DevReply, scope: Scope) {
  if (!reply.ok) {
    return {
      scope,
      granted: [],
      unavailable: [],
      channelGeneration: 0,
      observedAt: new Date().toISOString(),
    }
  }
  return reply.value as Awaited<ReturnType<DevRuntimeService['capabilitySnapshot']>>
}
