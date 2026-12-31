import { describe, expect, test } from 'bun:test'
import { captureAnchor, restoreAnchor } from '@adea-ai/ui/components/composites/message-scroller'
import {
  anchorTrackChanged,
  beginScrollAnchor,
  refreshAnchorTrack,
  restoreScrollAnchor,
  type TrackedScrollAnchor,
} from '../src/lib/message-scroller-anchor'

type Stats = {
  rectReads: number
  scrollerQueries: number
  returned: number
}

const createStats = (): Stats => ({ rectReads: 0, scrollerQueries: 0, returned: 0 })

class FakeRow {
  nodeType = 1 as const
  top: number
  height: number
  id: string | null
  scroller: FakeScroller
  stats: Stats
  childElementCount = 0

  constructor(
    scroller: FakeScroller,
    stats: Stats,
    id: string | null,
    top: number,
    height: number
  ) {
    this.scroller = scroller
    this.stats = stats
    this.id = id
    this.top = top
    this.height = height
  }

  getAttribute(name: string): string | null {
    return name === 'data-anchor-id' ? this.id : null
  }

  hasAttribute(name: string): boolean {
    return name === 'data-anchor-id' && this.id !== null
  }

  querySelectorAll(selector: string): FakeRow[] {
    return selector === '[data-anchor-id]' && this.id !== null ? [this] : []
  }

  querySelector(selector: string): FakeRow | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  getBoundingClientRect(): DOMRect {
    this.stats.rectReads += 1
    const top = this.top - this.scroller.scrollTopValue + this.scroller.boxTop
    return {
      top,
      bottom: top + this.height,
      left: 0,
      right: 800,
      width: 800,
      height: this.height,
      x: 0,
      y: top,
      toJSON() {
        return this
      },
    } as DOMRect
  }
}

class FakeScroller {
  rows: FakeRow[] = []
  boxTop = 0
  clientHeight = 600
  scrollTopValue = 0
  stats: Stats

  constructor(stats: Stats) {
    this.stats = stats
  }

  get scrollHeight(): number {
    return this.rows.reduce((max, row) => Math.max(max, row.top + row.height), 0)
  }

  get scrollTop(): number {
    return this.scrollTopValue
  }

  set scrollTop(value: number) {
    const max = Math.max(0, this.scrollHeight - this.clientHeight)
    this.scrollTopValue = Math.min(Math.max(0, value), max)
  }

  getBoundingClientRect(): DOMRect {
    this.stats.rectReads += 1
    return {
      top: this.boxTop,
      bottom: this.boxTop + this.clientHeight,
      left: 0,
      right: 800,
      width: 800,
      height: this.clientHeight,
      x: 0,
      y: this.boxTop,
      toJSON() {
        return this
      },
    } as DOMRect
  }

  contains(node: unknown): boolean {
    return this.rows.includes(node as FakeRow)
  }

  querySelectorAll(selector: string): FakeRow[] {
    if (selector === '[data-anchor-id]') {
      this.stats.scrollerQueries += 1
      const result = this.rows.filter((row) => row.hasAttribute('data-anchor-id'))
      this.stats.returned += result.length
      return result
    }
    return []
  }

  querySelector(selector: string): FakeRow | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function buildScroller(stats: Stats, count: number): FakeScroller {
  const scroller = new FakeScroller(stats)
  let top = 0
  for (let index = 0; index < count; index += 1) {
    const height = 40 + ((index * 7) % 120)
    scroller.rows.push(new FakeRow(scroller, stats, `turn-${index}`, top, height))
    top += height
  }
  return scroller
}

function knownIds(scroller: FakeScroller): Set<string> {
  const ids = new Set<string>()
  for (const row of scroller.rows) if (row.id !== null) ids.add(row.id)
  return ids
}

function snapshot(anchor: {
  id: string | undefined
  marks: Map<string, number>
  ends: Map<string, number>
  scrollHeight: number
}) {
  return {
    id: anchor.id,
    marks: [...anchor.marks],
    ends: [...anchor.ends],
    scrollHeight: anchor.scrollHeight,
  }
}

function insertAbove(
  scroller: FakeScroller,
  stats: Stats,
  count: number,
  prefix: string
): FakeRow[] {
  const inserted: FakeRow[] = []
  let height = 0
  for (let index = 0; index < count; index += 1) {
    const row = new FakeRow(scroller, stats, `${prefix}-${index}`, height, 80)
    height += 80
    inserted.push(row)
  }
  for (const row of scroller.rows) row.top += height
  scroller.rows.unshift(...inserted)
  return inserted
}

function compareRestore(
  scroller: FakeScroller,
  upstreamAnchor: ReturnType<typeof captureAnchor>,
  ourAnchor: TrackedScrollAnchor
) {
  const scrollBefore = scroller.scrollTop
  const upstreamCorrection = restoreAnchor(scroller, upstreamAnchor)
  const upstreamScrollTop = scroller.scrollTop
  const upstreamState = snapshot(upstreamAnchor)

  scroller.scrollTop = scrollBefore
  const ourCorrection = restoreScrollAnchor(scroller, ourAnchor)
  const ourScrollTop = scroller.scrollTop
  const ourState = snapshot(ourAnchor)

  expect(ourCorrection).toBe(upstreamCorrection)
  expect(ourScrollTop).toBe(upstreamScrollTop)
  expect(ourState).toEqual(upstreamState)
  return { correction: ourCorrection, scrollTop: ourScrollTop }
}

describe('indexed scroll anchor', () => {
  test('captures and restores the shared contract across inserts, reader scroll and late resizes', () => {
    const stats = createStats()
    const scroller = buildScroller(stats, 240)
    scroller.scrollTop = 3200

    const upstream = captureAnchor(scroller as unknown as HTMLElement, knownIds(scroller))
    const ours = beginScrollAnchor(scroller as unknown as HTMLElement)
    expect(snapshot(ours)).toEqual(snapshot(upstream))

    // Older turns insert above the reader; no replacement, so the cached list stays valid.
    const inserted = insertAbove(scroller, stats, 30, 'older')
    const insertRecords = [
      { type: 'childList', addedNodes: inserted, removedNodes: [] },
    ] as unknown as MutationRecord[]
    expect(anchorTrackChanged(ours.track, insertRecords)).toBe(false)
    const afterInsert = compareRestore(scroller, upstream, ours)
    expect(afterInsert.correction).toBeGreaterThan(0)

    // Reader scrolls during the load; restore re-takes marks on the turn they came to.
    scroller.scrollTop -= 700
    compareRestore(scroller, upstream, ours)

    // Late-sizing content above the viewport moves the marked turns.
    const visibleIndex = scroller.rows.findIndex(
      (row) => row.getBoundingClientRect().bottom > scroller.boxTop
    )
    const grown = scroller.rows[Math.max(0, visibleIndex - 1)]!
    const growth = 55
    grown.height += growth
    for (const row of scroller.rows.slice(scroller.rows.indexOf(grown) + 1)) row.top += growth
    compareRestore(scroller, upstream, ours)

    // Another insert of unknown anchors still leaves the cached turns untouched.
    insertAbove(scroller, stats, 2, 'more')
    compareRestore(scroller, upstream, ours)
  })

  test('refreshes when a known turn is replaced, and the fallback tracks scroll height without anchors', () => {
    const stats = createStats()
    const scroller = buildScroller(stats, 40)
    scroller.scrollTop = 800
    const upstream = captureAnchor(scroller as unknown as HTMLElement, knownIds(scroller))
    const ours = beginScrollAnchor(scroller as unknown as HTMLElement)

    const replacedIndex = scroller.rows.findIndex(
      (row) => row.getBoundingClientRect().bottom > scroller.boxTop
    )
    const replaced = scroller.rows[replacedIndex]!
    const replacement = new FakeRow(
      scroller,
      stats,
      replaced.id,
      replaced.top,
      replaced.height + 20
    )
    for (const row of scroller.rows.slice(replacedIndex + 1)) row.top += 20
    scroller.rows[replacedIndex] = replacement
    const records = [
      { type: 'childList', addedNodes: [replacement], removedNodes: [replaced] },
    ] as unknown as MutationRecord[]
    expect(anchorTrackChanged(ours.track, records)).toBe(true)
    refreshAnchorTrack(scroller as unknown as HTMLElement, ours.track)
    compareRestore(scroller, upstream, ours)

    // Without anchor ids, restoring follows the change in scroll height.
    const plainStats = createStats()
    const plain = new FakeScroller(plainStats)
    for (let index = 0; index < 20; index += 1) {
      plain.rows.push(new FakeRow(plain, plainStats, null, index * 100, 100))
    }
    plain.scrollTop = 0
    const plainUpstream = captureAnchor(plain as unknown as HTMLElement, knownIds(plain))
    const plainOurs = beginScrollAnchor(plain as unknown as HTMLElement)
    expect(snapshot(plainOurs)).toEqual(snapshot(plainUpstream))
    plain.rows.push(new FakeRow(plain, plainStats, null, 2000, 300))
    compareRestore(plain, plainUpstream, plainOurs)
  })

  test('stays O(log turns) per restore on a 2,000-turn transcript', () => {
    const stats = createStats()
    const scroller = buildScroller(stats, 2000)
    scroller.scrollTop = 50_000

    const anchor = beginScrollAnchor(scroller as unknown as HTMLElement)
    const queriesAfterBegin = stats.scrollerQueries
    const readsAfterBegin = stats.rectReads
    expect(queriesAfterBegin).toBe(1)
    expect(readsAfterBegin).toBeLessThan(64)

    const restores = 30
    for (let step = 0; step < restores; step += 1) {
      // Unknown older turns keep landing above while the reader is mid-history.
      insertAbove(scroller, stats, 1, `unknown-${step}`)
      if (step % 3 === 1) scroller.scrollTop += 120
      if (step % 5 === 2) {
        const visible = scroller.rows.find(
          (row) => row.top + row.height > scroller.scrollTopValue + scroller.boxTop
        )!
        visible.height += 30
        for (const row of scroller.rows.slice(scroller.rows.indexOf(visible) + 1)) row.top += 30
      }
      restoreScrollAnchor(scroller as unknown as HTMLElement, anchor)
    }

    expect(stats.scrollerQueries).toBe(1)
    const perRestoreCap = Math.ceil(Math.log2(2000)) + 12 + 21
    expect(stats.rectReads - readsAfterBegin).toBeLessThanOrEqual(restores * perRestoreCap)
    // A full-layout scan would read every turn on every restore.
    expect(stats.rectReads).toBeLessThan(2000)
  })
})
