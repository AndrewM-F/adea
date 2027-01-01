// This machine's Dev Runtime answering a machine it paired directly (adea#315). Serve opened the
// request and checked the sender's grant (pi-device/direct-dev.ts); the bridge checked the tier
// again (pi-device/peer-dev-bridge.ts). Here each request runs in this machine's own scope, never
// one the asking machine named, through the authority's in-process lane: scope admission,
// capability derivation, resource and generation checks run exactly as for this machine's own
// window. Terminal output and input go through the peer pump (terminal-pump.ts).
//
// This machine's own scope reaches its SSH machines too: a project or session whose folder is on
// `ssh:<name>` runs there over this computer's SSH key. So control of this machine is not control
// of those: before a request that names a session, project, worktree or terminal runs, each SSH
// machine it touches needs its own grant for the peer (control-grants.ts `target`, adea#313), and
// lists leave out what the peer cannot reach there.
import {
  decodeDevCommand,
  devOperationDefinitions,
  type DevCommand,
  type DevErrorCode,
  type DevOperation,
  type DevReply,
  type FileReadResult,
  type Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import { decodeDevStreamRelayBase64 } from '../../../../../../packages/types/src/dev-runtime-video'
import {
  parseFolderHostId,
  type FolderHostId,
} from '../../../../../../packages/types/src/machine-host'
import {
  PEER_DEV_MAX_ENVELOPE,
  PEER_FILE_MAX_READ_BYTES,
  PEER_FILE_MAX_WRITE_BYTES,
  PEER_ROAM_FILE_CHUNK_BYTES,
  PEER_ROAM_MAX_ANSWER_BYTES,
  PEER_TERMINAL_MAX_WRITE_BYTES,
  isPeerRepositoryRead,
  isPeerSessionResourceRead,
  isPeerSessionReview,
  peerJsonBytes,
  peerAccessAllows,
  peerDevTier,
  type PeerAccess,
  type PeerAccessTier,
  type PeerDevRequest,
} from '../../../../../../packages/types/src/peer-dev'
import {
  PEER_USAGE_LIMITS_OPERATION,
  type PeerUsageSnapshot,
} from '../../../../../../packages/types/src/peer-usage-limits'
import { createHash, randomBytes, randomUUID } from 'node:crypto'

import { createRoamRoutes, type RoamSession } from '../../local-agent/roam-routes'
import type { PeerDevCaller, PeerDevHost } from '../../pi-device/direct-dev'
import { projectPage } from '../project-session/project-page'
import { createPeerTerminalPump, PeerTerminalError, type OpenViewer } from './terminal-pump'
import type { createPeerPreviewStream } from './preview-stream'
import { parsePlacementStart, type createPlacementObserver } from './placement-observation'

const UINT64 = /^(0|[1-9][0-9]{0,19})$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
// A bounded post-mutation index snapshot fits even with long, JSON-escaped paths.
const PEER_GIT_MUTATION_STATUS_LIMIT = 6

type Answer = Readonly<{ status: number; body: unknown }>

const refused = (status: number, code: string, message?: string): Answer => ({
  status,
  body: { code, ...(message ? { message } : {}) },
})

/** A refusal as the machine's Dev Runtime would reply it, so the asking machine reads a DevError. */
function devRefusal(request: PeerDevRequest, code: DevErrorCode, message: string): Answer {
  return {
    status: 200,
    body: {
      schemaVersion: 1,
      operation: request.operation,
      requestId: randomUUID(),
      ok: false,
      error: { code, retryable: false, message },
    },
  }
}

function terminalAnswer(error: unknown): Answer {
  if (error instanceof PeerTerminalError)
    return refused(error.code === 'busy' ? 429 : error.code === 'not_found' ? 404 : 409, error.code)
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && /^[a-z_]{1,48}$/.test(code)) return refused(409, code)
  return refused(503, 'unavailable')
}

/** Something a request names that lives on one or more machines. */
export type PeerRef = Readonly<{
  kind: 'session' | 'project' | 'worktree' | 'terminal'
  id: string
}>

const RESOURCE_REF: Readonly<Record<string, PeerRef['kind']>> = {
  runtime_session: 'session',
  project: 'project',
  worktree: 'worktree',
  workspace_root: 'worktree',
  workspace_path: 'worktree',
  terminal: 'terminal',
}

const BODY_REF: readonly (readonly [string, PeerRef['kind']])[] = [
  ['runtimeSessionId', 'session'],
  ['sessionId', 'session'],
  ['terminalId', 'terminal'],
  ['worktreeId', 'worktree'],
  ['projectId', 'project'],
]

/**
 * What a request names, from its resource binding and its body. A project spans every machine its
 * folders are on, so it counts only when nothing inside it (a session, worktree or terminal) is
 * named: a session in one folder of a project never needs the project's other machines.
 */
function peerRequestRefs(request: PeerDevRequest): readonly PeerRef[] {
  const refs: PeerRef[] = []
  const kind = request.resource ? RESOURCE_REF[request.resource.kind] : undefined
  if (kind && request.resource) refs.push({ kind, id: request.resource.id })
  for (const [key, refKind] of BODY_REF) {
    const id = request.body[key]
    if (typeof id === 'string' && id.length > 0) refs.push({ kind: refKind, id })
  }
  const specific = refs.filter((ref) => ref.kind !== 'project')
  return specific.length > 0 ? specific : refs
}

/**
 * Lists whose items are filtered to what the peer may reach rather than refused as a whole: their
 * body ids only narrow the list, and what comes back is checked item by item.
 */
const FILTERED_LISTS: ReadonlySet<string> = new Set([
  'dev.session.list',
  'dev.project.list',
  'dev.project.folderList',
  'dev.terminal.list',
  // Worktrees are records of checkouts on this machine; a project filter never reaches an SSH one.
  'dev.worktree.list',
  // A session's harness runs and the permission prompts they hold (adea#407).
  'dev.harness.runs',
])

/** What each listed item names, for the lists filtered by machine. */
function itemRefs(
  operation: string,
  item: Record<string, unknown>
): readonly PeerRef[] | FolderHostId {
  const id = typeof item.id === 'string' ? item.id : undefined
  if (operation === 'dev.project.folderList')
    return typeof item.hostId === 'string' ? (item.hostId as FolderHostId) : []
  if (!id) return []
  if (operation === 'dev.session.list') return [{ kind: 'session', id }]
  if (operation === 'dev.harness.runs')
    return typeof item.runtimeSessionId === 'string'
      ? [{ kind: 'session', id: item.runtimeSessionId }]
      : []
  if (operation === 'dev.project.list') return [{ kind: 'project', id }]
  if (operation === 'dev.terminal.list')
    return typeof item.runtimeSessionId === 'string'
      ? [
          { kind: 'terminal', id },
          { kind: 'session', id: item.runtimeSessionId },
        ]
      : [{ kind: 'terminal', id }]
  return []
}

/** The SSH machines among some hosts, each once. */
function sshHosts(hosts: readonly FolderHostId[]): readonly FolderHostId[] {
  return [...new Set(hosts)].filter((host) => parseFolderHostId(host)?.kind === 'ssh')
}

/**
 * A sender's idempotency key as this machine's Dev Runtime keeps it: prefixed with a digest of the
 * grant's peer id, so one sender can never replay or collide with another's (or this machine's own
 * window's) change. Printable ASCII, at most 119 characters.
 */
function peerIdempotencyKey(peerId: string, key: string): string {
  const sender = createHash('sha256').update(peerId).digest('base64url').slice(0, 16)
  return `peer-${sender}-${key}`
}

/**
 * One Dev command in this machine's scope, built here: nothing but the body, the resource and a
 * sender-scoped idempotency key came from the peer.
 */
export function peerCommand(
  scope: Scope,
  request: PeerDevRequest,
  now = new Date(),
  peerId?: string
): DevCommand {
  const operation = request.operation as DevOperation
  const definition = devOperationDefinitions[operation]
  return {
    schemaVersion: 1,
    operation,
    requestId: randomUUID(),
    nonce: randomBytes(16).toString('base64url'),
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 30_000).toISOString(),
    scope,
    capabilities: [...definition.capabilities],
    ...(definition.resource && request.resource ? { resource: request.resource } : {}),
    ...(peerId !== undefined && request.idempotencyKey !== undefined
      ? { idempotencyKey: peerIdempotencyKey(peerId, request.idempotencyKey) }
      : {}),
    body: request.body,
  }
}

/** Octy's grants are `octy:<workspace>` (pi-device/octy-gate.ts): an agent, not a person. */
const isOctyCaller = (caller: PeerDevCaller) => caller.peerId.startsWith('octy:')

/**
 * What a remote control request may not ask for even with a full grant (adea#407): a permission
 * prompt or a harness's question is answered by a person, never by Octy on their behalf, and a
 * follow-up from another machine carries text only, since its attachments would have to be uploads
 * on this one.
 */
function controlBounds(request: PeerDevRequest, caller: PeerDevCaller): Answer | undefined {
  if (request.operation === 'dev.session.answerHarnessApproval' && isOctyCaller(caller))
    return devRefusal(request, 'unauthorized', 'Only a person can answer a permission prompt.')
  if (request.operation === 'dev.session.answerHarnessQuestion' && isOctyCaller(caller))
    return devRefusal(request, 'unauthorized', 'Only a person can answer this question.')
  if (isPeerSessionReview(request.operation) && isOctyCaller(caller))
    return devRefusal(request, 'unauthorized', 'Only a person can review or publish this work.')
  if (request.operation === 'dev.session.followUps' && request.body.attachmentIds !== undefined)
    return devRefusal(
      request,
      'unsupported_capability',
      'Attachments cannot be sent to another machine.'
    )
  return undefined
}

export function createPeerDevRuntimeHost(input: {
  scope: Scope
  /** The authority's in-process lane (`dispatchLocal` with the internal marker). */
  dispatch: (command: DevCommand) => Promise<DevReply>
  /** What this machine calls itself to the peer. */
  label: () => string
  worktreeSessions?: () => boolean
  sandboxSessions?: () => Promise<boolean>
  preview?: ReturnType<typeof createPeerPreviewStream>
  observePlacement?: ReturnType<typeof createPlacementObserver>
  fullDirectGrant?: (peerId: string) => boolean
  sessionResourceMode?: (runtimeSessionId: string) => 'host' | 'sandbox' | 'external' | undefined
  /** The terminal runtime's peer viewer; absent, terminal reads and writes are unavailable. */
  openViewer?: OpenViewer
  /**
   * Which terminals and sessions a paired machine may touch (round-2 N2): only terminals of Dev
   * sessions. Absent, every terminal operation is refused.
   */
  terminals?: Readonly<{
    peerMaySee(terminalId: string): boolean
    isDevSession(runtimeSessionId: string): boolean
  }>
  /**
   * Whether a peer still holds a live grant here (round-2 N8). A peer that lost it has its
   * viewers and their output dropped within `grantCheckMs`, without waiting for it to ask again.
   */
  granted?: (peerId: string) => boolean
  grantCheckMs?: number
  /**
   * The SSH machines a request reaches through this one, and the peer's grants there. Absent, no
   * request is checked for them (a host with no SSH machines).
   */
  reach?: Readonly<{
    /** The machines the named sessions, projects, worktrees and terminals live on. */
    hostsOf(refs: readonly PeerRef[]): readonly FolderHostId[]
    /** What the peer may do on one SSH machine through this one; undefined for nothing. */
    access(peerId: string, host: FolderHostId): Promise<PeerAccess | undefined>
    /** What the person calls the machine, for the refusal. */
    name?(host: FolderHostId): string
  }>
  /**
   * Folder sync (adea#317): the `peer.sync.*` requests, handed over with the caller the grant
   * named, since each pair is bound to one controller. Absent, they are refused.
   */
  folderSync?: Readonly<{
    handle(
      request: PeerDevRequest,
      caller: PeerDevCaller
    ): Promise<Readonly<{ status: number; body: unknown }>>
  }>
  /** Refuses Git access to registered checkouts that overlap private server state. */
  peerGitCheckoutAllowed?: (worktreeId: string) => boolean
  /**
   * This machine's latest usage-limit rows as `peer.usage.limits` answers them (adea#403,
   * peer-usage-limits.ts `peerUsageSnapshot`). Absent, `peer.hello` does not offer them and the
   * request is refused.
   */
  usageLimits?: () => Promise<PeerUsageSnapshot>
  /**
   * This machine's Pi Roam while it is in use: the session its own window uses, so who pays and
   * what may run are decided in one place, here. Absent, `peer.roam` answers that it is off.
   */
  roam?: () => RoamSession | undefined
  audit?: (line: string) => void
  now?: () => Date
}): PeerDevHost & Readonly<{ detach(peerId?: string): void; checkGrants(): void }> {
  const now = input.now ?? (() => new Date())
  const pump = input.openViewer ? createPeerTerminalPump({ open: input.openViewer }) : undefined
  const terminalsSeam = input.terminals
  let grantTimer: ReturnType<typeof setInterval> | undefined
  const stillGranted = (peerId: string) => {
    try {
      return input.granted?.(peerId) ?? true
    } catch {
      return false
    }
  }
  const checkGrants = () => {
    if (!pump || !input.granted) return
    for (const peerId of pump.peerIds()) {
      if (!stillGranted(peerId)) pump.detach(peerId)
    }
    if (pump.size() === 0 && grantTimer) {
      clearInterval(grantTimer)
      grantTimer = undefined
    }
  }
  const watchGrants = () => {
    if (grantTimer || !input.granted) return
    grantTimer = setInterval(checkGrants, input.grantCheckMs ?? 1_000)
    ;(grantTimer as { unref?: () => void }).unref?.()
  }

  // Kept apart from the window's own streams, so another device can never use up the window's share.
  const roamRoutes = createRoamRoutes({
    session: () => input.roam?.(),
    limits: { answerBytes: PEER_ROAM_MAX_ANSWER_BYTES, waitMs: 7_000, paceMs: 700 },
  })
  /** The person's own devices with full access, and nobody else: not a member's, and not Octy. */
  const mayUseRoam = (caller: PeerDevCaller) =>
    caller.own === true && caller.access === 'full' && !isOctyCaller(caller)
  const roam = async (request: PeerDevRequest, caller: PeerDevCaller): Promise<Answer> => {
    if (!mayUseRoam(caller)) return refused(403, 'unauthorized')
    const { kind, ...body } = request.body
    if (request.resource || typeof kind !== 'string') return refused(400, 'PEER_DEV_INVALID')
    // Sign-ins and keys of model providers belong to the computer's own window. Refused here, so no
    // option of the routes below can open them to another device.
    if (typeof body.op === 'string' && body.op.startsWith('providers.'))
      return { status: 200, body: { error: { code: 'forbidden', reason: 'this_computer_only' } } }
    // A device reaches only what it opened itself. The id of a watch counts within its stream.
    const own = (id: unknown) =>
      typeof id === 'string' && id.length <= 64 ? peerIdempotencyKey(caller.peerId, id) : undefined
    const answer = await roamRoutes.handle(
      input.scope.workspaceId,
      [kind],
      'POST',
      kind === 'call' || kind === 'cancel'
        ? { ...body, id: own(body.id) }
        : { ...body, stream: own(body.stream) }
    )
    if (!answer.handled) return refused(503, 'unavailable')
    // `next` waits for seconds: what came after this device's access ended is not handed to it.
    if (!stillGranted(caller.peerId)) return refused(403, 'CONTROL_GRANT_REVOKED')
    const ok = (answer.body as { ok?: unknown } | null)?.ok
    // An upload says how large each piece may be: here, no larger than this route carries.
    if (
      (body.op === 'files.upload' || body.op === 'files.attach') &&
      typeof (ok as { chunk?: unknown } | null | undefined)?.chunk === 'number'
    ) {
      const { chunk } = ok as { chunk: number }
      return {
        status: 200,
        body: { ok: { ...(ok as object), chunk: Math.min(chunk, PEER_ROAM_FILE_CHUNK_BYTES) } },
      }
    }
    return { status: 200, body: answer.body }
  }

  const reach = input.reach
  /**
   * The first SSH machine among `hosts` the caller may not use at `tier`, or undefined when it may
   * use them all. Answers are kept in `seen` for the rest of one request.
   */
  const unreachable = async (
    caller: PeerDevCaller,
    hosts: readonly FolderHostId[],
    tier: PeerAccessTier,
    seen = new Map<FolderHostId, PeerAccess | undefined>()
  ): Promise<FolderHostId | undefined> => {
    if (!reach) return undefined
    for (const host of sshHosts(hosts)) {
      if (!seen.has(host)) {
        let there: PeerAccess | undefined
        try {
          there = await reach.access(caller.peerId, host)
        } catch {
          there = undefined
        }
        // Never wider than the grant on this machine the request came in with.
        seen.set(host, there && (caller.access === 'full' ? there : 'view'))
      }
      const access = seen.get(host)
      if (!access || !peerAccessAllows(access, tier)) return host
    }
    return undefined
  }
  /** The machines some refs live on; undefined when that cannot be read, which never passes. */
  const hostsOf = (refs: readonly PeerRef[]): readonly FolderHostId[] | undefined => {
    if (!reach || refs.length === 0) return []
    try {
      return reach.hostsOf(refs)
    } catch {
      return undefined
    }
  }
  const unknownHost = 'the machine it is on cannot be read here'
  const noAccess = (host: FolderHostId) => {
    const parsed = parseFolderHostId(host)
    const name = reach?.name?.(host) ?? (parsed && 'id' in parsed ? parsed.id : host)
    return `No access to ${name} from this machine.`
  }
  /** Refuses a request that names something on an SSH machine the caller may not use. */
  const reachBounds = async (
    request: PeerDevRequest,
    caller: PeerDevCaller
  ): Promise<Answer | undefined> => {
    if (!reach || FILTERED_LISTS.has(request.operation)) return undefined
    const hosts = hostsOf(peerRequestRefs(request))
    if (!hosts) return devRefusal(request, 'unavailable', unknownHost)
    const host = await unreachable(caller, hosts, peerDevTier(request.operation) ?? 'operate')
    return host ? devRefusal(request, 'unauthorized', noAccess(host)) : undefined
  }
  /** Leaves out of a list what lives on an SSH machine the caller may not use. */
  const reachFilter = async (
    request: PeerDevRequest,
    caller: PeerDevCaller,
    reply: DevReply
  ): Promise<DevReply> => {
    if (!reach || !reply.ok || !FILTERED_LISTS.has(request.operation)) return reply
    const page = reply.value as { items?: unknown } | null
    if (!page || !Array.isArray(page.items)) return reply
    const seen = new Map<FolderHostId, PeerAccess | undefined>()
    const items: unknown[] = []
    for (const item of page.items as unknown[]) {
      if (typeof item !== 'object' || item === null) continue
      const named = itemRefs(request.operation, item as Record<string, unknown>)
      const hosts = typeof named === 'string' ? [named] : hostsOf(named)
      if (hosts && !(await unreachable(caller, hosts, 'read', seen))) items.push(item)
    }
    return { ...reply, value: { ...page, items } }
  }

  const terminal = async (request: PeerDevRequest, caller: PeerDevCaller): Promise<Answer> => {
    if (!pump || !terminalsSeam)
      return refused(503, 'unavailable', 'terminals are not running on this machine')
    const body = request.body
    const terminalId = body.terminalId
    const generation = body.generation
    if (
      typeof terminalId !== 'string' ||
      terminalId.length < 1 ||
      terminalId.length > 64 ||
      typeof generation !== 'number' ||
      !Number.isSafeInteger(generation) ||
      generation < 0
    )
      return refused(
        400,
        'PEER_DEV_INVALID',
        'body needs terminalId (string) and generation (integer) from dev.terminal.list'
      )
    // Only a Dev session's terminal, never a shell of this machine's own person (round-2 N2).
    if (!terminalsSeam.peerMaySee(terminalId)) return refused(404, 'not_found')
    const hosts = hostsOf([{ kind: 'terminal', id: terminalId }])
    if (!hosts) return refused(503, 'unavailable', unknownHost)
    const away = await unreachable(caller, hosts, peerDevTier(request.operation) ?? 'operate')
    if (away) return refused(403, 'unauthorized', noAccess(away))
    watchGrants()
    try {
      if (request.operation === 'peer.terminal.read') {
        const from = body.fromSequence
        const waitMs = body.waitMs
        if (typeof from !== 'string' || !UINT64.test(from))
          return refused(400, 'PEER_DEV_INVALID', 'body.fromSequence: expected a uint64 string')
        if (waitMs !== undefined && (typeof waitMs !== 'number' || !Number.isFinite(waitMs)))
          return refused(400, 'PEER_DEV_INVALID', 'body.waitMs: expected a number')
        const chunk = await pump.read({
          peerId: caller.peerId,
          terminalId,
          generation,
          from: BigInt(from),
          ...(typeof waitMs === 'number' ? { waitMs } : {}),
        })
        return { status: 200, body: chunk }
      }
      const data = body.data
      if (typeof data !== 'string' || !BASE64.test(data))
        return refused(400, 'PEER_DEV_INVALID', 'body.data: expected base64 bytes to write')
      const bytes = Buffer.from(data, 'base64')
      if (bytes.byteLength === 0 || bytes.byteLength > PEER_TERMINAL_MAX_WRITE_BYTES)
        return refused(413, 'PEER_DEV_TOO_LARGE')
      await pump.write({ peerId: caller.peerId, terminalId, generation, bytes })
      return { status: 200, body: { written: bytes.byteLength } }
    } catch (error) {
      return terminalAnswer(error)
    }
  }

  /** Terminal operations on anything but a Dev session's terminal are refused before dispatch. */
  const terminalBounds = (request: PeerDevRequest): Answer | undefined => {
    const operation = request.operation
    if (!operation.startsWith('dev.terminal.')) return undefined
    if (!terminalsSeam)
      return refused(503, 'unavailable', 'terminals are not running on this machine')
    const body = request.body
    if (operation === 'dev.terminal.list') {
      if (
        body.runtimeSessionId !== undefined &&
        (typeof body.runtimeSessionId !== 'string' ||
          !terminalsSeam.isDevSession(body.runtimeSessionId))
      )
        return devRefusal(request, 'not_found', 'no such session')
      return undefined
    }
    if (operation === 'dev.terminal.create') {
      if (
        typeof body.runtimeSessionId !== 'string' ||
        !terminalsSeam.isDevSession(body.runtimeSessionId)
      )
        return devRefusal(request, 'not_found', 'no such session')
      return undefined
    }
    // resize, signal: bound to one terminal, named in the body and the resource.
    const ids = [body.terminalId, request.resource?.id].filter((id) => id !== undefined)
    if (
      ids.length === 0 ||
      !ids.every((id) => typeof id === 'string' && terminalsSeam.peerMaySee(id))
    )
      return devRefusal(request, 'not_found', 'terminal is not registered on this runtime node')
    return undefined
  }

  /**
   * The latest usage-limit rows, for a person's other machine (adea#403). Octy is an agent, not
   * the person, so it is not told which provider accounts are signed in here.
   */
  const usageLimits = async (request: PeerDevRequest, caller: PeerDevCaller): Promise<Answer> => {
    if (!input.usageLimits)
      return refused(404, 'usage_unavailable', 'Usage limits are not shared by this machine.')
    if (isOctyCaller(caller)) return refused(403, 'unauthorized')
    if (request.resource || Object.keys(request.body).length > 0)
      return refused(400, 'PEER_DEV_INVALID')
    try {
      const snapshot = await input.usageLimits()
      if (peerJsonBytes(snapshot) > PEER_DEV_MAX_ENVELOPE) return refused(413, 'PEER_DEV_TOO_LARGE')
      return { status: 200, body: snapshot }
    } catch {
      return refused(503, 'unavailable', 'Usage limits could not be read on this machine.')
    }
  }

  const host: PeerDevHost = async (request, caller) => {
    if (request.operation === 'peer.hello')
      return {
        status: 200,
        body: {
          scope: input.scope,
          label: input.label(),
          access: caller.access,
          ...(input.worktreeSessions?.() ? { worktreeSessions: true } : {}),
          ...(caller.access === 'full' && (await input.sandboxSessions?.())
            ? { sandboxSessions: true }
            : {}),
          ...(input.usageLimits && !isOctyCaller(caller) ? { usageLimits: true } : {}),
          ...(mayUseRoam(caller) && input.roam?.() ? { roam: true } : {}),
        },
      }
    if (request.operation === PEER_USAGE_LIMITS_OPERATION) return usageLimits(request, caller)
    if (request.operation === 'peer.roam') return roam(request, caller)
    if (request.operation === 'peer.terminal.read' || request.operation === 'peer.terminal.write')
      return terminal(request, caller)
    if (
      request.operation === 'peer.placement.inspect' ||
      request.operation === 'peer.placement.start'
    ) {
      const granted = () =>
        caller.access === 'full' && input.fullDirectGrant?.(caller.peerId) === true
      if (!granted())
        return refused(403, 'placement_grant_required', 'Full Direct access is required.')
      if (!input.observePlacement)
        return refused(503, 'placement_unavailable', 'Placement is unavailable on this machine.')
      if (request.operation === 'peer.placement.start') {
        const proof = request.resource ? undefined : parsePlacementStart(request.body)
        if (!proof) return refused(400, 'invalid_placement', 'The placement approval is invalid.')
        return input.observePlacement(proof.worktreeId, granted, proof)
      }
      const { worktreeId } = request.body
      if (
        request.resource ||
        Object.keys(request.body).length !== 1 ||
        typeof worktreeId !== 'string' ||
        worktreeId.length < 1 ||
        worktreeId.length > 256
      )
        return refused(400, 'invalid_placement', 'Select one registered checkout.')
      return input.observePlacement(worktreeId, granted)
    }
    if (request.operation.startsWith('peer.preview.'))
      return input.preview
        ? input.preview.handle(request, caller)
        : refused(404, 'preview_unavailable', 'Preview is unavailable on this route')
    if (request.operation.startsWith('peer.sync.'))
      return input.folderSync
        ? input.folderSync.handle(request, caller)
        : refused(404, 'unavailable', 'folder sync is not running on this machine')
    const outOfBounds =
      controlBounds(request, caller) ??
      terminalBounds(request) ??
      (await reachBounds(request, caller))
    if (outOfBounds) return outOfBounds
    const gitCheckouts = [
      request.body.worktreeId,
      request.resource?.kind === 'worktree' ? request.resource.id : undefined,
    ]
    if (
      (request.operation.startsWith('dev.git.') || isPeerSessionReview(request.operation)) &&
      gitCheckouts.some(
        (id) => typeof id === 'string' && input.peerGitCheckoutAllowed?.(id) === false
      )
    )
      return devRefusal(request, 'path_denied', 'The checkout overlaps private server data.')
    if (
      (request.operation === 'dev.sandbox.saveFile' ||
        request.operation === 'dev.sandbox.gitIndex') &&
      caller.access !== 'full'
    )
      return devRefusal(
        request,
        'permission_denied',
        'Full access is required to change this sandbox.'
      )
    if (
      (request.operation === 'dev.sandbox.guest' || request.operation === 'dev.sandbox.restart') &&
      request.body.expectedGeneration === undefined
    )
      return devRefusal(
        request,
        'stale_generation',
        'Refresh the Sandbox session with a current ADEA client.'
      )
    const sessionResourceRead = isPeerSessionResourceRead(request.operation)
    if (sessionResourceRead) {
      if (caller.access !== 'full')
        return devRefusal(
          request,
          'permission_denied',
          'Full access is required to inspect resources.'
        )
      const id = request.body.runtimeSessionId
      if (typeof id !== 'string' || id.length === 0)
        return devRefusal(
          request,
          'invalid_state',
          'Select a Dev session to inspect its resources.'
        )
      const mode = input.sessionResourceMode?.(id)
      if (!mode) return devRefusal(request, 'not_found', 'No such Dev session on this machine.')
      const ports = request.operation === 'dev.resources.ports'
      if (mode === 'external' || (mode === 'sandbox' && !ports))
        return devRefusal(
          request,
          'capability_unavailable',
          ports
            ? 'Port reads for this session require a provider on its execution host.'
            : 'Process and metric reads for this session require a provider on its execution host.'
        )
      if (ports && typeof request.body.worktreeId !== 'string')
        return devRefusal(
          request,
          'identity_mismatch',
          'Select the session checkout to inspect ports.'
        )
    }
    if (
      request.operation === 'dev.git.commit' &&
      (request.body.expectedHeadSha === undefined || request.body.expectedHeadRef === undefined)
    )
      return devRefusal(request, 'stale_version', 'Refresh the checkout before committing.')
    let command = peerCommand(input.scope, request, now(), caller.peerId)
    if (request.operation === 'dev.git.stage' || request.operation === 'dev.git.unstage') {
      const limit = request.body.statusLimit
      if (
        limit === undefined ||
        (typeof limit === 'number' &&
          Number.isInteger(limit) &&
          limit > PEER_GIT_MUTATION_STATUS_LIMIT &&
          limit <= 500)
      )
        command = {
          ...command,
          body: { ...request.body, statusLimit: PEER_GIT_MUTATION_STATUS_LIMIT },
        }
    }
    if (request.operation === 'dev.files.read') {
      const length = request.body.length
      if (typeof length === 'number' && length > PEER_FILE_MAX_READ_BYTES)
        return devRefusal(request, 'limit_exceeded', 'Request a file window of at most 96 KiB.')
      if (length === undefined)
        command = { ...command, body: { ...request.body, length: PEER_FILE_MAX_READ_BYTES } }
    }
    if (request.operation === 'dev.files.write') {
      const encoded = request.body.content
      const maxGroups = Math.ceil(PEER_FILE_MAX_WRITE_BYTES / 3)
      const maxEncodedLength = maxGroups * 4
      if (typeof encoded === 'string' && encoded.length > maxEncodedLength)
        return devRefusal(request, 'limit_exceeded', 'Save at most 32 KiB to a paired host.')
      try {
        const content =
          encoded === '' ? new Uint8Array() : decodeDevStreamRelayBase64(encoded, maxGroups * 3)
        if (content.byteLength > PEER_FILE_MAX_WRITE_BYTES)
          return devRefusal(request, 'limit_exceeded', 'Save at most 32 KiB to a paired host.')
        // Buffer stays a Uint8Array for the provider and keeps the authority's
        // JSON size check proportional to bytes without one object key per byte.
        const buffered = Buffer.from(content.buffer, content.byteOffset, content.byteLength)
        command = { ...command, body: { ...request.body, content: buffered } }
      } catch {
        return devRefusal(
          request,
          'invalid_state',
          'The file content must be bounded canonical base64.'
        )
      }
    }
    // Page only after the host has checked every project's reach. A continuation
    // describes the visible inventory and uses an ID already returned to the caller.
    const pageVisibleProjects =
      reach &&
      request.operation === 'dev.project.list' &&
      (request.body.limit !== undefined || request.body.cursor !== undefined)
    if (pageVisibleProjects) {
      try {
        decodeDevCommand(command)
      } catch {
        return devRefusal(request, 'invalid_state', 'Invalid project list request.')
      }
      command = { ...command, body: {} }
    }
    let reply = await reachFilter(request, caller, await input.dispatch(command))
    if (pageVisibleProjects && reply.ok) {
      const page = reply.value as { items: { id: string }[]; observedAt: string }
      const selected = projectPage(
        page.items,
        (item) => item.id,
        request.body.cursor as string | undefined,
        request.body.limit as number | undefined
      )
      reply = { ...reply, value: { ...selected, observedAt: page.observedAt } }
    }
    if (reply.ok && request.operation === 'dev.files.read') {
      const value = reply.value as FileReadResult
      reply = { ...reply, value: { ...value, bytes: Buffer.from(value.bytes).toString('base64') } }
    }
    if (
      reply.ok &&
      (isPeerRepositoryRead(request.operation) ||
        sessionResourceRead ||
        isPeerSessionReview(request.operation)) &&
      peerJsonBytes(reply.value) > PEER_DEV_MAX_ENVELOPE
    )
      return devRefusal(
        request,
        'limit_exceeded',
        'The remote result is too large. Request a smaller page or narrow the query.'
      )
    // A terminal list shows only the terminals of Dev sessions.
    if (request.operation === 'dev.terminal.list' && reply.ok && terminalsSeam) {
      const page = reply.value as { items?: unknown } | null
      if (page && Array.isArray(page.items))
        reply = {
          ...reply,
          value: {
            ...page,
            items: page.items.filter(
              (item: { id?: unknown }) =>
                typeof item?.id === 'string' && terminalsSeam.peerMaySee(item.id)
            ),
          },
        }
    }
    // A harness update check or update answers with this machine's workspace connections; the
    // asking machine only needs the harness facts, so its git hosting and account bindings stay here.
    if (
      (request.operation === 'dev.harness.updateCheck' ||
        request.operation === 'dev.harness.update') &&
      reply.ok
    ) {
      const connections = reply.value as Record<string, unknown> | null
      if (connections && typeof connections === 'object')
        reply = { ...reply, value: { ...connections, gitHosting: [], harnessAccounts: [] } }
    }
    if (
      devOperationDefinitions[request.operation as DevOperation].capabilities.some(
        (c) => c.endsWith('.manage') || c.endsWith('.write')
      )
    )
      input.audit?.(
        `"${caller.peerLabel}" ran ${request.operation} here: ${reply.ok ? 'ok' : reply.error.code}`
      )
    return { status: 200, body: reply }
  }
  return Object.assign(host, {
    detach: (peerId?: string) => {
      pump?.detach(peerId)
      input.preview?.detach(peerId)
      if (peerId === undefined) roamRoutes.close()
      if (peerId === undefined && grantTimer) {
        clearInterval(grantTimer)
        grantTimer = undefined
      }
    },
    /** Runs the grant check now; the timer runs it every `grantCheckMs` while viewers exist. */
    checkGrants,
  })
}
