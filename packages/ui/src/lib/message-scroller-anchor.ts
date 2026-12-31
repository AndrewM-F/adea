/**
 * Scroll anchoring for the transcript's "Load earlier" control.
 *
 * Same contract as the shared `captureAnchor`/`restoreAnchor`, with the turn
 * list indexed once per load instead of re-queried and re-measured from the
 * top of the transcript on every restore. A load that lands while the reader
 * is at the end of a 2,000-turn history used to call `querySelectorAll` and
 * `getBoundingClientRect` across every turn before the visible one; locating
 * the anchor by the flow order of the turns turns that into a binary search
 * plus the 8 above / 12 below measured window.
 */

type ScrollAnchor = {
  id: string | undefined
  marks: Map<string, number>
  ends: Map<string, number>
  scrollHeight: number
  known?: ReadonlySet<string>
}

type AnchorEntry = { id: string; element: HTMLElement }

type AnchorTrack = {
  entries: AnchorEntry[]
  byId: Map<string, HTMLElement>
  known: ReadonlySet<string>
}

export type TrackedScrollAnchor = ScrollAnchor & { track: AnchorTrack }

const ANCHOR_ATTRIBUTE = 'data-anchor-id'
const MARKS_ABOVE = 8
const MARKS_BELOW = 12

function scanTrack(scroller: HTMLElement, known?: ReadonlySet<string>): AnchorTrack {
  const ids = known ? undefined : new Set<string>()
  const entries: AnchorEntry[] = []
  const byId = new Map<string, HTMLElement>()
  for (const element of scroller.querySelectorAll<HTMLElement>(`[${ANCHOR_ATTRIBUTE}]`)) {
    const id = element.getAttribute(ANCHOR_ATTRIBUTE)
    if (id === null) continue
    if (known) {
      if (!known.has(id)) continue
    } else ids!.add(id)
    entries.push({ id, element })
    byId.set(id, element)
  }
  return { entries, byId, known: known ?? ids! }
}

/** Rebuild the cached turn list and id lookup after the transcript's structure changes. */
export function refreshAnchorTrack(scroller: HTMLElement, track: AnchorTrack): void {
  const next = scanTrack(scroller, track.known)
  track.entries = next.entries
  track.byId = next.byId
}

function containsKnownAnchor(node: Node, known: ReadonlySet<string>): boolean {
  if (node.nodeType !== 1) return false
  const element = node as Element
  const own = element.getAttribute(ANCHOR_ATTRIBUTE)
  if (own !== null && known.has(own)) return true
  if (element.childElementCount === 0) return false
  for (const anchor of element.querySelectorAll(`[${ANCHOR_ATTRIBUTE}]`)) {
    const id = anchor.getAttribute(ANCHOR_ATTRIBUTE)
    if (id !== null && known.has(id)) return true
  }
  return false
}

/**
 * Whether a mutation batch can have replaced, removed or reordered a turn that
 * was known when the load began. Inserting new (unknown) turns above the view
 * leaves the cached known elements in their order, so the full scan is skipped.
 */
export function anchorTrackChanged(
  track: AnchorTrack,
  records: readonly MutationRecord[]
): boolean {
  for (const record of records) {
    if (record.type !== 'childList') continue
    for (const node of record.addedNodes) if (containsKnownAnchor(node, track.known)) return true
    for (const node of record.removedNodes) {
      if (node.nodeType !== 1) continue
      const element = node as Element
      if (
        element.hasAttribute(ANCHOR_ATTRIBUTE) ||
        element.querySelector(`[${ANCHOR_ATTRIBUTE}]`) !== null
      )
        return true
    }
  }
  return false
}

function captureScrollAnchor(scroller: HTMLElement, track: AnchorTrack): TrackedScrollAnchor {
  const anchor: TrackedScrollAnchor = {
    id: undefined,
    marks: new Map(),
    ends: new Map(),
    scrollHeight: 0,
    known: track.known,
    track,
  }
  captureInto(scroller, anchor)
  return anchor
}

function captureInto(scroller: HTMLElement, anchor: TrackedScrollAnchor): void {
  const box = scroller.getBoundingClientRect()
  const scrollTop = scroller.scrollTop
  const { entries } = anchor.track
  const marks = new Map<string, number>()
  const ends = new Map<string, number>()
  const measured = new Map<number, { top: number; bottom: number }>()
  const measure = (index: number) => {
    let rect = measured.get(index)
    if (!rect) {
      const element = entries[index]!.element
      const bounds = element.getBoundingClientRect()
      rect = { top: bounds.top, bottom: bounds.bottom }
      measured.set(index, rect)
    }
    return rect
  }
  // Turns sit in transcript flow order, so the first one whose bottom crosses
  // the viewport top can be found by binary search instead of measuring every
  // turn above it. Only the measured window around it is kept.
  let low = 0
  let high = entries.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (measure(middle).bottom > box.top) high = middle
    else low = middle + 1
  }
  const firstVisible = low
  let id: string | undefined
  if (firstVisible < entries.length) {
    id = entries[firstVisible]!.id
    const from = Math.max(0, firstVisible - MARKS_ABOVE)
    for (let index = from; index <= firstVisible; index += 1) {
      const entry = entries[index]!
      const rect = measure(index)
      const position = rect.top - box.top + scrollTop
      marks.set(entry.id, position)
      ends.set(entry.id, rect.bottom - box.top + scrollTop)
    }
    const to = Math.min(entries.length, firstVisible + 1 + MARKS_BELOW)
    for (let index = firstVisible + 1; index < to; index += 1) {
      const entry = entries[index]!
      const rect = measure(index)
      const position = rect.top - box.top + scrollTop
      marks.set(entry.id, position)
      ends.set(entry.id, rect.bottom - box.top + scrollTop)
    }
  }
  anchor.id = id
  anchor.marks = marks
  anchor.ends = ends
  anchor.scrollHeight = scroller.scrollHeight
}

/** Start a load: index the turns currently present and mark the reader's place. */
export function beginScrollAnchor(scroller: HTMLElement): TrackedScrollAnchor {
  return captureScrollAnchor(scroller, scanTrack(scroller))
}

function turnInView(
  scroller: HTMLElement,
  anchor: TrackedScrollAnchor
): { id: string; position: number } | undefined {
  const box = scroller.getBoundingClientRect()
  const scrollTop = scroller.scrollTop
  const track = anchor.track
  let refreshed = false
  const elementFor = (id: string): HTMLElement | undefined => {
    let element = track.byId.get(id)
    if (element && scroller.contains(element) && element.getAttribute(ANCHOR_ATTRIBUTE) === id)
      return element
    if (refreshed) return undefined
    refreshed = true
    refreshAnchorTrack(scroller, track)
    element = track.byId.get(id)
    return element && scroller.contains(element) && element.getAttribute(ANCHOR_ATTRIBUTE) === id
      ? element
      : undefined
  }
  let last: { id: string; position: number } | undefined
  for (const id of anchor.marks.keys()) {
    const element = elementFor(id)
    if (!element) continue
    const position = element.getBoundingClientRect().top - box.top + scrollTop
    last = { id, position }
    if ((anchor.ends.get(id) ?? Infinity) > scrollTop) return last
  }
  return last
}

/** Put the reader back after content moved; returns the correction applied, in px. */
export function restoreScrollAnchor(
  scroller: HTMLElement,
  anchor: TrackedScrollAnchor | undefined
): number {
  if (!anchor) return 0
  let correction = 0
  if (anchor.marks.size > 0) {
    const turn = turnInView(scroller, anchor)
    if (turn) correction = turn.position - anchor.marks.get(turn.id)!
  } else if (anchor.id === undefined) {
    correction = scroller.scrollHeight - anchor.scrollHeight
  }
  if (Math.abs(correction) >= 1) scroller.scrollTop += correction
  const next = captureScrollAnchor(scroller, anchor.track)
  if (next.marks.size > 0 || anchor.marks.size === 0) {
    anchor.id = next.id
    anchor.marks = next.marks
    anchor.ends = next.ends
  } else {
    for (const [id, position] of anchor.marks) anchor.marks.set(id, position + correction)
    for (const [id, end] of anchor.ends) anchor.ends.set(id, end + correction)
  }
  anchor.scrollHeight = next.scrollHeight
  return correction
}
