import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import type { RuntimeEvent, Scope } from '../../../../../../packages/types/src/dev-runtime'
import type { RuntimeEventHistoryPage } from '../../../../../../packages/types/src/dev-runtime-history'
import { createDurableJsonStore } from '../host-store'
import { transcriptEvent } from './transcript-content'

export type RuntimeHistoryRead = Readonly<{
  generation: number
  beforeSequence?: string
  cursor?: string
  limit?: number
}>
const PAGE_BYTES = 192 * 1024
type Cursor = {
  version: 1
  scope: Scope
  session: string
  generation: number
  before: string
  floor: string
  floorId: string
  through: string
  limit: number
}
function refuse(code: 'invalid_state' | 'resync_required'): never {
  throw {
    code,
    retryable: code === 'resync_required',
    message:
      code === 'resync_required'
        ? 'Transcript retention changed; attach a fresh event window.'
        : 'Invalid transcript history cursor or bounds.',
  }
}
const uint64 = /^(?:0|[1-9]\d{0,19})$/
function validSequence(value: unknown): value is string {
  return (
    typeof value === 'string' && uint64.test(value) && BigInt(value) <= 18_446_744_073_709_551_615n
  )
}
const canonicalSequence = /^(?:0|[1-9]\d*)$/
function compareCanonicalSequences(left: string, right: string): number {
  if (left.length !== right.length) return left.length < right.length ? -1 : 1
  return left < right ? -1 : left > right ? 1 : 0
}
function lowerBoundBySequence(records: readonly RuntimeEvent[], seq: string): number {
  let low = 0
  let high = records.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (compareCanonicalSequences(records[middle]!.seq, seq) < 0) low = middle + 1
    else high = middle
  }
  return low
}
function deeplyFrozen(value: unknown, seen = new WeakSet<object>()): boolean {
  if (value === null || typeof value !== 'object') return true
  if (!Object.isFrozen(value)) return false
  if (seen.has(value)) return true
  seen.add(value)
  for (const child of Object.values(value)) if (!deeplyFrozen(child, seen)) return false
  return true
}
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

export function createSessionHistoryReader(input: {
  dataDir: string
  scope: Scope
  readAll: () => readonly RuntimeEvent[]
}) {
  const scopeKey = JSON.stringify([
    input.scope.accountId,
    input.scope.workspaceId,
    input.scope.runtimeNodeId,
  ])
  const keys = createDurableJsonStore<{ key: string }>({
    file: join(
      input.dataDir,
      'dev-runtime',
      'harness',
      `history-cursor-${createHash('sha256').update(scopeKey).digest('hex')}.json`
    ),
    schemaVersion: 1,
    label: 'transcript cursor key',
  })
  // Read (or made) once: every page signs its cursors, and the key never changes once written.
  let loadedKey: string | undefined
  const key = () => {
    if (loadedKey !== undefined) return loadedKey
    const records = keys.load().records
    if (records.length === 1 && /^[a-f0-9]{64}$/.test(records[0]!.key))
      return (loadedKey = records[0]!.key)
    if (records.length > 0) refuse('resync_required')
    const generated = randomBytes(32).toString('hex')
    keys.save([{ key: generated }])
    return (loadedKey = generated)
  }
  const sign = (payload: string) => createHmac('sha256', key()).update(payload).digest('base64url')
  const encode = (cursor: Cursor) => {
    const payload = Buffer.from(JSON.stringify(cursor)).toString('base64url')
    return `${payload}.${sign(payload)}`
  }
  function decode(token: string): Cursor {
    if (token.length > 2048 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token))
      refuse('invalid_state')
    const [payload, signature] = token.split('.') as [string, string]
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(payload))))
      refuse('invalid_state')
    try {
      return JSON.parse(Buffer.from(payload, 'base64url').toString()) as Cursor
    } catch {
      return refuse('invalid_state')
    }
  }
  // Event-log projections are deeply frozen and shared across reads; caching their bounded page
  // form and byte cost keeps repeated pages from re-filtering and re-serializing the same payload.
  const pageEvents = new WeakMap<RuntimeEvent, { event: RuntimeEvent; cost: number }>()
  const pageEvent = (event: RuntimeEvent): { event: RuntimeEvent; cost: number } => {
    const cached = pageEvents.get(event)
    if (cached !== undefined) return cached
    const projected = transcriptEvent(event)
    const json = JSON.stringify(projected)
    // UTF-8 bytes are never fewer than the string's UTF-16 length, so an over-limit JSON string
    // need not be scanned again; its page cost is the small bounded replacement's size.
    const size = json.length > PAGE_BYTES ? json.length : Buffer.byteLength(json)
    let entry: { event: RuntimeEvent; cost: number }
    if (size > PAGE_BYTES) {
      const bounded = { ...projected, payload: { omitted: 'history_payload_limit' } }
      entry = { event: bounded, cost: Buffer.byteLength(JSON.stringify(bounded)) }
    } else {
      entry = { event: projected, cost: size }
    }
    if (deeplyFrozen(event)) {
      deepFreeze(entry.event)
      pageEvents.set(event, entry)
    }
    return entry
  }
  return (runtimeSessionId: string, options: RuntimeHistoryRead): RuntimeEventHistoryPage => {
    if (
      !Number.isSafeInteger(options.generation) ||
      options.generation < 0 ||
      (options.limit !== undefined &&
        (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 500)) ||
      (options.beforeSequence !== undefined && !validSequence(options.beforeSequence))
    )
      refuse('invalid_state')
    const matched: RuntimeEvent[] = []
    let ordered = true
    let previousSequence: string | undefined
    for (const event of input.readAll()) {
      if (event.runtimeSessionId !== runtimeSessionId || event.generation !== options.generation)
        continue
      matched.push(event)
      if (!ordered) continue
      const seq = event.seq
      if (!canonicalSequence.test(seq)) {
        ordered = false
        continue
      }
      if (previousSequence !== undefined && compareCanonicalSequences(previousSequence, seq) >= 0) {
        ordered = false
        continue
      }
      previousSequence = seq
    }
    // The event log yields a session's records in sequence order. Arbitrary readAll inputs keep
    // the exact historical sort, including duplicate or non-canonical sequence strings.
    const records = ordered
      ? matched
      : matched.toSorted((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1))
    const first = records[0]
    const last = records.at(-1)
    let cursor: Cursor
    if (options.cursor !== undefined) {
      cursor = decode(options.cursor)
      if (
        cursor.version !== 1 ||
        cursor.scope.accountId !== input.scope.accountId ||
        cursor.scope.workspaceId !== input.scope.workspaceId ||
        cursor.scope.runtimeNodeId !== input.scope.runtimeNodeId ||
        cursor.session !== runtimeSessionId ||
        cursor.generation !== options.generation ||
        options.beforeSequence !== undefined ||
        (options.limit !== undefined && cursor.limit !== options.limit)
      )
        refuse('invalid_state')
      if (!first || first.seq !== cursor.floor || first.eventId !== cursor.floorId)
        refuse('resync_required')
    } else {
      const before = options.beforeSequence ?? (last ? (BigInt(last.seq) + 1n).toString() : '1')
      if (last && BigInt(before) > BigInt(last.seq) + 1n) refuse('resync_required')
      cursor = {
        version: 1,
        scope: input.scope,
        session: runtimeSessionId,
        generation: options.generation,
        before,
        floor: first?.seq ?? '0',
        floorId: first?.eventId ?? '',
        through: last?.seq ?? '0',
        limit: options.limit ?? 100,
      }
    }
    const selected: RuntimeEvent[] = []
    let bytes = 0
    let expected = BigInt(cursor.before) - 1n
    if (ordered && canonicalSequence.test(cursor.before) && canonicalSequence.test(cursor.floor)) {
      const start = lowerBoundBySequence(records, cursor.floor)
      const end = lowerBoundBySequence(records, cursor.before)
      for (let index = end - 1; index >= start; index -= 1) {
        const event = records[index]!
        if (BigInt(event.seq) !== expected) refuse('resync_required')
        if (selected.length >= cursor.limit) break
        const entry = pageEvent(event)
        if (bytes + entry.cost > PAGE_BYTES) break
        selected.push(entry.event)
        bytes += entry.cost
        expected -= 1n
      }
      selected.reverse()
    } else {
      const candidates = records.filter(
        (event) =>
          BigInt(event.seq) < BigInt(cursor.before) && BigInt(event.seq) >= BigInt(cursor.floor)
      )
      for (const event of candidates.toReversed()) {
        if (BigInt(event.seq) !== expected) refuse('resync_required')
        const projected = transcriptEvent(event)
        const json = JSON.stringify(projected)
        const size = json.length > PAGE_BYTES ? json.length : Buffer.byteLength(json)
        const bounded =
          size > PAGE_BYTES
            ? { ...projected, payload: { omitted: 'history_payload_limit' } }
            : projected
        const cost = size > PAGE_BYTES ? Buffer.byteLength(JSON.stringify(bounded)) : size
        if (selected.length >= cursor.limit || bytes + cost > PAGE_BYTES) break
        selected.unshift(bounded)
        bytes += cost
        expected -= 1n
      }
    }
    if (first && BigInt(cursor.before) > BigInt(first.seq) && selected.length === 0)
      refuse('resync_required')
    const oldest = selected[0]
    return {
      runtimeSessionId,
      generation: options.generation,
      beforeSequence: cursor.before,
      retainedFromSequence: first ? cursor.floor : null,
      retainedThroughSequence: first ? cursor.through : null,
      historyStart: !first
        ? 'unavailable'
        : cursor.floor === '1'
          ? 'generation_start'
          : 'retention_boundary',
      items: selected,
      ...(oldest && BigInt(oldest.seq) > BigInt(cursor.floor)
        ? { nextCursor: encode({ ...cursor, before: oldest.seq }) }
        : {}),
    }
  }
}
