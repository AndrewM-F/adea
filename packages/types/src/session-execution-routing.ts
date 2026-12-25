/*
 * Every Dev tool routes through the selected session's execution context (adea#338).
 *
 * A session's context (`SessionExecutionContext`, adea#325) names one host and one resource: the
 * project's checkout, a worktree or a sandbox. This module decides, for one tool and one context,
 * where the tool's operations go and on which resource, or why they cannot go anywhere. It never
 * picks a fallback: a tool the context cannot serve is labelled unavailable, a context that is not
 * ready refuses, and nothing resolves to the base checkout, the controlling device or another host.
 *
 * Pure and small, like `execution-mode`: the desktop host and every client share one rule.
 */
import {
  ExecutionError,
  assertExecutionUnchanged,
  sessionAccessOf,
  type ExecutionErrorCode,
  type ExecutionMode,
  type SessionExecutionContext,
  type SessionExecutionResource,
} from './execution-mode'
import { LOCKED_REVIEW_LABEL, lockedReviewActionOf } from './locked-review'
import { parseFolderHostId, type FolderHostId } from './machine-host'
import { PEER_DEV_OPERATIONS, peerAccessAllows, type PeerAccess } from './peer-dev'

// ─── Tools ───────────────────────────────────────────────────────────────────

/** The session-scoped tools of the Dev view. */
export const SESSION_TOOLS = [
  'terminal',
  'harness_tui',
  'harness_chat',
  'files_read',
  'files_write',
  'search',
  'source_control',
  'git_write',
  'watcher',
  'dev_server',
  'port_forward',
  'preview',
] as const
export type SessionTool = (typeof SESSION_TOOLS)[number]

export function isSessionTool(value: unknown): value is SessionTool {
  return (SESSION_TOOLS as readonly unknown[]).includes(value)
}

/** `read` lists and reads; `operate` starts processes or changes files, git or ports. */
export const SESSION_TOOL_ACCESS: Readonly<Record<SessionTool, 'read' | 'operate'>> = {
  terminal: 'operate',
  harness_tui: 'operate',
  harness_chat: 'operate',
  files_read: 'read',
  files_write: 'operate',
  search: 'read',
  source_control: 'read',
  git_write: 'operate',
  watcher: 'read',
  dev_server: 'operate',
  port_forward: 'operate',
  preview: 'read',
}

/**
 * How a tool reaches its host:
 * - `runtime`: the Dev Runtime of the session's own machine (this computer, or the device whose
 *   runtime the client is bound to), with the session's worktree as the command resource;
 * - `machine`: an SSH machine's `dev.machine.*` operations in an approved folder;
 * - `peer`: a directly paired machine's allowlisted operations (`PEER_DEV_OPERATIONS`);
 * - `guest`: the sandbox's own guest bridge. Never the host's filesystem or processes.
 */
export type SessionRouteVia = 'runtime' | 'machine' | 'peer' | 'guest'

/** The runtime operations each tool needs on its session's own machine. */
const RUNTIME_OPERATIONS: Readonly<Record<SessionTool, readonly string[]>> = {
  terminal: [
    'dev.terminal.create',
    'dev.terminal.attach',
    'dev.terminal.input',
    'dev.terminal.resize',
    'dev.terminal.signal',
    'dev.terminal.detach',
    'dev.terminal.terminate',
  ],
  harness_tui: [
    'dev.session.launchDefault',
    'dev.session.launchHarness',
    'dev.session.resumeHarness',
  ],
  harness_chat: ['dev.session.launchHarness', 'dev.session.events', 'dev.session.history'],
  files_read: ['dev.files.list', 'dev.files.read', 'dev.files.readStream', 'dev.files.stat'],
  files_write: [
    'dev.files.write',
    'dev.files.writeStream',
    'dev.files.create',
    'dev.files.delete',
    'dev.files.rename',
    'dev.files.copy',
  ],
  search: ['dev.files.search', 'dev.files.find'],
  source_control: ['dev.git.status', 'dev.git.diff', 'dev.git.history'],
  git_write: [
    'dev.git.stage',
    'dev.git.unstage',
    'dev.git.commit',
    'dev.git.discardPlan',
    'dev.git.discardCommit',
    'dev.git.restorePlan',
    'dev.git.restoreCommit',
    'dev.git.hunkStagingPlan',
    'dev.git.hunkStagingCommit',
    'dev.git.fetch',
    'dev.git.pushPlan',
    'dev.git.pushCommit',
  ],
  // `git.statusInvalidated` pushes for the worktree; pull is `dev.git.status`.
  watcher: ['dev.git.status'],
  // A dev server is a process in one of the session's terminals.
  dev_server: ['dev.terminal.create'],
  port_forward: ['dev.browser.laneCreate', 'dev.browser.navigate', 'dev.browser.laneClose'],
  preview: ['dev.browser.lanes', 'dev.browser.viewport', 'dev.browser.screenshot'],
}

/** What an SSH machine's `dev.machine.*` surface offers in an approved folder. */
const MACHINE_OPERATIONS: Readonly<Partial<Record<SessionTool, readonly string[]>>> = {
  terminal: ['dev.machine.terminalCreate'],
  harness_tui: ['dev.machine.harnessLaunch'],
  files_read: ['dev.machine.fileList', 'dev.machine.fileRead'],
  files_write: ['dev.machine.fileWrite'],
  source_control: ['dev.machine.gitStatus', 'dev.machine.gitDiff'],
  dev_server: ['dev.machine.terminalCreate'],
}

/** What a paired machine may be asked for; a tool is offered only when every operation is. */
const PEER_OPERATIONS: Readonly<Partial<Record<SessionTool, readonly string[]>>> = {
  terminal: [
    'dev.terminal.create',
    'dev.terminal.resize',
    'dev.terminal.signal',
    'peer.terminal.read',
    'peer.terminal.write',
  ],
  harness_tui: [
    'dev.session.launchDefault',
    'dev.session.launchHarness',
    'dev.session.resumeHarness',
  ],
  dev_server: ['dev.terminal.create', 'peer.terminal.write'],
}

/** The guest bridge's operations, by tool. Port forwarding is explicit and scoped to one port. */
const GUEST_OPERATIONS: Readonly<Record<SessionTool, readonly string[]>> = {
  terminal: ['guest.process.spawn', 'guest.process.io'],
  harness_tui: ['guest.process.spawn', 'guest.process.io'],
  harness_chat: ['guest.process.spawn', 'guest.process.io'],
  files_read: ['guest.fs.read'],
  files_write: ['guest.fs.write'],
  search: ['guest.fs.search'],
  source_control: ['guest.git.read'],
  git_write: ['guest.git.write'],
  watcher: ['guest.fs.watch'],
  dev_server: ['guest.process.spawn'],
  port_forward: ['guest.port.forward'],
  preview: ['guest.port.forward'],
}

/**
 * The tools a locked review (adea#452) offers: reading files, search, Source control and its
 * watcher, and the review agent itself, which runs inside the locked guest. Everything that
 * edits, runs a person's command, changes git or opens a port is withheld.
 */
export const LOCKED_REVIEW_TOOLS: ReadonlySet<SessionTool> = new Set<SessionTool>([
  'files_read',
  'search',
  'source_control',
  'watcher',
  'harness_tui',
  'harness_chat',
])

/** Which tool a runtime operation belongs to; undefined for one that is not session-scoped. */
export function sessionToolOfOperation(operation: string): SessionTool | undefined {
  for (const tool of SESSION_TOOLS) if (RUNTIME_OPERATIONS[tool].includes(operation)) return tool
  return undefined
}

// ─── Sandbox guest bridge seam (#329) ────────────────────────────────────────

/** A port the guest listens on, forwarded for one session only and closed with it. */
export type GuestPortForward = Readonly<{
  sessionId: string
  sandboxId: string
  guestPort: number
  /** The loopback port on the controlling host; never a wildcard bind. */
  hostPort: number
  /** A per-forward secret the preview must present; never a host credential. */
  token: string
}>

/**
 * The only way a tool reaches a sandbox's files, processes, git or ports. The #329 provider
 * implements it over the guest's own channel; until then `unavailableGuestBridge` refuses every
 * call. A bridge never mounts the host's filesystem, never reads the base checkout and never
 * hands a host credential to the guest.
 */
export interface SandboxGuestBridge {
  /** False until a provider is registered and the guest answers. */
  readonly available: boolean
  /** Whether this bridge can serve the tool in this sandbox now. */
  supports(tool: SessionTool, resource: SandboxResource): boolean
  /** Runs one guest operation in the sandbox's working directory. */
  invoke<T>(
    operation: string,
    resource: SandboxResource,
    body: Readonly<Record<string, unknown>>,
    signal?: AbortSignal
  ): Promise<T>
  /** Opens one authenticated loopback forward; closed again by `closePort` or session stop. */
  forwardPort(
    resource: SandboxResource,
    sessionId: string,
    guestPort: number,
    signal?: AbortSignal
  ): Promise<GuestPortForward>
  closePort(forward: GuestPortForward): Promise<void>
  /** Closes every forward of a session; stop, archive and revocation call it. */
  closeSession(sessionId: string): Promise<void>
}

export type SandboxResource = Extract<SessionExecutionResource, { kind: 'sandbox' }>

/** The label every sandbox tool shows until the sandbox provider exists. */
export const SANDBOX_UNAVAILABLE_LABEL = 'Unavailable in Sandbox'

function sandboxUnavailable(): never {
  throw new SessionToolUnavailableError('sandbox_unavailable', 'unsupported_mode', false)
}

/** Fails closed: no sandbox operation runs anywhere until #329 registers a real bridge. */
export const unavailableGuestBridge: SandboxGuestBridge = Object.freeze({
  available: false,
  supports: () => false,
  invoke: async () => sandboxUnavailable(),
  forwardPort: async () => sandboxUnavailable(),
  closePort: async () => undefined,
  closeSession: async () => undefined,
})

// ─── Availability ────────────────────────────────────────────────────────────

/** Why a tool cannot run for a session; each has one short label. */
export type SessionToolUnavailableReason =
  /** The session's machine or mode does not offer the tool. */
  | 'unsupported'
  /** A sandbox tool before the sandbox provider exists. */
  | 'sandbox_unavailable'
  | 'offline'
  | 'starting'
  /** The session's processes ended; it can be restarted with its resource as it was. */
  | 'stopped'
  | 'failed'
  | 'archived'
  | 'unknown'
  /** The context moved on while the request was out. */
  | 'stale'
  /** The grant that let this device reach the machine was revoked. */
  | 'revoked'
  /** The grant lets this device look but not change anything. */
  | 'read_only'
  /** The session was launched as a locked review: nothing in it may change the project. */
  | 'locked'
  /** The client is bound to a different machine than the session's. */
  | 'wrong_host'
  /** The command names a resource that is not the session's own (the base checkout, say). */
  | 'other_resource'

export const SESSION_TOOL_UNAVAILABLE_LABELS: Readonly<
  Record<SessionToolUnavailableReason, string>
> = {
  unsupported: 'Not available on this computer',
  sandbox_unavailable: SANDBOX_UNAVAILABLE_LABEL,
  offline: 'Machine offline',
  starting: 'Session starting',
  stopped: 'Session stopped',
  failed: 'Session failed',
  archived: 'Session archived',
  unknown: 'Session unavailable',
  stale: 'Session changed',
  revoked: 'Access revoked',
  read_only: 'View only',
  locked: LOCKED_REVIEW_LABEL,
  wrong_host: 'Session is on another machine',
  other_resource: 'Outside this session',
}

export class SessionToolUnavailableError extends ExecutionError {
  readonly label: string
  constructor(
    readonly reason: SessionToolUnavailableReason,
    code: ExecutionErrorCode,
    retryable: boolean,
    readonly tool?: SessionTool
  ) {
    super(code, SESSION_TOOL_UNAVAILABLE_LABELS[reason], retryable)
    this.name = 'SessionToolUnavailableError'
    this.label = SESSION_TOOL_UNAVAILABLE_LABELS[reason]
  }
}

/** What the routing knows about the machine and the grant, beyond the context itself. */
export type SessionRoutingAuthority = Readonly<{
  /** The host id of the runtime the client is bound to (`deviceFolderHostId(runtimeNodeId)`). */
  runtimeHostId?: FolderHostId
  /** False once the machine's grant was revoked; every operation stops at once. */
  granted?: boolean
  /** A paired machine's grant: `view` lets this device read, never operate. */
  peerAccess?: PeerAccess
  /** The sandbox bridge; absent is `unavailableGuestBridge`. */
  guest?: SandboxGuestBridge
}>

/** Where one tool's operations go for one session. */
export type SessionToolRoute = Readonly<{
  tool: SessionTool
  sessionId: string
  hostId: FolderHostId
  mode: ExecutionMode
  generation: number
  via: SessionRouteVia
  /** The operations the tool may send, all to `hostId`. */
  operations: readonly string[]
  /** The command resource every operation carries, so the host fences it. */
  resource: Readonly<{ kind: 'worktree' | 'sandbox'; id: string; generation: number }>
  /** The working directory: on the host for checkouts and worktrees, in the guest for sandboxes. */
  cwd: Readonly<{ on: 'host' | 'guest'; path: string }>
}>

export type SessionToolAvailability =
  | Readonly<{ state: 'available'; route: SessionToolRoute }>
  | Readonly<{
      state: 'unavailable'
      tool: SessionTool
      reason: SessionToolUnavailableReason
      label: string
      retryable: boolean
    }>

function unavailable(
  tool: SessionTool,
  reason: SessionToolUnavailableReason,
  retryable = false
): SessionToolAvailability {
  return {
    state: 'unavailable',
    tool,
    reason,
    label: SESSION_TOOL_UNAVAILABLE_LABELS[reason],
    retryable,
  }
}

const STATE_REASON = {
  offline: 'offline',
  preparing: 'starting',
  booting: 'starting',
  stopped: 'stopped',
  failed: 'failed',
  archived: 'archived',
  unknown: 'unknown',
} as const

/** The identity of a session's resource: the same path on two machines is two resources. */
export function executionResourceKey(
  context: Pick<SessionExecutionContext, 'hostId' | 'resource'>
): string {
  const { resource } = context
  const id = resource.kind === 'sandbox' ? resource.sandboxId : resource.worktreeId
  return `${context.hostId}\u0000${resource.kind}\u0000${id}`
}

function viaFor(
  hostId: FolderHostId,
  resource: SessionExecutionResource
): SessionRouteVia | undefined {
  if (resource.kind === 'sandbox') return 'guest'
  const host = parseFolderHostId(hostId)
  if (!host) return undefined
  if (host.kind === 'ssh') return 'machine'
  if (host.kind === 'direct') return 'peer'
  return 'runtime'
}

/**
 * Whether a tool can run for a session now and, when it can, its exact route. Checked in this
 * order: the context is ready and current, the grant stands, the client is bound to the session's
 * own machine, the machine and mode offer the tool, and the grant allows the tool's access.
 */
export function sessionToolAvailability(
  context: SessionExecutionContext | undefined,
  tool: SessionTool,
  authority: SessionRoutingAuthority = {},
  expectedGeneration?: number
): SessionToolAvailability {
  if (!context) return unavailable(tool, 'unknown')
  if (expectedGeneration !== undefined && context.generation !== expectedGeneration)
    return unavailable(tool, 'stale', true)
  if (context.state !== 'ready') {
    const reason = STATE_REASON[context.state]
    return unavailable(tool, reason, reason === 'offline' || reason === 'starting')
  }
  if (authority.granted === false) return unavailable(tool, 'revoked')
  // Bound at launch with the context, never by the client: a locked session withholds every
  // tool that could change something, whatever the grant or the route.
  if (sessionAccessOf(context) === 'locked_read_only' && !LOCKED_REVIEW_TOOLS.has(tool))
    return unavailable(tool, 'locked')
  const via = viaFor(context.hostId, context.resource)
  if (!via) return unavailable(tool, 'unknown')
  if (via === 'guest') {
    const guest = authority.guest ?? unavailableGuestBridge
    const resource = context.resource as SandboxResource
    if (!guest.available || !guest.supports(tool, resource))
      return unavailable(tool, 'sandbox_unavailable')
    return available(context, tool, via, GUEST_OPERATIONS[tool], resource.sandboxId, {
      on: 'guest',
      path: resource.guestPath,
    })
  }
  const resource = context.resource as Exclude<SessionExecutionResource, SandboxResource>
  if (via === 'runtime') {
    // A runtime only ever serves its own machine's sessions: the same worktree id or path on
    // another machine is another resource, and is never served from this one.
    if (!sameRuntimeHost(context.hostId, authority.runtimeHostId))
      return unavailable(tool, 'wrong_host')
    return available(context, tool, via, RUNTIME_OPERATIONS[tool], resource.worktreeId, {
      on: 'host',
      path: resource.path,
    })
  }
  if (via === 'machine') {
    // SSH machines run in the project's own folder; their worktrees are not offered yet (#325).
    const operations = MACHINE_OPERATIONS[tool]
    if (!operations || resource.kind !== 'checkout') return unavailable(tool, 'unsupported')
    return available(context, tool, via, operations, resource.worktreeId, {
      on: 'host',
      path: resource.path,
    })
  }
  const operations = PEER_OPERATIONS[tool]
  if (
    !operations ||
    !operations.every((operation) => Object.hasOwn(PEER_DEV_OPERATIONS, operation))
  )
    return unavailable(tool, 'unsupported')
  const tier = operations.some(
    (operation) => PEER_DEV_OPERATIONS[operation as keyof typeof PEER_DEV_OPERATIONS] === 'operate'
  )
    ? 'operate'
    : 'read'
  if (!peerAccessAllows(authority.peerAccess ?? 'view', tier)) return unavailable(tool, 'read_only')
  return available(context, tool, via, operations, resource.worktreeId, {
    on: 'host',
    path: resource.path,
  })
}

/**
 * `local` is whichever machine the client runs on; a `device:` id names one runtime node. A
 * session recorded as `local` is served only by a client on that same machine (no
 * `runtimeHostId`, or `local`); a `device:` session only by that device's runtime.
 */
function sameRuntimeHost(
  sessionHost: FolderHostId,
  runtimeHost: FolderHostId | undefined
): boolean {
  if (runtimeHost === undefined) return sessionHost === 'local'
  if (sessionHost === runtimeHost) return true
  return false
}

function available(
  context: SessionExecutionContext,
  tool: SessionTool,
  via: SessionRouteVia,
  operations: readonly string[],
  resourceId: string,
  cwd: SessionToolRoute['cwd']
): SessionToolAvailability {
  return {
    state: 'available',
    route: {
      tool,
      sessionId: context.sessionId,
      hostId: context.hostId,
      mode: context.mode,
      generation: context.generation,
      via,
      operations,
      resource: {
        kind: context.resource.kind === 'sandbox' ? 'sandbox' : 'worktree',
        id: resourceId,
        generation: context.generation,
      },
      cwd,
    },
  }
}

/** The route, or a typed refusal carrying the tool's label. */
export function routeSessionTool(
  context: SessionExecutionContext | undefined,
  tool: SessionTool,
  authority: SessionRoutingAuthority = {},
  expectedGeneration?: number
): SessionToolRoute {
  const result = sessionToolAvailability(context, tool, authority, expectedGeneration)
  if (result.state === 'available') return result.route
  throw new SessionToolUnavailableError(
    result.reason,
    errorCodeOf(result.reason),
    result.retryable,
    tool
  )
}

function errorCodeOf(reason: SessionToolUnavailableReason): ExecutionErrorCode {
  switch (reason) {
    case 'unsupported':
    case 'sandbox_unavailable':
      return 'unsupported_mode'
    case 'offline':
      return 'host_offline'
    case 'stale':
      return 'stale_context'
    case 'read_only':
    case 'locked':
      return 'host_read_only'
    default:
      return 'context_unavailable'
  }
}

/** Every tool's availability for one session, for labelling a whole surface at once. */
export function sessionToolMatrix(
  context: SessionExecutionContext | undefined,
  authority: SessionRoutingAuthority = {}
): Readonly<Record<SessionTool, SessionToolAvailability>> {
  return Object.fromEntries(
    SESSION_TOOLS.map((tool) => [tool, sessionToolAvailability(context, tool, authority)])
  ) as Record<SessionTool, SessionToolAvailability>
}

/**
 * Checks one runtime command against the selected session's route before it leaves the client:
 * a session-scoped operation must be one its tool offers, and a worktree resource it carries must
 * be the session's own, at the session's machine. Undefined when the command may go.
 */
export function refuseOffRouteCommand(
  context: SessionExecutionContext | undefined,
  command: Readonly<{ operation: string; resource?: Readonly<{ kind: string; id: string }> }>,
  authority: SessionRoutingAuthority = {}
): SessionToolAvailability | undefined {
  const tool = sessionToolOfOperation(command.operation)
  const targetsWorktree = command.resource?.kind === 'worktree'
  if (!tool && !targetsWorktree) return undefined
  const result = sessionToolAvailability(context, tool ?? 'files_read', authority)
  if (result.state === 'unavailable') return result
  // An allowed tool's single operation can still be a write (a harness tool's file save).
  if (sessionAccessOf(context) === 'locked_read_only' && lockedReviewActionOf(command.operation))
    return unavailable(result.route.tool, 'locked')
  if (targetsWorktree && result.route.resource.id !== command.resource!.id)
    return unavailable(result.route.tool, 'other_resource')
  return undefined
}

// ─── Reconnect ───────────────────────────────────────────────────────────────

/**
 * The context a reconnect may continue with: the exact session, host, mode, access and resource. A host
 * that answers with anything else (another worktree, another sandbox, a moved path) has not
 * restored this session, so the reply reads as `unknown` and nothing routes to it.
 */
export function reconcileReconnectedContext(
  before: SessionExecutionContext,
  after: SessionExecutionContext | undefined
): SessionExecutionContext {
  if (!after || after.sessionId !== before.sessionId) return { ...before, state: 'unknown' }
  assertExecutionUnchanged(
    { hostId: before.hostId, mode: before.mode, access: before.access },
    { hostId: after.hostId, mode: after.mode, access: after.access }
  )
  if (!sameResource(before.resource, after.resource)) return { ...before, state: 'unknown' }
  if (after.generation < before.generation) return { ...before, state: 'unknown' }
  return after
}

function sameResource(left: SessionExecutionResource, right: SessionExecutionResource): boolean {
  if (left.kind !== right.kind) return false
  if (left.kind === 'sandbox' && right.kind === 'sandbox')
    return left.sandboxId === right.sandboxId && left.guestPath === right.guestPath
  if (left.kind !== 'sandbox' && right.kind !== 'sandbox')
    return left.worktreeId === right.worktreeId && left.path === right.path
  return false
}

/** A pane bound to a session's resource; the id survives a reconnect. */
export type SessionPaneBinding = Readonly<{
  paneId: string
  sessionId: string
  resourceKey: string
  tool: SessionTool
  /** The host's id for what the pane shows (a terminal id), when it has one. */
  hostResourceId?: string
}>

/**
 * The panes a reconnect brings back: those of this session on this exact resource, with their
 * own ids. Panes bound to another resource (an earlier worktree, another machine's path) stay
 * closed rather than reattaching to something else.
 */
export function restorePaneBindings(
  bindings: readonly SessionPaneBinding[],
  context: SessionExecutionContext
): readonly SessionPaneBinding[] {
  if (context.state !== 'ready') return []
  const key = executionResourceKey(context)
  return bindings.filter(
    (binding) => binding.sessionId === context.sessionId && binding.resourceKey === key
  )
}

// ─── Lifecycle ───────────────────────────────────────────────────────────────

/** Five different things, never one another. */
export const SESSION_LIFECYCLE_ACTIONS = [
  'close_pane',
  'detach_client',
  'stop_session',
  'archive_session',
  'delete_environment',
] as const
export type SessionLifecycleAction = (typeof SESSION_LIFECYCLE_ACTIONS)[number]

export type SessionLifecycleEffect = Readonly<{
  label: string
  /** The pane's own process (a terminal) ends, when the pane was its last view. */
  endsPaneProcess: boolean
  /** Every process of the session ends (terminals, harnesses, dev servers, forwards). */
  endsSessionProcesses: boolean
  /** The client stops showing the session; the host keeps it running. */
  detachesClient: boolean
  /** The session leaves the list but can come back with its resource intact. */
  archives: boolean
  /** The worktree or sandbox is removed. Refused while it holds unsaved work. */
  removesResource: boolean
}>

export const SESSION_LIFECYCLE_EFFECTS: Readonly<
  Record<SessionLifecycleAction, SessionLifecycleEffect>
> = {
  close_pane: {
    label: 'Close pane',
    endsPaneProcess: true,
    endsSessionProcesses: false,
    detachesClient: false,
    archives: false,
    removesResource: false,
  },
  detach_client: {
    label: 'Disconnect',
    endsPaneProcess: false,
    endsSessionProcesses: false,
    detachesClient: true,
    archives: false,
    removesResource: false,
  },
  stop_session: {
    label: 'Stop session',
    endsPaneProcess: true,
    endsSessionProcesses: true,
    detachesClient: false,
    archives: false,
    removesResource: false,
  },
  archive_session: {
    label: 'Archive',
    endsPaneProcess: true,
    endsSessionProcesses: true,
    detachesClient: false,
    archives: true,
    removesResource: false,
  },
  delete_environment: {
    label: 'Delete',
    endsPaneProcess: true,
    endsSessionProcesses: true,
    detachesClient: false,
    archives: false,
    removesResource: true,
  },
}

/**
 * What the host last proved about the resource's unsaved work. The counts, when the provider read
 * them, name it in a delete confirmation (#336 Q18): changed tracked files, untracked files (not
 * ignored) and commits after the session's start.
 */
export type SessionWorkState = Readonly<{
  dirty: boolean
  unpushed: boolean
  uncommitted?: number
  untracked?: number
  commits?: number
  /** The changed and untracked files' paths, the first few, for a delete's confirm. */
  files?: readonly string[]
  /** The folder on the host that stays after the delete, such as a sandbox's worktree. */
  keptAt?: string
}>

export type SessionLifecyclePlan =
  | Readonly<{ action: SessionLifecycleAction; state: 'ready'; effect: SessionLifecycleEffect }>
  | Readonly<{
      action: SessionLifecycleAction
      state: 'blocked'
      reason: 'dirty' | 'unpushed' | 'unknown_work'
      effect: SessionLifecycleEffect
    }>

/**
 * Whether an action may go ahead. Only removing the resource can lose work: it is blocked while
 * the resource is dirty or unpushed, or when that is not known, unless the person confirmed the
 * loss. Closing, detaching, stopping and archiving keep the resource as it is.
 */
export function planSessionLifecycle(
  action: SessionLifecycleAction,
  work: SessionWorkState | undefined,
  confirmedLoss = false
): SessionLifecyclePlan {
  const effect = SESSION_LIFECYCLE_EFFECTS[action]
  if (!effect.removesResource || confirmedLoss) return { action, state: 'ready', effect }
  if (!work) return { action, state: 'blocked', reason: 'unknown_work', effect }
  if (work.dirty) return { action, state: 'blocked', reason: 'dirty', effect }
  if (work.unpushed) return { action, state: 'blocked', reason: 'unpushed', effect }
  return { action, state: 'ready', effect }
}

// ─── Client-local operations ─────────────────────────────────────────────────

/**
 * What runs on the device in front of the person rather than on the session's machine, on
 * purpose. Each is labelled where it could be mistaken for a session operation.
 */
export const CLIENT_LOCAL_OPERATIONS = [
  {
    id: 'render',
    label: 'Rendered on this computer',
    what: 'Drawing panes, syntax highlighting and diff layout from what the session host sent.',
  },
  {
    id: 'clipboard',
    label: 'Copied on this computer',
    what: 'Copy and paste in terminals, editors and Files use this computer’s clipboard.',
  },
  {
    id: 'copy_path',
    label: 'Path on the session machine',
    what: 'Copy path copies the path as the session machine names it; it is not opened here.',
  },
  {
    id: 'drop_upload',
    label: 'Sent to the session machine',
    what: 'Files dropped on a pane are read here and written to the session resource.',
  },
  {
    id: 'preview_view',
    label: 'Shown on this computer',
    what: 'A preview frame is drawn here; the page and its server run on the session machine.',
  },
  {
    id: 'layout',
    label: 'Saved on this computer',
    what: 'Pane layout, sizes and the selected session are per-computer preferences.',
  },
] as const satisfies readonly Readonly<{ id: string; label: string; what: string }>[]
