import {
  segmentTurnEntries,
  type ChatTurn,
  type ChatTurnEntry,
  type ChatTurnProjection,
} from './turns'

/**
 * Presentation identity across the retention window.
 *
 * The transcript keeps the newest `CHAT_EVENT_RETENTION_LIMIT` events. A turn,
 * a streamed reply and a column of lines are each named by the id of the first
 * event they were built from, so when that event is evicted the name changes
 * (the prompt goes and the turn is called `lead`; the leading delta of a long
 * reply goes and the block takes the next delta's id) and a keyed list tears
 * the DOM down and builds it again: the reader's selection, focus and open
 * disclosures are lost, once per fragment for a reply that is longer than the
 * window.
 *
 * A key is a name for drawing, not an identity the runtime reported. It is
 * always an id of an event this session has delivered (or `lead`), reused for
 * as long as any event that thing was first built from is still retained, and
 * never invented. The memory holds one string per retained event per level, is
 * updated as events enter and leave the window so it cannot grow past it, and
 * is dropped with the session or generation (a new instance is made for each).
 */

type PresentedEntry = ChatTurnEntry & Readonly<{ key: string }>

type ColumnType = 'activity' | 'call' | 'result' | 'reasoning' | 'method'
export type PresentedColumnEntry = Extract<PresentedEntry, { type: ColumnType }>
export type PresentedStandaloneEntry = Exclude<PresentedEntry, { type: ColumnType }>

export type PresentedSegment =
  | Readonly<{
      type: 'activity'
      id: string
      key: string
      entries: readonly PresentedColumnEntry[]
    }>
  | Readonly<{ type: 'entry'; id: string; key: string; entry: PresentedStandaloneEntry }>

export type PresentedTurn = Readonly<{
  /** The prompt's event id, or `lead`: the runtime-facing name. */
  id: string
  /** The name the DOM is keyed by. */
  key: string
  user?: ChatTurn['user']
  entries: readonly PresentedEntry[]
  segments: readonly PresentedSegment[]
}>

type PresentedProjection = Readonly<{
  turns: readonly PresentedTurn[]
  entryByEventId: ChatTurnProjection['entryByEventId']
}>

export type ChatPresentationIdentity = Readonly<{
  /** Name the projection's turns, segments and entries, remembering the names for the next pass. */
  present: (projection: ChatTurnProjection) => PresentedProjection
}>

/** An event id → the key of the thing it was first built into, for one level. */
class Level {
  #known = new Map<string, string>()
  #used = new Set<string>()
  #updates: Array<{ key: string; eventIds: readonly string[] }> = []
  #removals: string[] = []

  begin() {
    this.#used = new Set()
    this.#updates = []
    this.#removals = []
  }

  /** Whether every key is still free in this pass, so an unchanged turn can be carried. */
  accepts(keys: Iterable<string>): boolean {
    for (const key of keys) if (this.#used.has(key)) return false
    return true
  }

  /** Register the already-named keys of an unchanged turn in this pass. */
  carry(keys: Iterable<string>) {
    for (const key of keys) this.#used.add(key)
  }

  /** The key for a thing built from `eventIds`, which fall under `ownId` when none is known. */
  name(ownId: string, eventIds: readonly string[]): string {
    let key = ownId
    for (const id of eventIds) {
      const known = this.#known.get(id)
      if (known !== undefined) {
        key = known
        break
      }
    }
    // Two things must never share a key in one pass (a block split in two, say):
    // the second falls back to its own id, and then to a suffixed one.
    if (this.#used.has(key)) key = ownId
    for (let n = 2; this.#used.has(key); n += 1) key = `${ownId}#${n}`
    this.#used.add(key)
    this.#updates.push({ key, eventIds })
    return key
  }

  /** Retire event ids of a turn that left or changed; applied after this pass's names are read. */
  remove(eventIds: readonly string[]) {
    for (const id of eventIds) this.#removals.push(id)
  }

  /** Retire only the old ids a changed turn no longer holds. */
  removeMissing(oldIds: readonly string[], newIds: readonly string[]) {
    const keep = new Set(newIds)
    for (const id of oldIds) if (!keep.has(id)) this.#removals.push(id)
  }

  end() {
    for (const id of this.#removals) this.#known.delete(id)
    for (const update of this.#updates)
      for (const id of update.eventIds)
        if (this.#known.get(id) !== update.key) this.#known.set(id, update.key)
    this.#updates = []
    this.#removals = []
  }
}

/** The event ids of every entry, children included, cached by the entry object. */
const entryEventIds = new WeakMap<ChatTurnEntry, readonly string[]>()

function eventIdsOf(entry: ChatTurnEntry): readonly string[] {
  const known = entryEventIds.get(entry)
  if (known !== undefined) return known
  let ids: readonly string[]
  if (entry.type === 'call') ids = [...entry.eventIds, ...entry.children.flatMap(eventIdsOf)]
  else if (
    entry.type === 'text' ||
    entry.type === 'result' ||
    entry.type === 'reasoning' ||
    entry.type === 'method'
  )
    ids = entry.eventIds
  else ids = [entry.id]
  entryEventIds.set(entry, ids)
  return ids
}

function collectEventIds(entries: readonly ChatTurnEntry[], first?: string): string[] {
  const ids: string[] = []
  if (first !== undefined) ids.push(first)
  for (const entry of entries) for (const id of eventIdsOf(entry)) ids.push(id)
  return ids
}

/**
 * Structural equality over the plain data a presented turn is made of.
 * Runtime events are shared by reference across passes (the accumulator keeps
 * the same objects), so most comparisons end on the identity check. Anything
 * that is not a plain object or array (a Map, a byte array, a Date) is equal
 * only to itself, so a reuse is never wrong, at worst missed.
 */
function sameData(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null)
    return false
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1)
      if (!sameData(left[index], right[index])) return false
    return true
  }
  if (Array.isArray(right)) return false
  const prototype = Object.getPrototypeOf(left)
  if (
    prototype !== Object.getPrototypeOf(right) ||
    (prototype !== Object.prototype && prototype !== null)
  )
    return false
  const leftKeys = Object.keys(left)
  if (leftKeys.length !== Object.keys(right).length) return false
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key)) return false
    if (!sameData((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]))
      return false
  }
  return true
}

/**
 * The turn entry each presented entry was last found equal to. An incremental fold
 * (`createChatTurnFold`) hands an unchanged turn's entries back as the same objects, and an
 * entry whose key and source are both unchanged is the kept object without comparing it again.
 */
const presentedFrom = new WeakMap<PresentedEntry, ChatTurnEntry>()

/**
 * The previous pass's object for `key` when it holds exactly the same data,
 * otherwise `next`. A finished turn (and an unchanged segment of the live
 * turn) keeps its object across a streamed delta, so the views bound to it
 * see no change at all.
 */
function reuse<T>(previous: ReadonlyMap<string, T>, key: string, next: T): T {
  const known = previous.get(key)
  return known !== undefined && sameData(known, next) ? known : next
}

type CachedTurn = Readonly<{
  presented: PresentedTurn
  entryKeys: readonly string[]
  segmentKeys: readonly string[]
  turnEventIds: readonly string[]
  entryEventIds: readonly string[]
  segmentEventIds: readonly string[]
}>

export function createChatPresentationIdentity(): ChatPresentationIdentity {
  const turns = new Level()
  const segments = new Level()
  const entries = new Level()
  const previousTurns = new Map<string, PresentedTurn>()
  const previousSegments = new Map<string, PresentedSegment>()
  const previousEntries = new Map<string, PresentedEntry>()
  let cachedTurns = new Map<ChatTurn, CachedTurn>()

  return {
    present(projection) {
      turns.begin()
      segments.begin()
      entries.begin()
      const nextTurns = new Map<ChatTurn, CachedTurn>()
      const claimedEntryKeys = new Set<string>()
      const claimedSegmentKeys = new Set<string>()
      const claimedTurnKeys = new Set<string>()
      const presented = projection.turns.map((turn): PresentedTurn => {
        const cached = cachedTurns.get(turn)
        if (cached !== undefined) {
          const canCarry =
            entries.accepts(cached.entryKeys) &&
            segments.accepts(cached.segmentKeys) &&
            turns.accepts([cached.presented.key])
          if (canCarry) {
            entries.carry(cached.entryKeys)
            segments.carry(cached.segmentKeys)
            turns.carry([cached.presented.key])
            nextTurns.set(turn, cached)
            return cached.presented
          }
        }

        // Each entry is compared once, here; the segment and turn comparisons
        // below then meet the kept entry objects and end on identity checks
        // instead of walking every entry of the window again (twice).
        const keyed = turn.entries.map((entry): PresentedEntry => {
          const key = entries.name(entry.id, eventIdsOf(entry))
          const prior = previousEntries.get(key)
          const kept =
            prior !== undefined && presentedFrom.get(prior) === entry
              ? prior
              : reuse(previousEntries, key, { ...entry, key })
          presentedFrom.set(kept, entry)
          previousEntries.set(key, kept)
          claimedEntryKeys.add(key)
          return kept
        })
        const entryIds = collectEventIds(turn.entries)
        const turnEvents = turn.user !== undefined ? [turn.user.id, ...entryIds] : entryIds
        const key = turns.name(turn.id, turnEvents)
        // The entries carry their keys, so the segments built from them hold the keyed objects.
        const segmentIds: string[] = []
        const laidOut = segmentTurnEntries(keyed).map((segment): PresentedSegment => {
          let built: PresentedSegment
          let ids: readonly string[]
          if (segment.type === 'activity') {
            const column = segment.entries as readonly PresentedColumnEntry[]
            ids = collectEventIds(column)
            built = {
              type: 'activity',
              id: segment.id,
              key: segments.name(segment.id, ids),
              entries: column,
            }
          } else {
            const entry = segment.entry as PresentedStandaloneEntry
            ids = eventIdsOf(entry)
            built = {
              type: 'entry',
              id: segment.id,
              key: segments.name(segment.id, ids),
              entry,
            }
          }
          for (const id of ids) segmentIds.push(id)
          const kept = reuse(previousSegments, built.key, built)
          previousSegments.set(kept.key, kept)
          claimedSegmentKeys.add(kept.key)
          return kept
        })
        const built: PresentedTurn = {
          id: turn.id,
          key,
          ...(turn.user ? { user: turn.user } : {}),
          entries: keyed,
          segments: laidOut,
        }
        const kept = reuse(previousTurns, key, built)
        previousTurns.set(key, kept)
        claimedTurnKeys.add(key)
        nextTurns.set(turn, {
          presented: kept,
          entryKeys: keyed.map((entry) => entry.key),
          segmentKeys: laidOut.map((segment) => segment.key),
          turnEventIds: turnEvents,
          entryEventIds: entryIds,
          segmentEventIds: segmentIds,
        })
        return kept
      })

      const nextByKey = new Map<string, CachedTurn>()
      for (const meta of nextTurns.values()) nextByKey.set(meta.presented.key, meta)
      // Retire the names and reused objects of turns that changed or left the
      // window, then apply the new names read against the previous pass.
      for (const [oldTurn, old] of cachedTurns) {
        if (nextTurns.get(oldTurn) === old) continue
        const replacement = nextByKey.get(old.presented.key)
        if (replacement !== undefined) {
          entries.removeMissing(old.entryEventIds, replacement.entryEventIds)
          segments.removeMissing(old.segmentEventIds, replacement.segmentEventIds)
          turns.removeMissing(old.turnEventIds, replacement.turnEventIds)
        } else {
          entries.remove(old.entryEventIds)
          segments.remove(old.segmentEventIds)
          turns.remove(old.turnEventIds)
        }
        for (const key of old.entryKeys) if (!claimedEntryKeys.has(key)) previousEntries.delete(key)
        for (const key of old.segmentKeys)
          if (!claimedSegmentKeys.has(key)) previousSegments.delete(key)
        if (!claimedTurnKeys.has(old.presented.key)) previousTurns.delete(old.presented.key)
      }
      cachedTurns = nextTurns
      turns.end()
      segments.end()
      entries.end()
      return { turns: presented, entryByEventId: projection.entryByEventId }
    },
  }
}
