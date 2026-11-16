// Resolves this machine's Pi sessions, a lead turn (`pi-lead:<dispatchId>`) or a child job
// (`ses_…`), from the Pi host's own read API, so Dev can show them read-only. Nothing is copied
// into the project-session record: every call asks the Pi host again.
//
// The host is reached on loopback with a short-lived service assertion signed by this machine's
// local key (the provider-key path does the same), scoped to `execution:read` and to the one
// Control Plane workspace the node is paired to. Only the host serving the Dev scope's own
// workspace is ever asked, so another workspace's sessions are never read.
//
// Routes and contracts are runtime-sdk `PiDurableLeadHttpContract.sessions` (operation
// `pi-durable.lead.sessions`) and `.sessionEvents` (`pi-durable.lead.session-events`). Replies
// are checked here against those contracts; anything else is refused, never coerced.
import { randomBytes } from 'node:crypto'

import type {
  PiRuntimeSession,
  RuntimeEvent,
  RuntimeEventHistoryPage,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import {
  decodeRuntimeEventHistoryPage,
  decodeRuntimeSession,
  isPiRuntimeSessionId,
} from '../../../../../../packages/types/src/dev-runtime'
import { piHostAssertionIssuer, signPiDeviceAssertion } from '../../pi-device/assertion'
import { PI_DEVICE_LOCAL_KEY_ID, type PiDeviceLocalHost } from '../../pi-device/local-credentials'
import { DevAuthorityError } from '../authority'

const SESSIONS_PATH = '/v3/pi-durable/lead-dispatches/sessions'
const SESSION_EVENTS_PATH = '/v3/pi-durable/lead-dispatches/session-events'
const CONTRACT_VERSION = Object.freeze({ major: 4, minor: 0 })
const CREDENTIAL_LIFETIME_MS = 60_000
const HOST_TIMEOUT_MS = 10_000
/** `PI_DURABLE_LEAD_EVENTS_MAX_PAGE`. */
const EVENTS_PAGE_MAX = 256
/** At most this many host pages are read for one history page (65,536 events). */
const EVENTS_PAGES_MAX = 256
const HISTORY_LIMIT_MAX = 500
/** The history page decoder's bound is 224 KiB; the page is trimmed from its oldest end. */
const HISTORY_BYTES_MAX = 220 * 1024
/** Sessions whose transcript length is remembered, so the newest page need not re-read it all. */
const KNOWN_LENGTHS_MAX = 256
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp - pattern built from a repo constant or escaped value, anchored; not attacker input
const OPAQUE = (prefix: string) => new RegExp(`^${prefix}_[0-9A-HJKMNP-TV-Z]{26}$`)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const DISPATCH = /^dispatch_[a-f0-9]{32}$/
const SEQ = /^[1-9]\d*$/

/** `RuntimeExecutionStateSchema` onto the Dev session lifecycle. */
const LIFECYCLE: Readonly<Record<string, PiRuntimeSession['lifecycle']>> = {
  starting: 'preparing',
  running: 'active',
  awaiting_input: 'active',
  cancelling: 'active',
  completed: 'completed',
  failed: 'failed',
  timed_out: 'failed',
  cancelled: 'cancelled',
  unknown: 'disconnected',
}

type PiSessionHistoryRead = Readonly<{
  beforeSequence?: string
  cursor?: string
  limit?: number
}>

export type PiSessionResolver = Readonly<{
  /** The session when this workspace's Pi host has it; undefined for any other id. */
  get(runtimeSessionId: string): Promise<PiRuntimeSession | undefined>
  /** The newest events before `beforeSequence` (or `cursor`), as a Dev history page. */
  history(runtimeSessionId: string, read: PiSessionHistoryRead): Promise<RuntimeEventHistoryPage>
}>

/** The Pi host's own read API for the workspace it serves, signed with this machine's local key. */
export type PiHostLeadRead = (
  path: string,
  operation: string,
  parameters: Record<string, unknown>
) => Promise<Record<string, unknown>>

export const PI_HOST_SESSIONS_PATH = SESSIONS_PATH
export const PI_HOST_SESSION_EVENTS_PATH = SESSION_EVENTS_PATH
export const PI_HOST_EVENTS_PAGE_MAX = EVENTS_PAGE_MAX

/**
 * Reads one Pi host lead route: a short-lived `execution:read` assertion for the one workspace the
 * host serves, a checked envelope, and only `data` back. `workspaceId` names the Dev or sync scope
 * whose host is asked; any other host is refused before a call is made.
 */
export function createPiHostLeadRead(input: {
  workspaceId: () => string
  host: () => PiDeviceLocalHost | undefined
  fetchImpl?: typeof fetch
  now?: () => number
}): PiHostLeadRead {
  const doFetch = input.fetchImpl ?? fetch
  const now = () => input.now?.() ?? Date.now()

  const currentHost = (): PiDeviceLocalHost => {
    const host = input.host()
    if (!host || host.workspaceId !== input.workspaceId() || !host.ready())
      throw new DevAuthorityError('unavailable', "this workspace's Pi host is not running")
    return host
  }

  return async (path, operation, parameters) => {
    const host = currentHost()
    const at = now()
    const workspaceId = host.pairing.controlPlaneWorkspaceId
    const body = {
      caller: { servicePrincipalId: 'svc_agent-hq' },
      contractVersion: CONTRACT_VERSION,
      correlation: { traceId: opaqueId('trc', at) },
      operation,
      parameters,
      requestId: opaqueId('req', at),
      requestedAt: new Date(at).toISOString(),
      workspaceId,
    }
    const { token } = signPiDeviceAssertion({
      audience: 'control-plane',
      keyId: PI_DEVICE_LOCAL_KEY_ID,
      issuer: piHostAssertionIssuer(host.pairing),
      controlPlaneWorkspaceId: workspaceId,
      signingKey: host.identity.localServiceKey,
      scopes: ['execution:read'],
      now: at,
      lifetimeMs: CREDENTIAL_LIFETIME_MS,
    })
    let response: Response
    try {
      response = await doFetch(new URL(path, host.hostOrigin), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-correlation-id': body.correlation.traceId,
        },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(HOST_TIMEOUT_MS),
      })
    } catch {
      host.recheck()
      throw new DevAuthorityError('unavailable', 'the Pi host did not answer')
    }
    if (response.status >= 500) host.recheck()
    const envelope: unknown = await response.json().catch(() => null)
    if (!isRecord(envelope) || envelope.requestId !== body.requestId)
      throw new DevAuthorityError('unavailable', 'the Pi host answered out of contract')
    if (!response.ok) {
      const code = isRecord(envelope.error) ? envelope.error.code : undefined
      if (response.status === 404 || code === 'PI_LEAD_MISSING')
        throw new DevAuthorityError('not_found', 'Pi session not found')
      throw new DevAuthorityError('unavailable', 'the Pi host refused the session read')
    }
    if (!isRecord(envelope.data))
      throw new DevAuthorityError('unavailable', 'the Pi host answered out of contract')
    return envelope.data
  }
}

export function createPiSessionResolver(input: {
  scope: Scope
  host: () => PiDeviceLocalHost | undefined
  fetchImpl?: typeof fetch
  now?: () => number
}): PiSessionResolver {
  const read = createPiHostLeadRead({
    workspaceId: () => input.scope.workspaceId,
    host: input.host,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    ...(input.now ? { now: input.now } : {}),
  })

  const get = async (runtimeSessionId: string): Promise<PiRuntimeSession | undefined> => {
    if (!isPiRuntimeSessionId(runtimeSessionId)) return undefined
    const data = await read(SESSIONS_PATH, 'pi-durable.lead.sessions', {
      runtimeSessionId,
      limit: 1,
    })
    const sessions = data.sessions
    if (!Array.isArray(sessions) || sessions.length > 1 || data.next !== undefined)
      throw new DevAuthorityError('unavailable', 'the Pi host answered out of contract')
    if (sessions.length === 0) return undefined
    return project(sessions[0], runtimeSessionId, input.scope)
  }

  // A session's journal is append-only with contiguous seqs from 1 (`eventsOf` refuses anything
  // else), so the length last read is a floor for every later read. Reads start on the host's
  // page grid at most `limit` events before what they need, instead of at seq 1: a page of a
  // 20,000-event transcript took 79-81 host reads, now 2-3.
  const knownLengths = new Map<string, number>()
  const rememberLength = (runtimeSessionId: string, length: number): void => {
    knownLengths.delete(runtimeSessionId)
    knownLengths.set(runtimeSessionId, length)
    if (knownLengths.size > KNOWN_LENGTHS_MAX)
      knownLengths.delete(knownLengths.keys().next().value as string)
  }
  const pageStart = (end: number, limit: number): number =>
    Math.floor(Math.max(0, end - limit) / EVENTS_PAGE_MAX) * EVENTS_PAGE_MAX

  const history = async (
    runtimeSessionId: string,
    request: PiSessionHistoryRead
  ): Promise<RuntimeEventHistoryPage> => {
    const session = await get(runtimeSessionId)
    if (!session) throw new DevAuthorityError('not_found', 'Pi session not found')
    const limit = request.limit ?? HISTORY_LIMIT_MAX
    const boundary = request.cursor ?? request.beforeSequence
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > HISTORY_LIMIT_MAX ||
      (boundary !== undefined && !SEQ.test(boundary))
    )
      throw new DevAuthorityError('invalid_state', 'history window is invalid')
    const before = boundary === undefined ? undefined : Number(boundary)
    if (before !== undefined && !Number.isSafeInteger(before))
      throw new DevAuthorityError('invalid_state', 'history window is invalid')
    // The host pages forward; the newest `limit` events before the boundary are kept. With a
    // boundary the needed events are exactly seqs `before - limit` to `before - 1`; without one,
    // the remembered length says where the newest events start.
    const known = knownLengths.get(runtimeSessionId)
    const start =
      before !== undefined
        ? pageStart(before - 1, limit)
        : known !== undefined
          ? pageStart(known, limit)
          : 0
    const readFrom = async (from: number) => {
      let window: RuntimeEvent[] = []
      let afterSeq = from
      for (let page = 0; ; page += 1) {
        if (page >= EVENTS_PAGES_MAX)
          throw new DevAuthorityError('limit_exceeded', 'Pi session transcript is too long to page')
        if (before !== undefined && afterSeq + 1 >= before) break
        const data = await read(SESSION_EVENTS_PATH, 'pi-durable.lead.session-events', {
          runtimeSessionId,
          afterSeq,
          waitMs: 0,
          limit: EVENTS_PAGE_MAX,
        })
        const events = eventsOf(data, runtimeSessionId, afterSeq)
        // The journal ends before where this read started (a reset host): nothing was read.
        if (events.length === 0 && page === 0 && from > 0) return undefined
        if (events.length === 0) break
        for (const event of events)
          if (before === undefined || Number(event.seq) < before) window.push(event)
        if (window.length > limit) window = window.slice(window.length - limit)
        afterSeq += events.length
      }
      return { window, afterSeq }
    }
    let loaded = await readFrom(start)
    if (!loaded) {
      knownLengths.delete(runtimeSessionId)
      loaded = (await readFrom(0))!
    }
    let window = loaded.window
    const last = loaded.afterSeq
    if (last > (knownLengths.get(runtimeSessionId) ?? 0) || before === undefined)
      rememberLength(runtimeSessionId, last)
    const beforeSequence = String(before === undefined ? last + 1 : Math.min(before, last + 1))
    if (last === 0)
      return decodePage({
        runtimeSessionId,
        generation: 1,
        beforeSequence,
        retainedFromSequence: null,
        retainedThroughSequence: null,
        historyStart: 'unavailable',
        items: [],
      })
    window = trimToBytes(window, HISTORY_BYTES_MAX)
    const first = window[0]?.seq
    return decodePage({
      runtimeSessionId,
      generation: 1,
      beforeSequence,
      retainedFromSequence: '1',
      retainedThroughSequence: String(last),
      historyStart: 'generation_start',
      items: window,
      ...(first !== undefined && first !== '1' ? { nextCursor: first } : {}),
    })
  }

  return Object.freeze({ get, history })
}

/** One `PiDurableSessionSchema` item, checked field by field; anything else is refused. */
export type PiHostSession = Readonly<{
  runtimeSessionId: string
  role: 'lead' | 'child'
  dispatchId: string
  intentId: string
  delegationId?: string
  executionId: string
  attemptId: string
  /** The host's `RuntimeExecutionStateSchema` value. */
  state: string
  startedAt: string
  updatedAt: string
}>

export function piHostSession(value: unknown): PiHostSession {
  const refuse = (): never => {
    throw new DevAuthorityError('unavailable', 'the Pi host answered out of contract')
  }
  if (!isRecord(value)) return refuse()
  const keys = Object.keys(value)
  const allowed = [
    'runtimeSessionId',
    'role',
    'dispatchId',
    'intentId',
    'delegationId',
    'executionId',
    'attemptId',
    'state',
    'startedAt',
    'updatedAt',
  ]
  if (keys.some((key) => !allowed.includes(key))) refuse()
  const { runtimeSessionId, role, dispatchId, intentId, delegationId, executionId, attemptId } =
    value
  const state = value.state
  if (
    typeof runtimeSessionId !== 'string' ||
    !isPiRuntimeSessionId(runtimeSessionId) ||
    (role !== 'lead' && role !== 'child') ||
    typeof dispatchId !== 'string' ||
    !DISPATCH.test(dispatchId) ||
    typeof intentId !== 'string' ||
    !UUID.test(intentId) ||
    typeof executionId !== 'string' ||
    !OPAQUE('exe').test(executionId) ||
    typeof attemptId !== 'string' ||
    !OPAQUE('att').test(attemptId) ||
    (delegationId !== undefined &&
      (typeof delegationId !== 'string' || !OPAQUE('dlg').test(delegationId))) ||
    typeof state !== 'string' ||
    !LIFECYCLE[state] ||
    !isInstant(value.startedAt) ||
    !isInstant(value.updatedAt)
  )
    return refuse()
  return Object.freeze({
    runtimeSessionId,
    role,
    dispatchId,
    intentId,
    ...(typeof delegationId === 'string' ? { delegationId } : {}),
    executionId,
    attemptId,
    state,
    startedAt: value.startedAt as string,
    updatedAt: value.updatedAt as string,
  })
}

/** Whether the host's session state is final: no further event will be appended. */
export function piHostSessionSettled(state: string): boolean {
  const lifecycle = LIFECYCLE[state]
  return lifecycle === 'completed' || lifecycle === 'failed' || lifecycle === 'cancelled'
}

/** One `PiDurableSessionEventsResponseSchema` page, checked, with whether the host has no more. */
export function piHostSessionEventsPage(
  data: Record<string, unknown>,
  runtimeSessionId: string,
  afterSeq: number
): Readonly<{ events: RuntimeEvent[]; complete: boolean }> {
  return { events: eventsOf(data, runtimeSessionId, afterSeq), complete: data.complete === true }
}

/** One `PiDurableSessionSchema` item as a Dev session in this scope. */
function project(value: unknown, runtimeSessionId: string, scope: Scope): PiRuntimeSession {
  const refuse = () => {
    throw new DevAuthorityError('unavailable', 'the Pi host answered out of contract')
  }
  const checked = piHostSession(value)
  if (checked.runtimeSessionId !== runtimeSessionId) return refuse()
  const { role, dispatchId, intentId, delegationId, executionId, attemptId } = checked
  const lifecycle = LIFECYCLE[checked.state]!
  const session: PiRuntimeSession = {
    kind: 'pi_durable',
    id: runtimeSessionId,
    scope: { ...scope },
    lifecycle,
    archived: false,
    projection: 'pi_journal',
    generation: 1,
    version: 1,
    pi: {
      role,
      dispatchId,
      intentId,
      ...(typeof delegationId === 'string' ? { delegationId } : {}),
      executionId,
      attemptId,
      startedAt: checked.startedAt,
      updatedAt: checked.updatedAt,
    },
  }
  try {
    decodeRuntimeSession(session)
  } catch {
    return refuse()
  }
  return session
}

/** One `PiDurableSessionEventsResponseSchema` page: contiguous seqs of this session after `afterSeq`. */
function eventsOf(
  data: Record<string, unknown>,
  runtimeSessionId: string,
  afterSeq: number
): RuntimeEvent[] {
  const events = data.events
  if (
    data.contractVersion !== 1 ||
    data.runtimeSessionId !== runtimeSessionId ||
    typeof data.complete !== 'boolean' ||
    !Array.isArray(events) ||
    events.length > EVENTS_PAGE_MAX ||
    data.nextSeq !== afterSeq + events.length
  )
    throw new DevAuthorityError('unavailable', 'the Pi host answered out of contract')
  return events.map((event, index) => {
    if (
      !isRecord(event) ||
      event.runtimeSessionId !== runtimeSessionId ||
      event.generation !== 1 ||
      event.seq !== String(afterSeq + index + 1)
    )
      throw new DevAuthorityError('unavailable', 'the Pi host answered out of contract')
    // A private body is never a transcript projection: it is withheld to its envelope.
    return (
      event.classification === 'credential' || event.classification === 'restricted_local'
        ? { ...event, payload: {} }
        : event
    ) as RuntimeEvent
  })
}

function decodePage(page: RuntimeEventHistoryPage): RuntimeEventHistoryPage {
  try {
    return decodeRuntimeEventHistoryPage(page)
  } catch {
    throw new DevAuthorityError('unavailable', 'the Pi session transcript is out of contract')
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isInstant(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

/**
 * The newest events whose JSON array fits `maxBytes` (at least one). Each event is measured once:
 * the array's JSON is its items' JSON joined by commas inside brackets. (Re-serializing the whole
 * window after dropping each event cost O(n²): 0.2 s for a 500-event page of 2 KB events.)
 */
export function trimToBytes<T>(window: readonly T[], maxBytes: number): T[] {
  const sizes = window.map((event) => Buffer.byteLength(JSON.stringify(event)))
  let total = 2 + Math.max(0, sizes.length - 1)
  for (const size of sizes) total += size
  let first = 0
  while (window.length - first > 1 && total > maxBytes) {
    total -= sizes[first]! + 1
    first += 1
  }
  return window.slice(first)
}

/** `<prefix>_<ULID>` in the Control Plane identifier grammar. */
function opaqueId(prefix: string, at: number): string {
  let time = Math.max(0, Math.floor(at))
  let timePart = ''
  for (let index = 0; index < 10; index += 1) {
    timePart = CROCKFORD[time % 32] + timePart
    time = Math.floor(time / 32)
  }
  let randomPart = ''
  for (const byte of randomBytes(16)) randomPart += CROCKFORD[byte & 31]
  return `${prefix}_${timePart}${randomPart}`
}
