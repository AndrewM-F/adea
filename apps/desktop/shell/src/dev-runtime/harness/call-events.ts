import {
  decodeRuntimeCallEvent,
  isRuntimeCallEventKind,
  type RuntimeCallEvent,
  type RuntimeEvent,
} from '../../../../../../packages/types/src/dev-runtime-wire'

/** Supplied only by the owning structured adapter, using its permission fact. */
export type VerifyCallPermissionEligibility = (event: RuntimeCallEvent) => boolean

/**
 * The events `snapshotCallEvent` returned: decoded and frozen, so they stay valid. The event log
 * retains these, and every append checks its session's calls: decoding each one again made an append
 * cost more with every call the session had made.
 */
const snapshots = new WeakSet<RuntimeEvent>()

/** Detach the bounded JSON so verifier/subscriber code cannot alter admitted facts. */
export function snapshotCallEvent(candidate: RuntimeEvent): RuntimeCallEvent {
  decodeRuntimeCallEvent(candidate, { source: candidate.source })
  const snapshot = decodeRuntimeCallEvent(JSON.parse(JSON.stringify(candidate)), {
    source: candidate.source,
  })
  const freeze = (value: unknown): void => {
    if (value === null || typeof value !== 'object') return
    for (const entry of Object.values(value)) freeze(entry)
    Object.freeze(value)
  }
  freeze(snapshot)
  snapshots.add(snapshot)
  return snapshot
}

type NamespaceCalls = {
  byCallId: Map<string, CallEventFact[]>
  parents: Map<string, string | null>
}

export type CallEventFact = Readonly<{
  namespaceKey: string
  callId: string
  isSubagent: boolean
  parentCallId?: string | null
}>

export type CallEventIndex = Map<string, NamespaceCalls>

export function createCallEventIndex(): CallEventIndex {
  return new Map()
}

function namespaceKey(event: RuntimeEvent): string {
  return JSON.stringify([
    typeof event.generation,
    event.generation,
    typeof event.harnessRunId,
    event.harnessRunId,
    typeof event.source,
    event.source,
  ])
}

export function addCallEvent(
  index: CallEventIndex,
  event: RuntimeEvent
): CallEventFact | undefined {
  if (!isRuntimeCallEventKind(event.kind)) return undefined
  const payload = event.payload
  // A retained legacy opaque row is not a call-identity fact.
  if (payload === null || typeof payload !== 'object' || !Object.hasOwn(payload, 'schemaVersion'))
    return undefined
  const call = snapshots.has(event)
    ? (event as RuntimeCallEvent)
    : decodeRuntimeCallEvent(event, { source: event.source })
  const fact: CallEventFact = {
    namespaceKey: namespaceKey(event),
    callId: call.payload.callId,
    isSubagent: call.kind === 'subagent.observed',
    ...(call.payload.parentCallId === undefined ? {} : { parentCallId: call.payload.parentCallId }),
  }
  let namespace = index.get(fact.namespaceKey)
  if (!namespace) {
    namespace = { byCallId: new Map(), parents: new Map() }
    index.set(fact.namespaceKey, namespace)
  }
  let facts = namespace.byCallId.get(fact.callId)
  if (!facts) {
    facts = []
    namespace.byCallId.set(fact.callId, facts)
  }
  facts.push(fact)
  if (fact.parentCallId !== undefined) namespace.parents.set(fact.callId, fact.parentCallId)
  return fact
}

export function removeCallEvent(index: CallEventIndex, fact: CallEventFact): void {
  const namespace = index.get(fact.namespaceKey)
  if (!namespace) return
  const facts = namespace.byCallId.get(fact.callId)
  if (facts) {
    const at = facts.indexOf(fact)
    if (at >= 0) facts.splice(at, 1)
    if (facts.length === 0) namespace.byCallId.delete(fact.callId)
  }
  let parent: string | null | undefined
  for (let position = (facts?.length ?? 0) - 1; position >= 0; position -= 1) {
    const candidate = facts![position]!.parentCallId
    if (candidate !== undefined) {
      parent = candidate
      break
    }
  }
  if (parent === undefined) namespace.parents.delete(fact.callId)
  else namespace.parents.set(fact.callId, parent)
  if (namespace.byCallId.size === 0) index.delete(fact.namespaceKey)
}

/** Checks retained facts only. It never fabricates a start, completion or parent. */
export function validateCallEventAdmission(
  candidate: RuntimeEvent,
  retained: CallEventIndex,
  verifyPermission?: VerifyCallPermissionEligibility
): void {
  const event = decodeRuntimeCallEvent(candidate, { source: candidate.source })
  if (event.payload.permissionEligibility !== 'unknown' && verifyPermission?.(event) !== true)
    throw new TypeError('event.payload.permissionEligibility: missing verified adapter observation')

  const namespace = retained.get(namespaceKey(event))
  const sameCallId = namespace?.byCallId.get(event.payload.callId) ?? []
  for (const prior of sameCallId) {
    if (prior.isSubagent !== (event.kind === 'subagent.observed'))
      throw new TypeError('event.kind: call identity reused across tool and subagent families')
    if (
      prior.parentCallId !== undefined &&
      event.payload.parentCallId !== undefined &&
      prior.parentCallId !== event.payload.parentCallId
    )
      throw new TypeError('event.payload.parentCallId: conflicts with retained call identity')
  }
  const visited = new Set<string>()
  let ancestor: string | null | undefined = event.payload.callId
  while (ancestor !== undefined && ancestor !== null) {
    if (visited.has(ancestor))
      throw new TypeError('event.payload.parentCallId: retained parent cycle')
    visited.add(ancestor)
    ancestor =
      ancestor === event.payload.callId && event.payload.parentCallId !== undefined
        ? event.payload.parentCallId
        : namespace?.parents.get(ancestor)
  }
}
