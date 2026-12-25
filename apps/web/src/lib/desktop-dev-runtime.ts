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
  decodeWorkspaceRunSummary,
  devOperationDecoders,
  type DevCommand,
  type DevErrorCode,
  type DevReply,
  type DevRuntimePage,
  type RuntimeSession,
  type Scope,
  type WorkspaceRunSummary,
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
  if (
    !Array.isArray(value) ||
    value.length > STATUS_INVALIDATED_DIRECTORIES_MAX ||
    !value.every(
      (directory) =>
        typeof directory === 'string' && directory.length <= STATUS_INVALIDATED_DIRECTORY_LENGTH_MAX
    )
  )
    return 'all'
  return [...(value as string[])]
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
  if (typeof candidate.worktreeId !== 'string' || candidate.worktreeId.length === 0)
    return undefined
  if (typeof candidate.generation !== 'number' || !Number.isSafeInteger(candidate.generation))
    return undefined
  if (typeof candidate.revision !== 'number' || !Number.isSafeInteger(candidate.revision))
    return undefined
  if (typeof candidate.reason !== 'string' || !STATUS_INVALIDATED_REASONS.has(candidate.reason))
    return undefined
  return {
    worktreeId: candidate.worktreeId,
    generation: candidate.generation,
    revision: candidate.revision,
    reason: candidate.reason as DevGitStatusInvalidated['reason'],
    ...(candidate.directories === undefined
      ? {}
      : { directories: decodeChangedDirectories(candidate.directories) }),
  }
}

/** How long one capability snapshot read is shared between callers. */
const CAPABILITY_SNAPSHOT_TTL_MS = 2_000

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
      return (snapshot?.granted ?? []).includes(GIT_STATUS_CAPABILITY)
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

/**
 * Reads the counts-only cross-workspace run summary (`dev.summary.workspaces`,
 * ADR 0011) through the authenticated command path: per-workspace `running`
 * and `needsInput` counts for every workspace on this device that shares the
 * active scope's account and runtime node. A workspace absent from `items`
 * has no counted run.
 *
 * Fails closed: any refusal (no channel, missing capability, a host without
 * the provider) or a reply that does not strictly decode yields `undefined`,
 * never a guessed zero. This is a one-shot pull; the consuming UI owns its
 * polling cadence (and should pause it while the window is hidden).
 */
export async function workspaceSummaries(
  service: Pick<DevRuntimeService, 'execute'>,
  scope: Scope
): Promise<WorkspaceRunSummary | undefined> {
  try {
    const command = buildDevCommand({ operation: 'dev.summary.workspaces', scope, body: {} })
    const reply = await service.execute(command)
    if (!reply.ok) return undefined
    return decodeWorkspaceRunSummary(reply.value)
  } catch {
    return undefined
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
  if (
    !value ||
    typeof value !== 'object' ||
    !Array.isArray(value.items) ||
    value.items.length > input.limit ||
    typeof value.observedAt !== 'string' ||
    (value.nextCursor !== undefined &&
      (typeof value.nextCursor !== 'string' ||
        value.nextCursor.length === 0 ||
        value.nextCursor.length > 512))
  ) {
    throw new Error('desktop session inventory returned a malformed or oversized page')
  }
  if (value.items.some((session) => !sameScope(session.scope, scope))) {
    throw new Error('desktop session inventory returned a record outside the bound scope')
  }
  if (value.items.length === 0 && value.nextCursor !== undefined) {
    throw new Error('desktop session inventory returned an empty page with a continuation')
  }
  if (
    value.nextCursor !== undefined &&
    value.items[value.items.length - 1]?.id !== value.nextCursor
  ) {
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

  let lastIdentityKey: string | undefined
  let identityGeneration = 0

  function scopeIdentity(): string | undefined {
    if (!authorizationContextMatches()) return undefined
    const scope = currentScope()
    if (!scope) return undefined
    const identityKey = JSON.stringify([
      scope.accountId,
      scope.workspaceId,
      scope.runtimeNodeId,
      boundAuthorizationContext,
    ])
    if (identityKey !== lastIdentityKey) {
      lastIdentityKey = identityKey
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
function projectSource(raw: Record<string, unknown>): DevProjectSource {
  const repos = Array.isArray(raw.repos) ? (raw.repos as unknown[]) : []
  if (
    repos.some(
      (repo) =>
        typeof repo === 'object' &&
        repo !== null &&
        (repo as { layout?: unknown }).layout === 'bare_managed'
    )
  )
    return 'remote_only'
  const repoIds = Array.isArray(raw.repoIds) ? raw.repoIds : []
  return repos.length > 0 || repoIds.length > 0 ? 'local_repo' : 'none'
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
  if (
    record.type === 'Buffer' &&
    Array.isArray(record.data) &&
    Object.keys(record).length === 2 &&
    (record.data as unknown[]).every(
      (byte) => Number.isInteger(byte) && (byte as number) >= 0 && (byte as number) <= 255
    )
  )
    return Uint8Array.from(record.data as number[]) as unknown as T
  for (const key of Object.keys(record)) record[key] = reviveBufferJson(record[key])
  return value
}

/** The directory name of the project's first bound repository, when the runtime reports one. */
function localProjectName(raw: Record<string, unknown>): string | undefined {
  const repos = Array.isArray(raw.repos) ? raw.repos : []
  const root = (repos[0] as { canonicalRoot?: unknown } | undefined)?.canonicalRoot
  if (typeof root !== 'string') return undefined
  const name = root.split(/[\\/]/).filter(Boolean).at(-1)
  return name && name.length <= 120 ? name : undefined
}

type ProjectedSleep = NonNullable<
  DevWorkspaceProjection['projects'][number]['sessions'][number]['sleep']
>

/** A session's sleep record as the sidebar reads it (adea#394); anything malformed is awake. */
function projectedSleep(raw: unknown): ProjectedSleep | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const sleep = raw as Record<string, unknown>
  if (sleep.reason !== 'idle' && sleep.reason !== 'manual') return undefined
  if (typeof sleep.sleptAt !== 'string') return undefined
  const failure = sleep.wakeFailure as Record<string, unknown> | undefined
  return {
    reason: sleep.reason,
    sleptAt: sleep.sleptAt,
    ...(failure && typeof failure.code === 'string' && typeof failure.message === 'string'
      ? { wakeFailure: { code: failure.code, message: failure.message } }
      : {}),
  }
}

export function toProjection(
  projectsReply: { items: readonly Record<string, unknown>[] },
  sessionsReply: { items: readonly Record<string, unknown>[] }
): DevWorkspaceProjection {
  type ProjectSessions = DevWorkspaceProjection['projects'][number]['sessions']
  // Mutable element type: the buckets are filled in place below.
  const sessionsByProject = new Map<string, ProjectSessions[number][]>()
  for (const raw of sessionsReply.items) {
    const projectId = typeof raw.projectId === 'string' ? raw.projectId : ''
    // Mutate the bucket in place. Re-spreading it per session copied the
    // whole array once per row, so a project with n sessions cost O(n^2) on
    // every projection load.
    let sessions = sessionsByProject.get(projectId)
    if (!sessions) {
      sessions = []
      sessionsByProject.set(projectId, sessions)
    }
    sessions.push({
      id: String(raw.id),
      title:
        typeof raw.displayName === 'string' && raw.displayName.trim() !== ''
          ? raw.displayName
          : sessionNameFor(String(raw.id)),
      // Required on `RuntimeSession` upstream; the Files and Source Control
      // panes resolve their worktree from this.
      worktreeId: typeof raw.worktreeId === 'string' ? raw.worktreeId : '',
      // Carry the canonical lifecycle through. This used to collapse
      // `preparing | disconnected | completed | failed | cancelled` into
      // `ready`, so a session whose run had FAILED rendered with the green
      // ready dot and was announced to a screen reader as "ready" — the
      // projection type explicitly promises those states are "not coerced
      // into active/ready". `ready` is now only the fallback for a lifecycle
      // this build does not recognise.
      state: raw.archived === true ? 'archived' : canonicalSessionState(raw.lifecycle),
      ...(typeof raw.terminalId === 'string' && raw.terminalId.length > 0
        ? { terminalId: raw.terminalId }
        : {}),
      ...(typeof raw.generation === 'number' &&
      Number.isSafeInteger(raw.generation) &&
      raw.generation >= 0
        ? { generation: raw.generation }
        : {}),
      ...(typeof raw.hasActivity === 'boolean' ? { hasActivity: raw.hasActivity } : {}),
      ...(isExecutionMode(raw.executionMode) ? { executionMode: raw.executionMode } : {}),
      ...(raw.access === 'locked_read_only' ? { access: raw.access } : {}),
      ...(projectedSleep(raw.sleep) ? { sleep: projectedSleep(raw.sleep)! } : {}),
    })
    sessionsByProject.set(projectId, sessions)
  }
  return {
    projects: projectsReply.items.map((raw) => {
      const id = String(raw.id)
      return {
        id,
        repoIds: Array.isArray(raw.repoIds) ? raw.repoIds.map(String) : [],
        branch: typeof raw.defaultBaseRef === 'string' ? raw.defaultBaseRef : '',
        source: projectSource(raw),
        ...(localProjectName(raw) ? { localName: localProjectName(raw) } : {}),
        ...(typeof raw.version === 'number' ? { version: raw.version } : {}),
        ...(isExecutionMode(raw.executionMode) ? { executionMode: raw.executionMode } : {}),
        sessions: sessionsByProject.get(id) ?? [],
      }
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
