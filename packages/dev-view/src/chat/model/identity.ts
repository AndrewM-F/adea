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
 * rebuilt from the current window on every pass so it cannot grow past it, and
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
  #known: ReadonlyMap<string, string> = new Map()
  #next = new Map<string, string>()
  #used = new Set<string>()

  begin() {
    this.#next = new Map()
    this.#used = new Set()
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
    for (const id of eventIds) this.#next.set(id, key)
    return key
  }

  end() {
    this.#known = this.#next
  }
}

/** A call's ids, children included, by entry: a reused turn hands the same entries back. */
const callEventIds = new WeakMap<ChatTurnEntry, readonly string[]>()

function eventIdsOf(entry: ChatTurnEntry): readonly string[] {
  if (entry.type === 'call') {
    let ids = callEventIds.get(entry)
    if (ids === undefined) {
      ids = [...entry.eventIds, ...entry.children.flatMap(eventIdsOf)]
      callEventIds.set(entry, ids)
    }
    return ids
  }
  return entry.type === 'text' ||
    entry.type === 'result' ||
    entry.type === 'reasoning' ||
    entry.type === 'method'
    ? entry.eventIds
    : [entry.id]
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

export function createChatPresentationIdentity(): ChatPresentationIdentity {
  const turns = new Level()
  const segments = new Level()
  const entries = new Level()
  let previousTurns: ReadonlyMap<string, PresentedTurn> = new Map()
  let previousSegments: ReadonlyMap<string, PresentedSegment> = new Map()
  let previousEntries: ReadonlyMap<string, PresentedEntry> = new Map()

  return {
    present(projection) {
      turns.begin()
      segments.begin()
      entries.begin()
      const nextTurns = new Map<string, PresentedTurn>()
      const nextSegments = new Map<string, PresentedSegment>()
      const nextEntries = new Map<string, PresentedEntry>()
      const presented = projection.turns.map((turn): PresentedTurn => {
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
          nextEntries.set(key, kept)
          return kept
        })
        const turnEvents = [...(turn.user ? [turn.user.id] : []), ...keyed.flatMap(eventIdsOf)]
        const key = turns.name(turn.id, turnEvents)
        // The entries carry their keys, so the segments built from them hold the keyed objects.
        const laidOut = segmentTurnEntries(keyed).map((segment): PresentedSegment => {
          let built: PresentedSegment
          if (segment.type === 'activity') {
            const column = segment.entries as readonly PresentedColumnEntry[]
            built = {
              type: 'activity',
              id: segment.id,
              key: segments.name(segment.id, column.flatMap(eventIdsOf)),
              entries: column,
            }
          } else {
            const entry = segment.entry as PresentedStandaloneEntry
            built = {
              type: 'entry',
              id: segment.id,
              key: segments.name(segment.id, eventIdsOf(entry)),
              entry,
            }
          }
          const kept = reuse(previousSegments, built.key, built)
          nextSegments.set(kept.key, kept)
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
        nextTurns.set(key, kept)
        return kept
      })
      turns.end()
      segments.end()
      entries.end()
      // Only this pass's objects are remembered, so the memory never outgrows the window.
      previousTurns = nextTurns
      previousSegments = nextSegments
      previousEntries = nextEntries
      return { turns: presented, entryByEventId: projection.entryByEventId }
    },
  }
}
