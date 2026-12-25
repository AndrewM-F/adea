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

import { assertAssistantEventFitsFrame, assertAssistantEventOrder } from './assistant-events'
import { admitRuntimeActivityEvent } from './activity-events'
import {
  snapshotInteractionEvent,
  validateInteractionAdmission,
  validateInteractionCorrelation,
} from './interactions'
import {
  snapshotCallEvent,
  validateCallEventAdmission,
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

/** Decoded usage per retained event: they are frozen, and every append and read asks for them all. */
const decodedUsage = new WeakMap<RuntimeEvent, RuntimeEvent>()

function assertUsageReplayable(events: readonly RuntimeEvent[]): RuntimeEvent[] {
  return events.map((event) => {
    if (event.kind !== 'usage.observed') return event
    try {
      let decoded = decodedUsage.get(event)
      if (!decoded) {
        decoded = decodeRuntimeEvent(event, { source: event.source })
        decodedUsage.set(event, decoded)
      }
      return decoded
    } catch {
      // Logical quarantine: preserve the original record and refuse the whole
      // selected generation. Never drop a sequence or fabricate a replacement.
      throw new RuntimeEventRecoveryRequiredError()
    }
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

function sameSourceEvent(
  left: Pick<RuntimeEvent, 'runtimeSessionId' | 'generation' | 'source' | 'sourceEventId'>,
  right: Pick<RuntimeEvent, 'runtimeSessionId' | 'generation' | 'source' | 'sourceEventId'>
): boolean {
  return (
    left.runtimeSessionId === right.runtimeSessionId &&
    left.generation === right.generation &&
    left.source === right.source &&
    left.sourceEventId === right.sourceEventId
  )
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

  /** One runtime session's records in this scope, in append order, with their projections. */
  type SessionIndex = { records: StoredEvent[]; events: RuntimeEvent[] }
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
    /** What the live records' journal lines take; compaction starts at COMPACT_RATIO times it. */
    liveBytes: number
    /** `scoped` projected to the wire DTO, in order; built on demand and dropped on change. */
    projected?: readonly RuntimeEvent[]
    replayable?: readonly RuntimeEvent[]
  }
  let snapshot: Snapshot | undefined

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

  const NO_EVENTS: readonly RuntimeEvent[] = []
  const sessionEventsOf = (state: Snapshot, runtimeSessionId: string): readonly RuntimeEvent[] =>
    state.sessions.get(runtimeSessionId)?.events ?? NO_EVENTS

  /** Adds one record at the end; this scope's records are projected (and refused) here. */
  function addRecord(state: Snapshot, record: StoredEvent): void {
    state.liveBytes += bytesOf(record)
    if (!sameScope(record.scope, input.scope)) {
      state.others.push(record)
      return
    }
    const event = projectionFor(record)
    state.scoped.set(record, event)
    const same = state.byId.get(record.eventId)
    if (same) same.push(record)
    else state.byId.set(record.eventId, [record])
    let session = state.sessions.get(record.runtimeSessionId)
    if (!session) {
      session = { records: [], events: [] }
      state.sessions.set(record.runtimeSessionId, session)
    }
    session.records.push(record)
    session.events.push(event)
    state.projected = undefined
    state.replayable = undefined
  }

  /** Drops this scope's records with the given ids. */
  function dropScoped(state: Snapshot, ids: ReadonlySet<string>): void {
    const touched = new Set<string>()
    for (const id of ids) {
      for (const record of state.byId.get(id) ?? []) {
        state.liveBytes -= bytesOf(record)
        state.scoped.delete(record)
        touched.add(record.runtimeSessionId)
      }
      state.byId.delete(id)
    }
    for (const runtimeSessionId of touched) {
      const session = state.sessions.get(runtimeSessionId)!
      const keep = session.records.map((record) => !ids.has(record.eventId))
      session.records = session.records.filter((_, index) => keep[index])
      session.events = session.events.filter((_, index) => keep[index])
      if (session.records.length === 0) state.sessions.delete(runtimeSessionId)
    }
    if (touched.size > 0) {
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

  const select = (runtimeSessionId: string, generation?: number): RuntimeEvent[] => {
    const selected = sessionEventsOf(current(), runtimeSessionId).filter(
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
    // Every admission check reads the appended event's own session only, so it is given that
    // session's records (in append order) instead of the whole scope.
    const records = sessionEventsOf(state, sessionInput.runtimeSessionId)
    assertUsageReplayable(records.filter((event) => event.generation === sessionInput.generation))
    validateRuntimeResponseReferences(
      sessionInput.kind,
      sessionInput.payload,
      sessionInput.source ?? 'host'
    )
    const source = sessionInput.source ?? 'host'
    const confidence = sessionInput.confidence ?? 'authoritative'
    const queuePayload = decodeQueueUpdate({
      kind: sessionInput.kind,
      runtimeSessionId: sessionInput.runtimeSessionId,
      generation: sessionInput.generation,
      source,
      confidence,
      payload: sessionInput.payload ?? {},
    })
    validateRuntimeResponseReferences(sessionInput.kind, sessionInput.payload, source)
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
      seq: latestSeqOf(records, sessionInput.runtimeSessionId, sessionInput.generation),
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
        records,
        sessionInput.occurredAt !== undefined,
        false
      )
      if (admission.duplicate) return undefined
      candidate = admission.event
    }
    const duplicate = records.find((event) => sameSourceEvent(event, candidate))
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
          validateCallEventAdmission(replay, records, input.verifyCallPermissionEligibility)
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
    if (interaction) validateInteractionCorrelation(candidate, interaction, records)
    if (isRuntimeCallEventKind(candidate.kind) && !isVersionedCall(candidate))
      throw new TypeError(
        'event.payload.schemaVersion: new call records require versioned payloads'
      )
    assertVisibleSummaryAppend(candidate, records, input.scope, input.verifyVisibleSummary)
    assertAssistantEventOrder(records, candidate)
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
      validateCallEventAdmission(candidate, records, input.verifyCallPermissionEligibility)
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
    if (records.length + 1 > maxPerSession) {
      for (const event of records
        .toSorted(compareRetentionOrder)
        .slice(0, records.length + 1 - maxPerSession))
        drop.push(event.eventId)
    }
    const evicted = new Set(drop)
    let excess = state.scoped.size - evicted.size + 1 - maxTotal
    for (const event of state.scoped.values()) {
      if (excess <= 0) break
      if (evicted.has(event.eventId)) continue
      drop.push(event.eventId)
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
      if (journal.size() > compactMinBytes && journal.size() > COMPACT_RATIO * state.liveBytes) {
        try {
          compact(state)
        } catch {
          // The event is appended and durable; the journal is still whole and the next append
          // compacts again. Failing here would report a stored event as refused.
        }
      }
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
