// Which sessions wait for the person, and which of those waits the person has already seen.
//
// A session that needs the person (a question, an approval) shows the app's dot on its tab and
// on the header of each of its agent panes. Focusing one of those panes is seeing the wait: the
// dot leaves both places. It comes back only when the session stops waiting and then waits again.
// The sidebar reports the waits (it lists every session); the Dev view on screen marks them seen.
// While Dev view is closed, Home's reads end them.
import { createCurrentSignal } from '../current-signal'

const sameSet = (left: ReadonlySet<string>, right: ReadonlySet<string>) =>
  left.size === right.size && [...left].every((id) => right.has(id))

const [waiting, setWaiting] = createCurrentSignal<ReadonlySet<string>>(new Set<string>(), {
  equals: sameSet,
})
const [seen, setSeen] = createCurrentSignal<ReadonlySet<string>>(new Set<string>(), {
  equals: sameSet,
})

/** The runtime sessions that wait for the person now. A wait that ends forgets it was seen. */
export function reportNeedsYou(sessionIds: Iterable<string>): void {
  const next = new Set(sessionIds)
  setWaiting(next)
  const kept = new Set([...seen()].filter((id) => next.has(id)))
  setSeen(kept)
}

/** The sessions that wait now. Reactive: the notifications read again when a wait begins or ends. */
export const needsYouWaiting = (): ReadonlySet<string> => waiting()

let reporters = 0

/** The sidebar is open and reports the waits; returns what to call when it closes. */
export function openNeedsYouReporter(): () => void {
  reporters += 1
  return () => {
    reporters -= 1
  }
}

/**
 * Sessions that Home read as not waiting. The sidebar closes with Dev view; from then on Home's
 * reads end the waits, or one seen before would hide every later wait of its session from Needs
 * you and the notifications. An open sidebar has the newer word.
 */
export function endNeedsYou(sessionIds: readonly string[]): void {
  if (reporters > 0) return
  const ended = new Set(sessionIds)
  reportNeedsYou([...waiting()].filter((id) => !ended.has(id)))
}

/** The person looked at the session (focused one of its agent panes): its wait drops its dot. */
export function markNeedsYouSeen(sessionId: string | undefined): void {
  if (sessionId === undefined || !waiting().has(sessionId) || seen().has(sessionId)) return
  setSeen(new Set(seen()).add(sessionId))
}

/**
 * Whether the person already looked at this session's wait (focused one of its agent panes).
 * Reactive: Needs you and the notifications drop a wait seen in Dev view, as its dots do.
 */
export function needsYouSeen(sessionId: string): boolean {
  return waiting().has(sessionId) && seen().has(sessionId)
}

/** Whether any of these sessions waits for the person and the person has not looked yet. */
export function needsYouUnseen(sessionIds: readonly string[]): boolean {
  const waits = waiting()
  const looked = seen()
  return sessionIds.some((id) => waits.has(id) && !looked.has(id))
}

/** Tests: forget every wait. */
export function resetNeedsYou(): void {
  setWaiting(new Set<string>())
  setSeen(new Set<string>())
}
