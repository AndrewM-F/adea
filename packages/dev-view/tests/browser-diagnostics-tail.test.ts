import { describe, expect, test } from 'bun:test'

import { DIAGNOSTICS_SHOWN, readDiagnosticsTail } from '../src/browser/diagnostics-tail'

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
    expect((await readDiagnosticsTail(fake.read)).map((row) => row.id)).toEqual([
      'diag-1',
      'diag-2',
      'diag-3',
    ])
    expect(fake.cursors).toEqual([undefined])
  })

  test('a long ring shows its newest rows, not its oldest', async () => {
    const fake = host(1800)
    const rows = await readDiagnosticsTail(fake.read)
    expect(rows).toHaveLength(DIAGNOSTICS_SHOWN)
    expect(rows.at(-1)?.id).toBe('diag-1800')
    expect(rows[0]?.id).toBe(`diag-${1800 - DIAGNOSTICS_SHOWN + 1}`)
    expect(fake.cursors).toEqual([undefined, '500', '1000', '1500'])
  })

  test('the read is bounded even if the host keeps handing out cursors', async () => {
    let reads = 0
    const rows = await readDiagnosticsTail(async () => {
      reads += 1
      return { items: [{ id: `diag-${reads}` }], nextCursor: String(reads) }
    })
    expect(reads).toBe(5)
    expect(rows).toHaveLength(5)
  })

  test('a refused read shows what was read so far', async () => {
    expect(await readDiagnosticsTail(async () => undefined)).toEqual([])
  })
})
