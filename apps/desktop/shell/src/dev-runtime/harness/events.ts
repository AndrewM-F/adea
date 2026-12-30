// Canonical runtime-session event log (#400): the durable, append-only,
// sequence-ordered store behind `dev.session.events` and the
// `runtime-events-v1` stream.
//
// Spec contract (dev-runtime.md "Event model"), enforced here:
// - one monotonic `seq` per (runtime session, generation), canonical uint64;
// - dedupe on `(runtimeSessionId, generation, source, sourceEventId)`: the
//   identical event is an ignored duplicate; a different event under the same
//   key is `idempotency_conflict` and is never appended;
// - bounded retention: oldest events drop first per session, so storage and
//   replay windows stay bounded (terminal bodies are references, never
//   duplicated into this log);
// - `host`-source lifecycle events (session/run created, starting, resumed,
//   cancelled, observed status) are `authoritative` host facts with
//   `workspace_metadata` classification; harness-owned turn/tool/approval
//   events arrive through their own tiers and are never fabricated here.
//
// Stored records carry the scope envelope internally (the wire `RuntimeEvent`
// DTO allows no extra keys); every read projects the strict DTO only.
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { join } from 'node:path'

import type {
  FollowUpQueueEventPayload,
  RuntimeEvent,
  RuntimeEventKind,
  RuntimeEventProvenance,
  RuntimeSession,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import { isRuntimeVisibleSummaryKind } from '../../../../../../packages/types/src/dev-runtime-visible-summaries'
import { canonicalDevCommandJson } from '../../../../../../packages/types/src/dev-runtime'
import { isRuntimeActivityEventKind } from '../../../../../../packages/types/src/dev-runtime-activity'
import { validateRuntimeResponseReferences } from '../../../../../../packages/types/src/dev-runtime-response-references'
import {
  assertRuntimeEventFrameSize,
  decodeRuntimeEvent,
  validateRuntimeEventReplayCandidate,
  isRuntimeCallEventKind,
} from '../../../../../../packages/types/src/dev-runtime-wire'
import { decodeFollowUpQueueEventPayload } from '../../../../../../packages/types/src/dev-runtime-follow-ups'
import { createDurableJsonStore } from '../host-store'
import { createJsonlJournal, removeLegacyFile } from '../jsonl-journal'
import { createSessionHistoryReader, type RuntimeHistoryRead } from './history'
import type { RuntimeEventHistoryPage } from '../../../../../../packages/types/src/dev-runtime-history'

import {
  addAssistantEvent,
  assertAssistantEventFitsFrame,
  assertAssistantEventOrder,
  removeAssistantEvent,
  type AssistantEventIndex,
  type IndexedAssistantEvent,
} from './assistant-events'
import { admitRuntimeActivityEvent } from './activity-events'
import {
  snapshotInteractionEvent,
  validateInteractionAdmission,
  validateInteractionCorrelation,
} from './interactions'
import {
  addCallEvent,
  createCallEventIndex,
  removeCallEvent,
  snapshotCallEvent,
  validateCallEventAdmission,
  type CallEventFact,
  type CallEventIndex,
  type VerifyCallPermissionEligibility,
} from './call-events'
import {
  assertVisibleSummaryAppend,
  assertVisibleSummaryReplay,
  type VisibleSummaryVerifier,
} from './visible-summaries'
import { sameScope } from '../../../../../../packages/types/src/dev-runtime-scope'

/** The event journal (jsonl-journal.ts): a header line, then one line per append. */
export const SESSION_EVENTS_FILE = join('dev-runtime', 'harness', 'session-events.jsonl')
/** The whole-file JSON store before the journal; read until the first append migrates it. */
const LEGACY_EVENTS_FILE = join('dev-runtime', 'harness', 'session-events.json')
const JOURNAL_FORMAT = 'adea.runtime-session-events'
/**
 * A compaction rewrites the journal once it holds twice what is live, and never below this size.
 * At the 5,000-event bound (about 2.5 MB) that is one rewrite per ~5,000 appends, where every
 * append used to rewrite the whole file.
 */
const COMPACT_MIN_BYTES = 256 * 1024
const COMPACT_RATIO = 2
/** `{"add":` + `}` + newline around a record's JSON. */
const ADD_LINE_OVERHEAD = 9

/** One journal line: a record, and the ids of its scope's records that its append evicted. */
type JournalLine = Readonly<{ add: StoredEvent; drop?: readonly string[] }>

function decodeJournalLine(value: unknown): JournalLine {
  const line = value as { add?: unknown; drop?: unknown } | null
  const add = line?.add as { eventId?: unknown; scope?: unknown } | null | undefined
  if (
    !line ||
    typeof line !== 'object' ||
    !add ||
    typeof add !== 'object' ||
    typeof add.eventId !== 'string' ||
    !add.scope ||
    typeof add.scope !== 'object' ||
    (line.drop !== undefined &&
      (!Array.isArray(line.drop) || line.drop.some((id) => typeof id !== 'string')))
  )
    throw new TypeError('session event journal line is malformed')
  return line as JournalLine
}

/** A retained generation cannot be replayed under the current usage contract. */
export class RuntimeEventRecoveryRequiredError extends Error {
  readonly code = 'recovery_required'
  readonly retryable = false

  constructor() {
    super('retained runtime event generation requires recovery')
    this.name = 'RuntimeEventRecoveryRequiredError'
  }
}

/** Decoded usage per retained event: they are frozen, and every read asks for them all. */
const decodedUsage = new WeakMap<RuntimeEvent, RuntimeEvent>()
const unreplayableUsage = new WeakSet<RuntimeEvent>()

function decodeUsageEvent(event: RuntimeEvent): RuntimeEvent | undefined {
  if (event.kind !== 'usage.observed') return event
  const decoded = decodedUsage.get(event)
  if (decoded !== undefined) return decoded
  if (unreplayableUsage.has(event)) return undefined
  try {
    const fresh = decodeRuntimeEvent(event, { source: event.source })
    decodedUsage.set(event, fresh)
    return fresh
  } catch {
    unreplayableUsage.add(event)
    return undefined
  }
}

function assertUsageReplayable(events: readonly RuntimeEvent[]): RuntimeEvent[] {
  return events.map((event) => {
    const decoded = decodeUsageEvent(event)
    // Logical quarantine: preserve the original record and refuse the whole
    // selected generation. Never drop a sequence or fabricate a replacement.
    if (decoded === undefined) throw new RuntimeEventRecoveryRequiredError()
    return decoded
  })
}

/** Maximum retained events per (scope, runtime session). */
export const MAX_EVENTS_PER_SESSION = 1000
/** Maximum retained events across the scope (bounds the durable file). */
export const MAX_TOTAL_EVENTS = 5000
/** Read page bounds (spec: page maximum 500, default 100). */
export const EVENT_PAGE_DEFAULT = 100
export const EVENT_PAGE_MAX = 500

type StoredEvent = RuntimeEvent & { scope: Scope }

function decodeQueueUpdate(
  event: Pick<
    RuntimeEvent,
    'kind' | 'runtimeSessionId' | 'generation' | 'source' | 'confidence' | 'payload'
  >
): FollowUpQueueEventPayload | undefined {
  if (event.kind !== 'queue.updated') return undefined
  if (event.source !== 'host' || event.confidence !== 'authoritative')
    throw new TypeError('queue.updated requires an authoritative host event')
  const payload = decodeFollowUpQueueEventPayload(event.payload)
  if (
    payload.runtimeSessionId !== event.runtimeSessionId ||
    payload.generation !== event.generation
  )
    throw new TypeError('queue.updated identity does not match its event')
  return payload
}

function project(event: StoredEvent): RuntimeEvent {
  const { scope: _, ...rest } = event
  const queuePayload = decodeQueueUpdate(rest)
  validateRuntimeResponseReferences(rest.kind, rest.payload, rest.source)
  // Queue rows must pass the strict shared wire decoder before replay. Legacy
  // rows of other kinds retain their existing opaque projection behavior.
  if (rest.kind === 'queue.updated') {
    const replay = decodeRuntimeEvent(rest, { source: rest.source })
    return queuePayload ? { ...replay, payload: queuePayload } : replay
  }
  if (isVersionedCall(rest))
    return snapshotCallEvent(decodeRuntimeEvent(rest, { source: rest.source }))
  return snapshotInteractionEvent(rest) ?? { ...rest }
}

const seqOf = (event: RuntimeEvent): bigint => BigInt(event.seq)

/** Freezes an event and everything in it: projected events are shared by every reader. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const entry of Object.values(value)) deepFreeze(entry)
  }
  return value
}

function isVersionedCall(event: RuntimeEvent): boolean {
  return (
    isRuntimeCallEventKind(event.kind) &&
    event.payload !== null &&
    typeof event.payload === 'object' &&
    Object.hasOwn(event.payload, 'schemaVersion')
  )
}

function compareRetentionOrder(left: RuntimeEvent, right: RuntimeEvent): number {
  if (left.generation !== right.generation) return left.generation < right.generation ? -1 : 1
  const leftSequence = seqOf(left)
  const rightSequence = seqOf(right)
  if (leftSequence !== rightSequence) return leftSequence < rightSequence ? -1 : 1
  return left.eventId.localeCompare(right.eventId)
}

export type SessionEventInput = Readonly<{
  runtimeSessionId: string
  generation: number
  harnessRunId?: string
  kind: RuntimeEventKind
  source?: RuntimeEvent['source']
  confidence?: RuntimeEvent['confidence']
  /** Required for call events; other event kinds retain the metadata default. */
  classification?: RuntimeEvent['classification']
  payload?: unknown
  sourceEventId: string
  occurredAt?: string
}>

export type SessionEventLog = Readonly<{
  /** Appends one event; an identical duplicate returns `undefined`. */
  append(input: SessionEventInput, provenance?: RuntimeEventProvenance): RuntimeEvent | undefined
  /** Bounded ascending read from `fromSequence` (inclusive). */
  read(
    runtimeSessionId: string,
    options?: { fromSequence?: string; limit?: number; generation?: number }
  ): RuntimeEvent[]
  latestSequence(runtimeSessionId: string, generation?: number): string
  history(runtimeSessionId: string, options: RuntimeHistoryRead): RuntimeEventHistoryPage
  /** Live subscription for stream push; returns the unsubscribe fn. */
  subscribe(runtimeSessionId: string, cb: (event: RuntimeEvent) => void): () => void
  /** Test/ops introspection: the wire DTOs currently retained. */
  events(): readonly RuntimeEvent[]
}>

export function createSessionEventLog(input: {
  dataDir: string
  scope: Scope
  /** The existing session authority. Required for versioned interactions;
   * legacy opaque events remain readable without inventing that authority. */
  resolveSession?: (runtimeSessionId: string) => RuntimeSession | undefined
  /** Overrides the per-session bound (tests only; production uses the constant). */
  maxPerSession?: number
  /** Overrides the total bound (tests only; production uses the constant). */
  maxTotal?: number
  /** Overrides the size below which the journal is never compacted (tests only). */
  compactMinBytes?: number
  /** No production adapter supplies this yet; absent evidence means unknown only. */
  verifyCallPermissionEligibility?: VerifyCallPermissionEligibility
  /** Requires genuine authenticated source observations; absent fails closed. */
  verifyVisibleSummary?: VisibleSummaryVerifier
}): SessionEventLog {
  const maxPerSession = input.maxPerSession ?? MAX_EVENTS_PER_SESSION
  const maxTotal = input.maxTotal ?? MAX_TOTAL_EVENTS
  const compactMinBytes = input.compactMinBytes ?? COMPACT_MIN_BYTES
  const journal = createJsonlJournal<JournalLine>({
    file: join(input.dataDir, SESSION_EVENTS_FILE),
    format: JOURNAL_FORMAT,
    version: 1,
    label: 'runtime session events',
    decode: decodeJournalLine,
    skipDamagedLines: true,
  })
  // The whole-file store the journal replaced: read while no journal exists, and folded into a new
  // journal by the first append, which then removes it.
  const legacyFile = join(input.dataDir, LEGACY_EVENTS_FILE)
  const legacy = createDurableJsonStore<StoredEvent>({
    file: legacyFile,
    schemaVersion: 1,
    label: 'runtime session events',
  })
  const subscribers = new Map<string, Set<(event: RuntimeEvent) => void>>()

  // Per stored record, kept while the record lives: its JSON (a compaction writes every live record),
  // the bytes its journal line takes (sizes compaction) and its frozen projection (readers share it).
  const recordJson = new WeakMap<StoredEvent, string>()
  const lineBytes = new WeakMap<StoredEvent, number>()
  const projectionOf = new WeakMap<StoredEvent, RuntimeEvent>()
  const jsonOf = (record: StoredEvent): string => {
    let json = recordJson.get(record)
    if (json === undefined) {
      json = JSON.stringify(record)
      recordJson.set(record, json)
    }
    return json
  }
  const bytesOf = (record: StoredEvent): number =>
    lineBytes.get(record) ?? jsonOf(record).length + ADD_LINE_OVERHEAD
  const projectionFor = (stored: StoredEvent): RuntimeEvent => {
    let event = projectionOf.get(stored)
    if (event === undefined) {
      event = deepFreeze(project(stored))
      projectionOf.set(stored, event)
    }
    return event
  }

  type SessionNode = {
    record: StoredEvent
    event: RuntimeEvent
    seq: bigint
    sourceKey: string
    orderPrev?: SessionNode
    orderNext?: SessionNode
    scopePrev?: SessionNode
    scopeNext?: SessionNode
    assistant?: IndexedAssistantEvent
    call?: CallEventFact
    usageInvalid?: boolean
  }

  /** One runtime session's retained records, indexed for append admission and retention. */
  type SessionIndex = {
    nodes: Map<StoredEvent, SessionNode>
    orderHead?: SessionNode
    orderTail?: SessionNode
    latestSeq: Map<number, { value: bigint; text: string; record: StoredEvent }>
    sourceEvents: Map<string, SessionNode[]>
    assistantMessages: AssistantEventIndex
    invalidUsage: Map<number, number>
    calls: CallEventIndex
    /** Append-order projections, built on read and dropped on change. */
    rendered?: RuntimeEvent[]
  }
  /**
   * The log as last read or written. This scope's records are projected once and indexed per
   * runtime session, so an append reads its own session and never passes over the whole scope.
   * Reads are served from it while the journal is unchanged; lines another writer appended (a host
   * composed for another scope shares the file) are applied alone; anything else reads the whole
   * file. The state is changed in place only once a line is durable (or, for a tail, on read; a
   * read that fails discards the state).
   */
  type Snapshot = {
    /** Where the records are: the journal, the legacy whole-file store, or nowhere yet. */
    source: 'journal' | 'legacy' | 'none'
    /** The legacy file's identity (device, inode, size, mtime) when read from it. */
    legacyIdentity?: string
    /** Other scopes' records, in append order (kept for compaction only). */
    others: StoredEvent[]
    /** This scope's records in append order, each with its frozen, shared projection. */
    scoped: Map<StoredEvent, RuntimeEvent>
    /** This scope's records by event id. */
    byId: Map<string, StoredEvent[]>
    /** This scope's records by runtime session. */
    sessions: Map<string, SessionIndex>
    /** This scope's records in append order, for the total bound. */
    scopeHead?: SessionNode
    scopeTail?: SessionNode
    /** What the live records' journal lines take; compaction starts at COMPACT_RATIO times it. */
    liveBytes: number
    /** `scoped` projected to the wire DTO, in order; built on demand and dropped on change. */
    projected?: readonly RuntimeEvent[]
    replayable?: readonly RuntimeEvent[]
  }
  let snapshot: Snapshot | undefined
  /** A compaction waiting for the next turn; append latency stays independent of the rewrite. */
  let compactionTimer: ReturnType<typeof setTimeout> | undefined

  function emptySnapshot(source: Snapshot['source'], legacyIdentity?: string): Snapshot {
    return {
      source,
      ...(legacyIdentity === undefined ? {} : { legacyIdentity }),
      others: [],
      scoped: new Map(),
      byId: new Map(),
      sessions: new Map(),
      liveBytes: 0,
    }
  }

  function sourceEventKey(
    event: Pick<RuntimeEvent, 'generation' | 'source' | 'sourceEventId'>
  ): string {
    return JSON.stringify([
      typeof event.generation,
      event.generation,
      typeof event.source,
      event.source,
      typeof event.sourceEventId,
      event.sourceEventId,
    ])
  }

  function compareSessionNodes(left: SessionNode, right: SessionNode): number {
    if (left.event.generation !== right.event.generation)
      return left.event.generation < right.event.generation ? -1 : 1
    if (left.seq !== right.seq) return left.seq < right.seq ? -1 : 1
    return left.event.eventId.localeCompare(right.event.eventId)
  }

  function linkOrdered(session: SessionIndex, node: SessionNode): void {
    let after = session.orderTail
    while (after && compareSessionNodes(after, node) > 0) after = after.orderPrev
    if (!after) {
      node.orderNext = session.orderHead
      if (session.orderHead) session.orderHead.orderPrev = node
      else session.orderTail = node
      session.orderHead = node
    } else {
      node.orderPrev = after
      node.orderNext = after.orderNext
      if (after.orderNext) after.orderNext.orderPrev = node
      else session.orderTail = node
      after.orderNext = node
    }
  }

  function unlinkOrdered(session: SessionIndex, node: SessionNode): void {
    if (node.orderPrev) node.orderPrev.orderNext = node.orderNext
    else session.orderHead = node.orderNext
    if (node.orderNext) node.orderNext.orderPrev = node.orderPrev
    else session.orderTail = node.orderPrev
  }

  function linkScope(state: Snapshot, node: SessionNode): void {
    node.scopePrev = state.scopeTail
    if (state.scopeTail) state.scopeTail.scopeNext = node
    else state.scopeHead = node
    state.scopeTail = node
  }

  function unlinkScope(state: Snapshot, node: SessionNode): void {
    if (node.scopePrev) node.scopePrev.scopeNext = node.scopeNext
    else state.scopeHead = node.scopeNext
    if (node.scopeNext) node.scopeNext.scopePrev = node.scopePrev
    else state.scopeTail = node.scopePrev
  }

  function recomputeLatestSeq(session: SessionIndex, generation: number): void {
    let latest = 0n
    let text = '0'
    let record: StoredEvent | undefined
    for (const candidate of session.nodes.values()) {
      if (candidate.event.generation !== generation) continue
      if (candidate.seq > latest) {
        latest = candidate.seq
        text = candidate.event.seq
        record = candidate.record
      }
    }
    if (record && latest > 0n) session.latestSeq.set(generation, { value: latest, text, record })
    else session.latestSeq.delete(generation)
  }

  /** Adds one record at the end; this scope's records are projected (and refused) here. */
  function addRecord(state: Snapshot, record: StoredEvent): void {
    state.liveBytes += bytesOf(record)
    if (!sameScope(record.scope, input.scope)) {
      state.others.push(record)
      return
    }
    const event = projectionFor(record)
    const seq = seqOf(event)
    state.scoped.set(record, event)
    const same = state.byId.get(record.eventId)
    if (same) same.push(record)
    else state.byId.set(record.eventId, [record])
    let session = state.sessions.get(record.runtimeSessionId)
    if (!session) {
      session = {
        nodes: new Map(),
        latestSeq: new Map(),
        sourceEvents: new Map(),
        assistantMessages: new Map(),
        invalidUsage: new Map(),
        calls: createCallEventIndex(),
      }
      state.sessions.set(record.runtimeSessionId, session)
    }
    const node: SessionNode = { record, event, seq, sourceKey: sourceEventKey(event) }
    session.nodes.set(record, node)
    linkOrdered(session, node)
    linkScope(state, node)
    const generation = event.generation
    if (seq > 0n) {
      const latest = session.latestSeq.get(generation)
      if (!latest || seq > latest.value)
        session.latestSeq.set(generation, { value: seq, text: event.seq, record })
    }
    let sourceNodes = session.sourceEvents.get(node.sourceKey)
    if (!sourceNodes) {
      sourceNodes = []
      session.sourceEvents.set(node.sourceKey, sourceNodes)
    }
    sourceNodes.push(node)
    const assistant = addAssistantEvent(session.assistantMessages, event)
    if (assistant) node.assistant = assistant
    const call = addCallEvent(session.calls, event)
    if (call) node.call = call
    if (event.kind === 'usage.observed' && decodeUsageEvent(event) === undefined) {
      node.usageInvalid = true
      session.invalidUsage.set(generation, (session.invalidUsage.get(generation) ?? 0) + 1)
    }
    session.rendered = undefined
    state.projected = undefined
    state.replayable = undefined
  }

  function removeSessionNode(
    state: Snapshot,
    runtimeSessionId: string,
    session: SessionIndex,
    node: SessionNode
  ): void {
    unlinkOrdered(session, node)
    unlinkScope(state, node)
    session.nodes.delete(node.record)
    const sourceNodes = session.sourceEvents.get(node.sourceKey)
    if (sourceNodes) {
      const at = sourceNodes.indexOf(node)
      if (at >= 0) sourceNodes.splice(at, 1)
      if (sourceNodes.length === 0) session.sourceEvents.delete(node.sourceKey)
    }
    if (node.assistant) removeAssistantEvent(session.assistantMessages, node.assistant)
    if (node.call) removeCallEvent(session.calls, node.call)
    if (node.usageInvalid) {
      const generation = node.event.generation
      const count = session.invalidUsage.get(generation) ?? 0
      if (count <= 1) session.invalidUsage.delete(generation)
      else session.invalidUsage.set(generation, count - 1)
    }
    const latest = session.latestSeq.get(node.event.generation)
    if (latest?.record === node.record) recomputeLatestSeq(session, node.event.generation)
    session.rendered = undefined
    if (session.nodes.size === 0) state.sessions.delete(runtimeSessionId)
  }

  /** Drops this scope's records with the given ids. */
  function dropScoped(state: Snapshot, ids: ReadonlySet<string>): void {
    let touched = false
    for (const id of ids) {
      for (const record of state.byId.get(id) ?? []) {
        state.liveBytes -= bytesOf(record)
        state.scoped.delete(record)
        const session = state.sessions.get(record.runtimeSessionId)
        const node = session?.nodes.get(record)
        if (session && node) removeSessionNode(state, record.runtimeSessionId, session, node)
        touched = true
      }
      state.byId.delete(id)
    }
    if (touched) {
      state.projected = undefined
      state.replayable = undefined
    }
  }

  /**
   * The lines whose record a later line drops. A journal holds up to COMPACT_RATIO times its live
   * records, so a load that projected and then dropped them took twice as long as it needs to.
   */
  function supersededLines(lines: readonly JournalLine[]): ReadonlySet<JournalLine> {
    const superseded = new Set<JournalLine>()
    const dropped = new Map<string, Scope[]>()
    for (const line of lines.toReversed()) {
      if (dropped.get(line.add.eventId)?.some((scope) => sameScope(scope, line.add.scope)))
        superseded.add(line)
      for (const id of line.drop ?? []) {
        const scopes = dropped.get(id)
        if (scopes) scopes.push(line.add.scope)
        else dropped.set(id, [line.add.scope])
      }
    }
    return superseded
  }

  /** Applies journal lines in order: each drops its scope's evicted records, then adds one. */
  function applyLines(
    state: Snapshot,
    lines: readonly JournalLine[],
    bytes: readonly number[]
  ): Snapshot {
    const superseded = supersededLines(lines)
    lines.forEach((line, index) => {
      const { add, drop } = line
      lineBytes.set(add, bytes[index]!)
      if (drop && drop.length > 0) {
        const evicted = new Set(drop)
        if (sameScope(add.scope, input.scope)) dropScoped(state, evicted)
        else
          state.others = state.others.filter((record) => {
            if (!evicted.has(record.eventId) || !sameScope(record.scope, add.scope)) return true
            state.liveBytes -= bytesOf(record)
            return false
          })
      }
      if (!superseded.has(line)) addRecord(state, add)
    })
    return state
  }

  /** Every live record, in the order a compaction writes them: other scopes' first. */
  const allRecords = (state: Snapshot): StoredEvent[] => [...state.others, ...state.scoped.keys()]

  /** A copy that can be changed while `state` stays as it is. */
  function copyOf(state: Snapshot): Snapshot {
    const copy = emptySnapshot(state.source, state.legacyIdentity)
    for (const record of allRecords(state)) addRecord(copy, record)
    copy.liveBytes = state.liveBytes
    return copy
  }

  /**
   * A damaged line leaves a gap in its session's sequence, and a reader must never take what is
   * left for the whole conversation. Everything before the gap is given up, as retention does with
   * the oldest events, so an approval asked for before it can no longer be answered either. Other
   * scopes' sessions too: a compaction from here drops the line that explains their gap.
   */
  function dropBeforeGaps(state: Snapshot): Snapshot {
    const sessions = Map.groupBy(allRecords(state), ({ scope, runtimeSessionId, generation }) =>
      JSON.stringify([
        scope.accountId,
        scope.workspaceId,
        scope.runtimeNodeId,
        runtimeSessionId,
        generation,
      ])
    )
    const lost = new Set<StoredEvent>()
    for (const records of sessions.values()) {
      const ordered = records.toSorted(compareRetentionOrder)
      const start = ordered.findLastIndex(
        (event, index) => index > 0 && seqOf(event) > seqOf(ordered[index - 1]!) + 1n
      )
      for (const event of ordered.slice(0, Math.max(0, start))) lost.add(event)
    }
    if (lost.size === 0) return state
    const kept = emptySnapshot(state.source)
    for (const record of allRecords(state)) if (!lost.has(record)) addRecord(kept, record)
    return kept
  }

  const projectedOf = (state: Snapshot): readonly RuntimeEvent[] =>
    (state.projected ??= [...state.scoped.values()])

  function legacySnapshot(): Snapshot {
    const stats = statSync(legacyFile, { bigint: true, throwIfNoEntry: false })
    const identity = stats ? `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}` : undefined
    if (snapshot && snapshot.source !== 'journal' && snapshot.legacyIdentity === identity)
      return snapshot
    if (identity === undefined) return emptySnapshot('none')
    const state = emptySnapshot('legacy', identity)
    for (const record of legacy.load().records) addRecord(state, record)
    // The size is unknown until serialized; the first append's compaction computes it.
    state.liveBytes = 0
    return state
  }

  function current(): Snapshot {
    let read = journal.refresh()
    if (read.kind !== 'missing' && read.kind !== 'reload' && snapshot?.source !== 'journal') {
      // Nothing held for the journal (a failed read discarded it): read it whole.
      journal.forget()
      read = journal.refresh()
    }
    try {
      switch (read.kind) {
        case 'unchanged':
          return snapshot!
        case 'tail':
          if (read.lines.length === 0) return snapshot!
          return (snapshot = applyLines(snapshot!, read.lines, read.bytes))
        case 'reload':
          snapshot = applyLines(emptySnapshot('journal'), read.lines, read.bytes)
          return (snapshot = read.skipped ? dropBeforeGaps(snapshot) : snapshot)
        case 'missing':
          return (snapshot = legacySnapshot())
      }
    } catch (error) {
      // A record that does not project is refused on every read, never served stale.
      journal.forget()
      snapshot = undefined
      throw error
    }
  }

  /** Writes every live record into a fresh journal, then removes the legacy file it replaces. */
  function compact(state: Snapshot): void {
    const all = allRecords(state)
    const lines = all.map((record) => `{"add":${jsonOf(record)}}`)
    journal.rewrite(lines)
    let liveBytes = 0
    all.forEach((record, index) => {
      const bytes = lines[index]!.length + 1
      lineBytes.set(record, bytes)
      liveBytes += bytes
    })
    removeLegacyFile(legacyFile)
    state.liveBytes = liveBytes
  }

  const compactionDue = (state: Snapshot): boolean =>
    state.source === 'journal' &&
    journal.size() > compactMinBytes &&
    journal.size() > COMPACT_RATIO * state.liveBytes

  /**
   * Compacts after the append that crossed the bounds has returned, so a rewrite's fsync and
   * rename no longer stalls the event append. The old journal stays whole until the atomic
   * rename; `current` first applies any lines another writer appended in the meantime, and a
   * failure leaves the journal whole for a later append to schedule again.
   */
  function scheduleCompaction(): void {
    if (compactionTimer !== undefined) return
    compactionTimer = setTimeout(() => {
      compactionTimer = undefined
      try {
        const state = current()
        if (compactionDue(state)) compact(state)
      } catch {
        // The journal is still whole and readable; the next append past the bounds schedules again.
      }
    }, 0)
  }

  function latestSeqOf(
    records: readonly RuntimeEvent[],
    runtimeSessionId: string,
    generation?: number
  ): string {
    let latest = 0n
    let latestText = '0'
    for (const event of records) {
      if (event.runtimeSessionId !== runtimeSessionId) continue
      if (generation !== undefined && event.generation !== generation) continue
      const seq = seqOf(event)
      if (seq > latest) {
        latest = seq
        latestText = event.seq
      }
    }
    return latestText
  }

  const EMPTY_ASSISTANT_MESSAGES: AssistantEventIndex = new Map()
  const EMPTY_CALL_EVENTS: CallEventIndex = createCallEventIndex()

  function recordsOf(session: SessionIndex | undefined): readonly RuntimeEvent[] {
    if (!session) return []
    return (session.rendered ??= [...session.nodes.values()].map((node) => node.event))
  }

  const select = (runtimeSessionId: string, generation?: number): RuntimeEvent[] => {
    const selected = recordsOf(current().sessions.get(runtimeSessionId)).filter(
      (event) => generation === undefined || event.generation === generation
    )
    const replayable = assertUsageReplayable(selected)
    assertVisibleSummaryReplay(replayable)
    return replayable
  }

  const all = (): RuntimeEvent[] => {
    const state = current()
    if (!state.replayable) {
      const records = assertUsageReplayable(projectedOf(state))
      assertVisibleSummaryReplay(records)
      state.replayable = records
    }
    return [...state.replayable]
  }

  function appendEvent(
    sessionInput: SessionEventInput,
    provenance?: RuntimeEventProvenance
  ): RuntimeEvent | undefined {
    if (isRuntimeActivityEventKind(sessionInput.kind)) {
      for (const key of ['source', 'confidence', 'classification'] as const) {
        if (sessionInput[key] === undefined)
          throw new TypeError(
            `event.${key}: structured activity requires an explicit producer fact`
          )
      }
    }
    const state = current()
    // Every admission check reads the appended event's own session only.
    const session = state.sessions.get(sessionInput.runtimeSessionId)
    if ((session?.invalidUsage.get(sessionInput.generation) ?? 0) > 0)
      throw new RuntimeEventRecoveryRequiredError()
    const source = sessionInput.source ?? 'host'
    const confidence = sessionInput.confidence ?? 'authoritative'
    validateRuntimeResponseReferences(sessionInput.kind, sessionInput.payload, source)
    const queuePayload = decodeQueueUpdate({
      kind: sessionInput.kind,
      runtimeSessionId: sessionInput.runtimeSessionId,
      generation: sessionInput.generation,
      source,
      confidence,
      payload: sessionInput.payload ?? {},
    })
    const effectiveProvenance = provenance ?? { source }
    let candidate: RuntimeEvent = {
      schemaVersion: 1,
      eventId: randomUUID(),
      runtimeSessionId: sessionInput.runtimeSessionId,
      ...(sessionInput.harnessRunId !== undefined
        ? { harnessRunId: sessionInput.harnessRunId }
        : {}),
      generation: sessionInput.generation,
      // Validate source content before allocating the next cursor, so an
      // exact retry remains a no-op even when this generation is exhausted.
      seq: session?.latestSeq.get(sessionInput.generation)?.text ?? '0',
      occurredAt: sessionInput.occurredAt ?? new Date().toISOString(),
      receivedAt: new Date().toISOString(),
      source,
      sourceEventId: sessionInput.sourceEventId,
      confidence,
      classification: sessionInput.classification ?? 'workspace_metadata',
      kind: sessionInput.kind,
      payload: queuePayload ?? sessionInput.payload ?? {},
    }
    candidate = snapshotInteractionEvent(candidate) ?? candidate
    const interaction = validateInteractionAdmission(candidate, input.scope, input.resolveSession)
    if (interaction) candidate = interaction.event
    if (isVersionedCall(candidate) && sessionInput.classification === undefined)
      throw new TypeError('event.classification: call observations require explicit classification')
    // Validate the complete source contract without charging a new sequence or
    // frame budget to retries. Frame size is checked after allocating the exact
    // sequence for every new event below.
    validateRuntimeEventReplayCandidate(candidate, effectiveProvenance)
    // Validate the original source claim before withholding an opaque private
    // body. Redaction must never hide a versioned contract or a payload bound.
    if (
      !isRuntimeCallEventKind(candidate.kind) &&
      !isRuntimeVisibleSummaryKind(candidate.kind) &&
      !isRuntimeActivityEventKind(candidate.kind) &&
      (candidate.classification === 'credential' || candidate.classification === 'restricted_local')
    )
      candidate = { ...candidate, payload: {} }
    if (isRuntimeActivityEventKind(candidate.kind)) {
      const admission = admitRuntimeActivityEvent(
        candidate,
        effectiveProvenance,
        recordsOf(session),
        sessionInput.occurredAt !== undefined,
        false
      )
      if (admission.duplicate) return undefined
      candidate = admission.event
    }
    const duplicate = session?.sourceEvents.get(sourceEventKey(candidate))?.[0]?.event
    if (duplicate) {
      const identical =
        duplicate.kind === candidate.kind &&
        duplicate.harnessRunId === candidate.harnessRunId &&
        duplicate.confidence === candidate.confidence &&
        duplicate.classification === candidate.classification &&
        (sessionInput.occurredAt === undefined || duplicate.occurredAt === candidate.occurredAt) &&
        canonicalDevCommandJson(duplicate.payload) === canonicalDevCommandJson(candidate.payload)
      if (identical) {
        if (isVersionedCall(candidate)) {
          const replay = snapshotCallEvent(duplicate)
          validateCallEventAdmission(
            replay,
            session?.calls ?? EMPTY_CALL_EVENTS,
            input.verifyCallPermissionEligibility
          )
        }
        return undefined
      }
      throw {
        code: 'idempotency_conflict',
        retryable: false,
        message:
          'a different event already exists under this (session, generation, source, sourceEventId) key',
      }
    }
    if (interaction) validateInteractionCorrelation(candidate, interaction, recordsOf(session))
    if (isRuntimeCallEventKind(candidate.kind) && !isVersionedCall(candidate))
      throw new TypeError(
        'event.payload.schemaVersion: new call records require versioned payloads'
      )
    if (isRuntimeVisibleSummaryKind(candidate.kind))
      assertVisibleSummaryAppend(
        candidate,
        recordsOf(session),
        input.scope,
        input.verifyVisibleSummary
      )
    assertAssistantEventOrder(session?.assistantMessages ?? EMPTY_ASSISTANT_MESSAGES, candidate)
    const nextSequence = BigInt(candidate.seq) + 1n
    if (nextSequence > 18_446_744_073_709_551_615n) {
      throw {
        code: 'invalid_state',
        retryable: false,
        message: 'runtime event sequence exhausted for this generation',
      }
    }
    candidate = { ...candidate, seq: nextSequence.toString() }
    candidate = decodeRuntimeEvent(candidate, effectiveProvenance)
    candidate = snapshotInteractionEvent(candidate) ?? candidate
    if (isRuntimeCallEventKind(candidate.kind)) {
      candidate = snapshotCallEvent(candidate)
      validateCallEventAdmission(
        candidate,
        session?.calls ?? EMPTY_CALL_EVENTS,
        input.verifyCallPermissionEligibility
      )
    }
    if (isRuntimeActivityEventKind(candidate.kind)) Object.freeze(candidate)
    assertRuntimeEventFrameSize(candidate)
    // Size the exact stored event: the allocated sequence can add a digit.
    assertAssistantEventFitsFrame(candidate)
    // Retention: oldest-first per session beyond the per-session bound, then
    // a total bound across the scope so the durable file stays bounded. The
    // total bound drops in append order (records are kept in the order they
    // were appended): sequences are per session, so ordering by them across
    // sessions would drop a newly opened conversation's events, even the one
    // being appended, before an idle conversation's oldest ones.
    if (candidate.runtimeSessionId !== sessionInput.runtimeSessionId)
      throw new TypeError('event.runtimeSessionId: admission changed the runtime session')
    // The ids of this scope's records the bounds evict.
    const drop: string[] = []
    const sessionSize = session?.nodes.size ?? 0
    if (sessionSize + 1 > maxPerSession) {
      const toDrop = sessionSize + 1 - maxPerSession
      let node = session?.orderHead
      for (let count = 0; count < toDrop && node; count += 1, node = node.orderNext)
        drop.push(node.record.eventId)
    }
    const evicted = new Set(drop)
    let excess = state.scoped.size - evicted.size + 1 - maxTotal
    for (let node = state.scopeHead; excess > 0 && node; node = node.scopeNext) {
      if (evicted.has(node.record.eventId)) continue
      drop.push(node.record.eventId)
      excess -= 1
    }
    // Persist one journal line: the new record, plus the ids of this scope's records the bounds
    // evicted. Other scopes' records are untouched (one journal serves the host; scopes never mix).
    const stored: StoredEvent = { ...candidate, scope: input.scope }
    const json = jsonOf(stored)
    const line =
      drop.length > 0 ? `{"add":${json},"drop":${JSON.stringify(drop)}}` : `{"add":${json}}`
    const added: JournalLine = { add: stored, drop }
    // Projected before anything is written, so a record that cannot be read back is never stored.
    projectionFor(stored)
    if (state.source !== 'journal') {
      // The first write: start the journal from everything held, migrating a legacy file. It is
      // built on a copy, so a failed write leaves the state as it was.
      const next = applyLines(copyOf(state), [added], [line.length + 1])
      compact(next)
      next.source = 'journal'
      delete next.legacyIdentity
      snapshot = next
    } else {
      // A streamed delta is superseded by its message, whose durable append flushes every line
      // before it; syncing each token stalled the main thread.
      journal.append(line, { durable: candidate.kind !== 'turn.assistant_delta' })
      applyLines(state, [added], [line.length + 1])
      if (compactionDue(state)) scheduleCompaction()
    }
    for (const cb of subscribers.get(candidate.runtimeSessionId) ?? []) cb(candidate)
    return candidate
  }

  function readEvents(
    runtimeSessionId: string,
    options?: { fromSequence?: string; limit?: number; generation?: number }
  ): RuntimeEvent[] {
    const limit = Math.min(options?.limit ?? EVENT_PAGE_DEFAULT, EVENT_PAGE_MAX)
    const from = BigInt(options?.fromSequence ?? '0')
    return select(runtimeSessionId, options?.generation)
      .filter((event) => seqOf(event) >= from)
      .toSorted(compareRetentionOrder)
      .slice(0, limit)
  }

  return {
    append: appendEvent,
    history: createSessionHistoryReader({
      dataDir: input.dataDir,
      scope: input.scope,
      readAll: all,
    }),
    read: readEvents,
    latestSequence(runtimeSessionId, generation) {
      return latestSeqOf(select(runtimeSessionId, generation), runtimeSessionId, generation)
    },
    subscribe(runtimeSessionId, cb) {
      const set = subscribers.get(runtimeSessionId) ?? new Set()
      set.add(cb)
      subscribers.set(runtimeSessionId, set)
      return () => {
        set.delete(cb)
        if (set.size === 0 && subscribers.get(runtimeSessionId) === set)
          subscribers.delete(runtimeSessionId)
      }
    },
    events: all,
  }
}
