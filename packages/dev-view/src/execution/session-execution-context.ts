/*
 * The selected session's execution context, as Dev view routes every tool through it (adea#338).
 *
 * The context is read from the host, never made up from a client path: the session record names
 * the session's machine and mode, and the machine's own worktree list (`dev.worktree.list`, the
 * read the Files and Source Control panes already share) names the resource and its generation.
 * A session whose worktree the host does not list as ready resolves to a non-ready context, so
 * no tool falls back to the project's checkout or to another worktree.
 *
 * `createSessionContextResolver` keeps one resolve per selected session, latest wins: a session
 * switch aborts the read in flight, and a reply for a session or generation that is no longer
 * selected is discarded. `createSessionRoutedRuntime` is the command boundary: a session-scoped
 * command for the selected session goes only to that session's resource on its machine, and is
 * refused with the tool's label otherwise.
 */
import type { DevCommand, DevErrorCode, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import {
  executionModeOfWorktreeKind,
  type ExecutionContextState,
  type ExecutionMode,
  type SessionAccess,
  type SessionExecutionContext,
  type SessionExecutionResource,
} from '@adea-ai/types/execution-mode'
import { deviceFolderHostId, type FolderHostId } from '@adea-ai/types/machine-host'
import { isSandboxGuestOperation } from '@adea-ai/types/sandbox-guest-operations'
import {
  SANDBOX_UNAVAILABLE_LABEL,
  refuseOffRouteCommand,
  sessionToolAvailability,
  sessionToolOfOperation,
  type SessionRoutingAuthority,
  type SessionToolAvailability,
  type SessionToolUnavailableReason,
} from '@adea-ai/types/session-execution-routing'

import type { DevRuntimeService } from '../platform'
import { readLiveWorktrees } from '../worktree-list'

/** The session record fields the context is read from (`DevNavSession`, `LocalRuntimeSession`). */
export type SessionExecutionRecord = Readonly<{
  id: string
  worktreeId?: string
  state: string
  generation?: number
  executionMode?: ExecutionMode
  hostId?: FolderHostId
  /** `locked_read_only`: a locked review (adea#452); its tools say "Locked review". */
  access?: SessionAccess
}>

type WorktreeItem = Readonly<{
  id: string
  kind: 'primary' | 'managed' | 'external'
  lifecycle: string
  archived: boolean
  canonicalRoot: string
  generation: number
}>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function worktreeItem(value: unknown): WorktreeItem | undefined {
  if (!isRecord(value)) return undefined
  const { id, kind, lifecycle, archived, canonicalRoot, generation } = value
  if (typeof id !== 'string' || typeof lifecycle !== 'string') return undefined
  if (kind !== 'primary' && kind !== 'managed' && kind !== 'external') return undefined
  if (typeof canonicalRoot !== 'string' || !Number.isSafeInteger(generation)) return undefined
  return {
    id,
    kind,
    lifecycle,
    archived: archived === true,
    canonicalRoot,
    generation: generation as number,
  }
}

/**
 * The session record states that decide a Local or Worktree session's context on their own. A
 * `preparing` record does not: the host creates every session `preparing` and only a terminal or
 * input transfer moves it on, so a new session's worktree (listed ready) is what says whether it
 * can run. Reading `preparing` as the context kept every new Local and Worktree session at
 * "Session starting" with no terminal (adea#336, on every platform).
 */
const ENDED_SESSION_STATES: Readonly<Record<string, ExecutionContextState>> = {
  archived: 'archived',
  failed: 'failed',
}

/** A Sandbox session's record states, read only while its host's report cannot be. */
const SANDBOX_RECORD_STATES: Readonly<Record<string, ExecutionContextState>> = {
  ...ENDED_SESSION_STATES,
  preparing: 'preparing',
}

const PREPARING_LIFECYCLES = new Set(['discovered', 'authorizing', 'creating', 'bootstrapping'])
const ENDING_LIFECYCLES = new Set([
  'archived',
  'cleanup_planned',
  'quiescing',
  'teardown',
  'deleting',
  'unregistered',
])

/** A worktree's lifecycle as a context state: only `ready` is ready, as the panes always read it. */
function worktreeState(item: WorktreeItem): ExecutionContextState {
  if (item.archived || ENDING_LIFECYCLES.has(item.lifecycle)) return 'archived'
  if (item.lifecycle === 'ready') return 'ready'
  if (PREPARING_LIFECYCLES.has(item.lifecycle)) return 'preparing'
  if (item.lifecycle === 'quarantined') return 'failed'
  return 'unknown'
}

/**
 * The context for one session from what its host reported: the session record and the host's
 * worktree list (undefined when the list could not be read). Never ready without a listed,
 * ready worktree of the session's own. A sandbox session has no host worktree: its context is its
 * host's report (`readSessionExecutionContext`), so from the record alone it is never ready.
 */
export function sessionExecutionContextOf(input: {
  projectId: string
  session: SessionExecutionRecord
  /** The host id of the runtime that reported the session. */
  runtimeHostId: FolderHostId
  runtimeReady: boolean
  worktrees: readonly unknown[] | undefined
}): SessionExecutionContext {
  const { session } = input
  const hostId = session.hostId ?? input.runtimeHostId
  const base = { sessionId: session.id, projectId: input.projectId, hostId }
  const generation = session.generation ?? 0
  if (session.executionMode === 'sandbox') {
    return {
      ...base,
      mode: 'sandbox',
      ...(session.access === 'locked_read_only' ? { access: session.access } : {}),
      resource: {
        kind: 'sandbox',
        sandboxId: session.worktreeId ?? session.id,
        name: '',
        guestPath: '',
      },
      state: input.runtimeReady ? (SANDBOX_RECORD_STATES[session.state] ?? 'unknown') : 'offline',
      generation,
    }
  }
  const unresolved = (state: ExecutionContextState): SessionExecutionContext => ({
    ...base,
    mode: session.executionMode ?? 'worktree',
    resource: { kind: 'worktree', worktreeId: session.worktreeId ?? '', path: '' },
    state,
    generation,
  })
  if (!input.runtimeReady) return unresolved('offline')
  const ended = ENDED_SESSION_STATES[session.state]
  if (ended) return unresolved(ended)
  if (!session.worktreeId || !input.worktrees) return unresolved('unknown')
  let item: WorktreeItem | undefined
  for (const raw of input.worktrees) {
    const candidate = worktreeItem(raw)
    if (candidate?.id === session.worktreeId) {
      item = candidate
      break
    }
  }
  // The list holds live worktrees only: a session's worktree missing from it is gone or archived.
  if (!item) return unresolved('unknown')
  const mode = session.executionMode ?? executionModeOfWorktreeKind(item.kind)
  const resource: SessionExecutionResource =
    item.kind === 'primary'
      ? { kind: 'checkout', worktreeId: item.id, path: item.canonicalRoot }
      : { kind: 'worktree', worktreeId: item.id, path: item.canonicalRoot }
  // A Local session lives in the checkout, a Worktree session in its own worktree; a record that
  // says otherwise is not this session's resource and nothing routes to it.
  const consistent = mode === 'local' ? item.kind === 'primary' : item.kind !== 'primary'
  return {
    ...base,
    mode,
    resource,
    state: consistent ? worktreeState(item) : 'unknown',
    generation: item.generation,
  }
}

/** Reads the session's context from its host now. */
export async function readSessionExecutionContext(
  runtime: DevRuntimeService,
  scope: Scope,
  projectId: string,
  session: SessionExecutionRecord
): Promise<SessionExecutionContext> {
  const runtimeReady = runtime.state().status === 'ready'
  // A Sandbox session's context is its host's report (adea#329): the sandbox and the guest folder
  // the guest named, or the state it is in. Never a path made up here.
  if (
    runtimeReady &&
    session.executionMode === 'sandbox' &&
    ENDED_SESSION_STATES[session.state] !== 'archived'
  ) {
    const hostId = session.hostId ?? deviceFolderHostId(scope.runtimeNodeId)
    try {
      // Loaded here, for a Sandbox session only, so it stays out of the Dev view entry (adea#364).
      const { readSandboxReport, sandboxContextOf } = await import('./sandbox-session')
      const report = await readSandboxReport(runtime, scope, session.id)
      if (report.runtimeSessionId !== session.id) throw new SessionContextChangedError()
      const context = sandboxContextOf(report, { id: session.id, projectId, hostId })
      return session.access === 'locked_read_only'
        ? { ...context, access: session.access }
        : context
    } catch {
      return sessionExecutionContextOf({
        projectId,
        session: { ...session, state: 'unknown' },
        runtimeHostId: deviceFolderHostId(scope.runtimeNodeId),
        runtimeReady,
        worktrees: undefined,
      })
    }
  }
  const worktrees =
    runtimeReady && session.executionMode !== 'sandbox'
      ? await readLiveWorktrees(runtime, scope).catch(() => undefined)
      : undefined
  return sessionExecutionContextOf({
    projectId,
    session,
    runtimeHostId: deviceFolderHostId(scope.runtimeNodeId),
    runtimeReady,
    worktrees,
  })
}

/** One selected session to resolve; undefined when no session is selected. */
export type SessionContextRequest = Readonly<{
  /** Changes whenever the selection, the session's binding or the runtime changes. */
  key: string
  sessionId: string
  /**
   * A fresh read of the same session's context (a sandbox polled for a stop): the context on
   * screen stays until the new one lands, so Files and Source control do not blink.
   */
  refresh?: boolean
  resolve: (signal: AbortSignal) => Promise<SessionExecutionContext>
}>

export type SessionContextResolver = Readonly<{
  /** Starts resolving the request (aborting any other in flight); the same key is a no-op. */
  select(request: SessionContextRequest | undefined): void
  /** The current request's context once resolved; undefined with no session selected. */
  current(): SessionExecutionContext | undefined
  /**
   * The current request's context, waiting for it. Rejects with `stale` when the selection
   * moved on before it resolved, so a caller never acts on another session's context.
   */
  settled(): Promise<SessionExecutionContext | undefined>
  /** The selected session id, resolved or not. */
  selectedSessionId(): string | undefined
  dispose(): void
}>

export class SessionContextChangedError extends Error {
  constructor() {
    super('The selected session changed while its context was read.')
    this.name = 'SessionContextChangedError'
  }
}

/**
 * Latest-wins resolution of the selected session's context. `onChange` hears every published
 * context, so a store can mirror it into a signal.
 */
export function createSessionContextResolver(
  onChange: (context: SessionExecutionContext | undefined) => void = () => {}
): SessionContextResolver {
  let request: SessionContextRequest | undefined
  let controller: AbortController | undefined
  let pending: Promise<SessionExecutionContext | undefined> = Promise.resolve(undefined)
  let resolved: SessionExecutionContext | undefined
  let token = 0
  let disposed = false
  /** The last refresh could not tell the state; a second one in a row is shown. */
  let missed = false

  function publish(context: SessionExecutionContext | undefined) {
    resolved = context
    onChange(context)
  }

  function select(next: SessionContextRequest | undefined): void {
    if (disposed) return
    if (next?.key !== undefined && next.key === request?.key) return
    controller?.abort()
    controller = undefined
    request = next
    const mine = ++token
    // What the previous session resolved to is never shown for the next one.
    if (!(next?.refresh && resolved?.sessionId === next.sessionId)) publish(undefined)
    if (!next) {
      pending = Promise.resolve(undefined)
      return
    }
    const abort = new AbortController()
    controller = abort
    pending = next.resolve(abort.signal).then(
      (context) => {
        if (mine !== token || abort.signal.aborted) throw new SessionContextChangedError()
        // A reply for another session is not this one's context.
        const fitting: SessionExecutionContext =
          context.sessionId === next.sessionId ? context : { ...context, state: 'unknown' }
        // One read again that cannot tell says nothing: what is on screen stays until the next.
        const before = resolved
        missed = !missed && fitting === context && context.state === 'unknown'
        if (missed && next.refresh && before && before.state !== 'unknown') {
          publish({ ...before })
          return before
        }
        publish(fitting)
        return fitting
      },
      () => {
        if (mine !== token || abort.signal.aborted) throw new SessionContextChangedError()
        const failed: SessionExecutionContext = {
          sessionId: next.sessionId,
          projectId: '',
          hostId: 'local',
          mode: 'worktree',
          resource: { kind: 'worktree', worktreeId: '', path: '' },
          state: 'unknown',
          generation: 0,
        }
        publish(failed)
        return failed
      }
    )
    // Nobody may be waiting; an aborted read is not an unhandled failure.
    pending.catch(() => undefined)
  }

  return {
    select,
    current: () => resolved,
    settled: () => pending,
    selectedSessionId: () => request?.sessionId,
    dispose() {
      disposed = true
      controller?.abort()
      token += 1
    },
  }
}

/** The runtime refusal a client-side routing refusal is reported as. */
const REFUSAL_CODES: Readonly<Record<SessionToolUnavailableReason, DevErrorCode>> = {
  unsupported: 'capability_unavailable',
  sandbox_unavailable: 'capability_unavailable',
  offline: 'runtime_node_unavailable',
  starting: 'unavailable',
  stopped: 'invalid_state',
  failed: 'invalid_state',
  archived: 'invalid_state',
  unknown: 'invalid_state',
  stale: 'stale_generation',
  revoked: 'runtime_node_revoked',
  read_only: 'capability_denied',
  locked: 'capability_denied',
  wrong_host: 'identity_mismatch',
  other_resource: 'identity_mismatch',
}

function refusal(
  command: DevCommand,
  result: Extract<SessionToolAvailability, { state: 'unavailable' }>
): DevReply {
  return {
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: false,
    error: {
      code: REFUSAL_CODES[result.reason],
      retryable: result.retryable,
      message: result.label,
      observedAt: new Date().toISOString(),
    },
  }
}

/** The worktree a command acts on: its resource, else the `worktreeId` its body names. */
function commandWorktree(command: DevCommand): string | undefined {
  if (command.resource?.kind === 'worktree') return command.resource.id
  const id = (command.body as Record<string, unknown>).worktreeId
  return typeof id === 'string' ? id : undefined
}

/** A guest bridge that answers a Dev read for a session as that read's own reply. */
type GuestReplier = Readonly<{
  reply(command: DevCommand, sessionId: string, generation: number): Promise<DevReply>
}>

export type SessionRouting = Readonly<{
  resolver: SessionContextResolver
  authority: () => SessionRoutingAuthority
}>

/**
 * The runtime the selected session's tools use. A session-scoped operation that names the
 * selected session or a worktree waits for the session's context and goes only when the context
 * routes that tool to that exact worktree; otherwise it is refused before it leaves the client,
 * labelled, and never redirected. Everything else (workspace-wide reads, other sessions'
 * commands, projections) passes through unchanged.
 */
export function createSessionRoutedRuntime(
  runtime: DevRuntimeService,
  routing: SessionRouting
): DevRuntimeService {
  async function execute(command: DevCommand): Promise<DevReply> {
    const sessionId = routing.resolver.selectedSessionId()
    if (!sessionId || !sessionToolOfOperation(command.operation)) return runtime.execute(command)
    const worktreeId = commandWorktree(command)
    const named = (command.body as Record<string, unknown>).runtimeSessionId
    // Another session's command (a kept pane ending its terminal) is fenced by its own ids.
    if (typeof named === 'string' && named !== sessionId) return runtime.execute(command)
    if (named !== sessionId && worktreeId === undefined) return runtime.execute(command)
    let context: SessionExecutionContext | undefined
    try {
      context = await routing.resolver.settled()
    } catch {
      context = undefined
    }
    // The selection moved while the context was read: this command was for a session that is
    // no longer selected, and its own fence decides; it is never sent under the new one.
    if (routing.resolver.selectedSessionId() !== sessionId || !context)
      return refusal(command, {
        state: 'unavailable',
        tool: sessionToolOfOperation(command.operation)!,
        reason: 'stale',
        label: 'Session changed',
        retryable: true,
      })
    // A Sandbox session (adea#329): its terminals go to the host, which runs them as panes in the
    // guest; Files, search and Source control reads go to the guest bridge; everything else is
    // labelled Unavailable in Sandbox. Nothing is sent to the host's own folders.
    if (context.mode === 'sandbox') return sandboxCommand(command, context, sessionId)
    const refused = refuseOffRouteCommand(
      context,
      {
        operation: command.operation,
        ...(worktreeId !== undefined ? { resource: { kind: 'worktree', id: worktreeId } } : {}),
      },
      routing.authority()
    )
    if (refused?.state === 'unavailable') return refusal(command, refused)
    return runtime.execute(command)
  }
  async function sandboxCommand(
    command: DevCommand,
    context: SessionExecutionContext,
    sessionId: string
  ): Promise<DevReply> {
    const tool = sessionToolOfOperation(command.operation)!
    const authority = routing.authority()
    const result = sessionToolAvailability(context, tool, authority)
    if (result.state === 'unavailable') return refusal(command, result)
    const guest = authority.guest as Partial<GuestReplier> | undefined
    // The paired preview has its own read-only editor surface.
    if (
      command.operation !== 'dev.files.read' &&
      isSandboxGuestOperation(command.operation) &&
      guest?.reply
    )
      return guest.reply(command, sessionId, context.generation)
    if (tool === 'terminal' || tool === 'dev_server') return runtime.execute(command)
    // A CLI agent in its terminal runs in the sandbox (the host starts it in a guest shell). A
    // structured (chat) run would be a host process: it stays unavailable.
    if (
      tool === 'harness_tui' &&
      (command.operation === 'dev.session.resumeHarness' ||
        (command.body as { attachTerminal?: unknown } | undefined)?.attachTerminal === true)
    )
      return runtime.execute(command)
    return refusal(command, {
      state: 'unavailable',
      tool,
      reason: 'sandbox_unavailable',
      label: SANDBOX_UNAVAILABLE_LABEL,
      retryable: false,
    })
  }

  return new Proxy(runtime, {
    get(target, property, receiver) {
      if (property === 'execute') return execute
      const value = Reflect.get(target, property, receiver) as unknown
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value
    },
  })
}
