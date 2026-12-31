import { describe, expect, test } from 'bun:test'

import {
  advanceDiagnosticsTail,
  DIAGNOSTICS_SHOWN,
  type DiagnosticsTail,
} from '../src/browser/diagnostics-tail'

function host(total: number, pageSize = 500) {
  const rows = Array.from({ length: total }, (_, index) => ({
    id: `diag-${index + 1}`,
  }))
  const cursors: (string | undefined)[] = []
  return {
    cursors,
    read: async (cursor: string | undefined) => {
      cursors.push(cursor)
      const offset = cursor ? Number(cursor) : 0
      const items = rows.slice(offset, offset + pageSize)
      return {
        items,
        ...(offset + pageSize < rows.length ? { nextCursor: String(offset + pageSize) } : {}),
      }
    },
  }
}

describe('console tool diagnostics tail', () => {
  test('a short ring is shown whole', async () => {
    const fake = host(3)
    expect((await advanceDiagnosticsTail(undefined, fake.read)).items.map((row) => row.id)).toEqual(
      ['diag-1', 'diag-2', 'diag-3']
    )
    expect(fake.cursors).toEqual([undefined])
  })

  test('a long ring shows its newest rows, not its oldest', async () => {
    const fake = host(1800)
    const { items: rows } = await advanceDiagnosticsTail(undefined, fake.read)
    expect(rows).toHaveLength(DIAGNOSTICS_SHOWN)
    expect(rows.at(-1)?.id).toBe('diag-1800')
    expect(rows[0]?.id).toBe(`diag-${1800 - DIAGNOSTICS_SHOWN + 1}`)
    expect(fake.cursors).toEqual([undefined, '500', '1000', '1500'])
  })

  test('the read is bounded even if the host keeps handing out cursors', async () => {
    let reads = 0
    const { items: rows } = await advanceDiagnosticsTail(undefined, async () => {
      reads += 1
      return { items: [{ id: `diag-${reads}` }], nextCursor: String(reads) }
    })
    expect(reads).toBe(5)
    expect(rows).toHaveLength(5)
  })

  test('a refused read shows what was read so far', async () => {
    expect((await advanceDiagnosticsTail(undefined, async () => undefined)).items).toEqual([])
  })
})

/**
 * A lane's ring as the shell keeps it (apps/desktop/shell/src/dev-runtime/browser/diagnostics.ts):
 * ids count up for every row, the oldest rows go first once the ring is full, and a cursor is the
 * position to start from in the rows the ring holds now.
 */
function ring(initial: number, capacity = 2000) {
  let ordinal = 0
  const entries: Array<{ id: string }> = []
  const reads: string[] = []
  const append = (count: number) => {
    for (let index = 0; index < count; index += 1) {
      ordinal += 1
      entries.push({ id: `diag-${ordinal}` })
      if (entries.length > capacity) entries.splice(0, entries.length - capacity)
    }
  }
  append(initial)
  return {
    reads,
    append,
    read: async (cursor: string | undefined) => {
      reads.push(cursor ?? 'start')
      const offset = cursor ? Number.parseInt(cursor, 10) || 0 : 0
      if (offset >= entries.length) return { items: [] }
      const items = entries.slice(offset, offset + 500)
      return offset + 500 < entries.length ? { items, nextCursor: String(offset + 500) } : { items }
    },
  }
}

const idsOf = (tail: DiagnosticsTail<{ id: string }>) => tail.items.map((row) => row.id)

describe('console tool diagnostics tail, kept between reads', () => {
  test('a later read takes only the rows the host added, from the newest row taken', async () => {
    const lane = ring(1800)
    const first = await advanceDiagnosticsTail(undefined, lane.read)
    expect(first.taken).toBe(1800)
    expect(idsOf(first).at(-1)).toBe('diag-1800')
    expect(idsOf(first)).toHaveLength(DIAGNOSTICS_SHOWN)

    lane.reads.length = 0
    lane.append(3)
    const second = await advanceDiagnosticsTail(first, lane.read)
    // One read, starting at the newest row taken: that row comes back first, then the three new ones.
    expect(lane.reads).toEqual(['1799'])
    expect(second.taken).toBe(1803)
    expect(idsOf(second)).toHaveLength(DIAGNOSTICS_SHOWN)
    expect(idsOf(second).slice(-3)).toEqual(['diag-1801', 'diag-1802', 'diag-1803'])
  })

  test('an idle ring costs one row, and the rows the pane holds keep their objects', async () => {
    const lane = ring(300)
    const first = await advanceDiagnosticsTail(undefined, lane.read)
    lane.reads.length = 0
    const second = await advanceDiagnosticsTail(first, lane.read)
    expect(lane.reads).toEqual(['299'])
    expect(second.taken).toBe(300)
    expect(second.items).toHaveLength(first.items.length)
    expect(second.items.every((row, index) => row === first.items[index])).toBe(true)
  })

  test('an idle read returns the held tail without copying or scanning its rows', async () => {
    const lane = ring(300)
    const first = await advanceDiagnosticsTail(undefined, lane.read)
    let itemReads = 0
    const held = new Proxy(first.items, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) itemReads += 1
        return Reflect.get(target, property, receiver)
      },
    })
    const previous: DiagnosticsTail<{ id: string }> = { ...first, items: held }
    lane.reads.length = 0
    const second = await advanceDiagnosticsTail(previous, lane.read)
    expect(lane.reads).toEqual(['299'])
    // Same tail and row array: downstream rows need no reconciliation. Reading the newest row
    // (one slot) is enough to place the cursor; the other 199 rows are not touched.
    expect(second).toBe(previous)
    expect(second.items).toBe(held)
    expect(itemReads).toBeLessThanOrEqual(1)
  })

  test('rows past one page are taken across pages without losing the place', async () => {
    const lane = ring(300)
    const first = await advanceDiagnosticsTail(undefined, lane.read)
    lane.append(1200)
    lane.reads.length = 0
    const second = await advanceDiagnosticsTail(first, lane.read)
    // Each page starts at the newest row taken, so the place carries from one page to the next.
    expect(lane.reads).toEqual(['299', '798', '1297'])
    expect(second.taken).toBe(1500)
    expect(idsOf(second).at(-1)).toBe('diag-1500')
    expect(idsOf(second)[0]).toBe('diag-1301')
  })

  test('a ring that dropped rows the pane had taken is read again from its start', async () => {
    const lane = ring(2000)
    const first = await advanceDiagnosticsTail(undefined, lane.read)
    // Five rows are added to a full ring: its oldest five go, so the position the pane holds
    // (1999) now names another row. The newest row taken does not come back there.
    lane.append(5)
    lane.reads.length = 0
    const second = await advanceDiagnosticsTail(first, lane.read)
    expect(lane.reads).toEqual(['1999', 'start', '500', '1000', '1500'])
    // `taken` counts positions in the ring as it is now, which holds 2000 rows again.
    expect(second.taken).toBe(2000)
    expect(idsOf(second).at(-1)).toBe('diag-2005')
    expect(idsOf(second)[0]).toBe(`diag-${2005 - DIAGNOSTICS_SHOWN + 1}`)
  })

  test('a lane whose ring was replaced is read from its start', async () => {
    const lane = ring(1800)
    const first = await advanceDiagnosticsTail(undefined, lane.read)
    const replaced = ring(3)
    lane.reads.length = 0
    const second = await advanceDiagnosticsTail(first, replaced.read)
    expect(replaced.reads).toEqual(['1799', 'start'])
    expect(idsOf(second)).toEqual(['diag-1', 'diag-2', 'diag-3'])
    expect(second.taken).toBe(3)
  })

  test('a refused read keeps what the pane holds', async () => {
    const lane = ring(40)
    const first = await advanceDiagnosticsTail(undefined, lane.read)
    const refused = await advanceDiagnosticsTail(first, async () => undefined)
    expect(refused).toEqual(first)
  })
})

/** A host ring that names itself; `rebuild` starts a new ring whose ids and positions restart. */
function epochHost(total: number) {
  let epoch = 'ring-1'
  let rows = Array.from({ length: total }, (_, index) => ({
    id: `diag-${index + 1}`,
    message: 'old',
  }))
  const cursors: (string | undefined)[] = []
  return {
    cursors,
    rebuild(count: number) {
      epoch = `ring-${Number(epoch.slice(5)) + 1}`
      rows = Array.from({ length: count }, (_, index) => ({
        id: `diag-${index + 1}`,
        message: 'new',
      }))
    },
    append(count: number) {
      const start = rows.length
      for (let index = 0; index < count; index += 1)
        rows.push({ id: `diag-${start + index + 1}`, message: 'new' })
    },
    read: async (cursor: string | undefined) => {
      cursors.push(cursor)
      const offset = cursor ? Number(cursor) : 0
      const items = rows.slice(offset, offset + 500)
      return {
        items,
        epoch,
        ...(offset + 500 < rows.length ? { nextCursor: String(offset + 500) } : {}),
      }
    },
  }
}

describe('console tool diagnostics tail across host ring rebuilds (adea#366)', () => {
  test('the tail keeps the epoch of the ring it read', async () => {
    const fake = epochHost(3)
    const tail = await advanceDiagnosticsTail(undefined, fake.read)
    expect(tail.epoch).toBe('ring-1')
    fake.append(2)
    const next = await advanceDiagnosticsTail(tail, fake.read)
    expect(next.epoch).toBe('ring-1')
    expect(next.items.map((row) => row.id)).toEqual([
      'diag-1',
      'diag-2',
      'diag-3',
      'diag-4',
      'diag-5',
    ])
  })

  test('a ring built again with the newest row id at the same position is read from its start', async () => {
    const fake = epochHost(3)
    const tail = await advanceDiagnosticsTail(undefined, fake.read)
    // Same lane, same generation: the rebuilt ring reuses diag-1..diag-4, so diag-3 comes back at
    // position 2 and only the epoch says it is another row.
    fake.rebuild(4)
    fake.cursors.length = 0
    const next = await advanceDiagnosticsTail(tail, fake.read)
    expect(fake.cursors).toEqual(['2', undefined])
    expect(next.epoch).toBe('ring-2')
    expect(next.taken).toBe(4)
    expect(next.items.every((row) => row.message === 'new')).toBe(true)
  })

  test('a ring rebuilt between the pages of a full read is read again from its start', async () => {
    const fake = epochHost(800)
    let rebuilt = false
    const read = async (cursor: string | undefined) => {
      const page = await fake.read(cursor)
      if (!rebuilt) {
        rebuilt = true
        fake.rebuild(2)
      }
      return page
    }
    const tail = await advanceDiagnosticsTail(undefined, read)
    expect(tail.epoch).toBe('ring-2')
    expect(tail.items.map((row) => row.id)).toEqual(['diag-1', 'diag-2'])
    expect(tail.items.every((row) => row.message === 'new')).toBe(true)
  })

  test('a host that names no ring keeps the position check alone', async () => {
    const fake = host(3)
    const tail = await advanceDiagnosticsTail(undefined, fake.read)
    expect(tail.epoch).toBeUndefined()
    fake.cursors.length = 0
    await advanceDiagnosticsTail(tail, fake.read)
    expect(fake.cursors).toEqual(['2'])
  })
})
