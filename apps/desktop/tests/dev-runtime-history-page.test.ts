import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { RuntimeEvent } from '../../../packages/types/src/dev-runtime'
import type { RuntimeEventHistoryPage } from '../../../packages/types/src/dev-runtime-history'
import { createSessionHistoryReader } from '../shell/src/dev-runtime/harness/history'

const scope = { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' }
const PAGE_BYTES = 192 * 1024
const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })))

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'adea-history-page-'))
  dirs.push(dir)
  return dir
}

let eventId = 0
function event(
  seq: number | string,
  input: {
    runtimeSessionId?: string
    generation?: number
    payload?: unknown
    classification?: RuntimeEvent['classification']
    sourceEventId?: string
  } = {}
): RuntimeEvent {
  eventId += 1
  return {
    schemaVersion: 1,
    eventId: `00000000-0000-4000-8000-${String(eventId).padStart(12, '0')}`,
    runtimeSessionId: input.runtimeSessionId ?? 'session-a',
    generation: input.generation ?? 1,
    seq: String(seq),
    occurredAt: '2026-10-15T00:00:00Z',
    receivedAt: '2026-10-15T00:00:00Z',
    source: 'host',
    sourceEventId: input.sourceEventId ?? `source-${seq}`,
    confidence: 'authoritative',
    classification: input.classification ?? 'workspace_metadata',
    kind: 'turn.user_input',
    payload: input.payload ?? { text: `prompt ${seq}` },
  }
}

function reader(
  events: readonly RuntimeEvent[] | (() => readonly RuntimeEvent[]),
  options: { dataDir?: string; scope?: typeof scope } = {}
) {
  const dataDir = options.dataDir ?? tempDir()
  const readAll = typeof events === 'function' ? events : () => events
  return {
    dataDir,
    read: createSessionHistoryReader({ dataDir, scope: options.scope ?? scope, readAll }),
  }
}

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (error) {
    return (error as { code?: string }).code
  }
  return undefined
}

function encodedItemBytes(page: RuntimeEventHistoryPage): number {
  return page.items.reduce((total, item) => total + Buffer.byteLength(JSON.stringify(item)), 0)
}

describe('dev session history pages', () => {
  test('walks every boundary and cursor with byte-bounded pages and identical replays', () => {
    const events = Array.from({ length: 180 }, (_, index) =>
      event(index + 1, { payload: { text: `${'x'.repeat(15_000)} æ😀${index}` } })
    )
    const { read } = reader(events)
    const first = read('session-a', { generation: 1, limit: 17 })
    expect(first.items.length).toBeGreaterThan(0)
    expect(first.items.length).toBeLessThan(17)
    expect(first.items.at(-1)!.seq).toBe('180')
    expect(first.items[0]!.seq).toBe(String(181 - first.items.length))
    expect(first.beforeSequence).toBe('181')
    expect(first.retainedFromSequence).toBe('1')
    expect(first.retainedThroughSequence).toBe('180')
    expect(first.historyStart).toBe('generation_start')

    const visited: string[] = []
    let cursor: string | undefined
    let pages = 0
    let sawByteBoundedPage = false
    for (let guard = 0; guard < 100; guard += 1) {
      const page: RuntimeEventHistoryPage = read('session-a', {
        generation: 1,
        ...(cursor ? { cursor } : {}),
        limit: 17,
      })
      expect(encodedItemBytes(page)).toBeLessThanOrEqual(PAGE_BYTES)
      if (page.items.length < 17) sawByteBoundedPage = true
      if (cursor) expect(read('session-a', { generation: 1, cursor, limit: 17 })).toEqual(page)
      const sequences = page.items.map((item) => BigInt(item.seq))
      for (let index = 1; index < sequences.length; index += 1)
        expect(sequences[index]).toBe(sequences[index - 1]! + 1n)
      if (sequences.length > 0) expect(sequences.at(-1)).toBe(BigInt(page.beforeSequence) - 1n)
      visited.unshift(...page.items.map((item) => item.seq))
      pages += 1
      cursor = page.nextCursor
      if (!cursor) break
      // Explicit beforeSequence at the same boundary must produce the same page as its cursor.
      const next = read('session-a', {
        generation: 1,
        beforeSequence: page.items[0]!.seq,
        limit: 17,
      })
      expect(next).toEqual(read('session-a', { generation: 1, cursor, limit: 17 }))
    }
    expect(cursor).toBeUndefined()
    expect(sawByteBoundedPage).toBe(true)
    expect(pages).toBeGreaterThan(3)
    expect(visited).toEqual(events.map((entry) => entry.seq))

    // Window boundaries: empty before the first event, single event, and past-high-water refusal.
    const beforeFirst = read('session-a', { generation: 1, beforeSequence: '1', limit: 5 })
    expect(beforeFirst.items).toEqual([])
    expect(beforeFirst.nextCursor).toBeUndefined()
    expect(
      read('session-a', { generation: 1, beforeSequence: '2', limit: 5 }).items.map((e) => e.seq)
    ).toEqual(['1'])
    expect(errorCode(() => read('session-a', { generation: 1, beforeSequence: '182' }))).toBe(
      'resync_required'
    )
    expect(
      read('session-a', { generation: 1, beforeSequence: '86', limit: 5 }).items.at(-1)?.seq
    ).toBe('85')
  })

  test('rejects tampered, foreign-scope/session/generation and changed-query cursors', () => {
    const events = Array.from({ length: 12 }, (_, index) => event(index + 1))
    const { read } = reader(events)
    const page = read('session-a', { generation: 1, limit: 3 })
    const cursor = page.nextCursor!
    expect(page.items.map((e) => e.seq)).toEqual(['10', '11', '12'])
    expect(cursor.length).toBeGreaterThan(0)
    for (const bad of [
      'garbage',
      `${cursor}x`,
      `${cursor.slice(0, -1)}${cursor.endsWith('A') ? 'B' : 'A'}`,
    ])
      expect(errorCode(() => read('session-a', { generation: 1, cursor: bad }))).toBe(
        'invalid_state'
      )

    const foreign = reader(events, { scope: { ...scope, workspaceId: 'workspace-b' } })
    expect(errorCode(() => foreign.read('session-a', { generation: 1, cursor }))).toBe(
      'invalid_state'
    )
    expect(errorCode(() => read('session-b', { generation: 1, cursor }))).toBe('invalid_state')
    expect(errorCode(() => read('session-a', { generation: 2, cursor }))).toBe('invalid_state')
    expect(errorCode(() => read('session-a', { generation: 1, cursor, limit: 4 }))).toBe(
      'invalid_state'
    )
    expect(
      errorCode(() => read('session-a', { generation: 1, cursor, beforeSequence: '10' }))
    ).toBe('invalid_state')
  })

  test('bounds large payloads, omits only oversized items, and follows cursors without gaps', () => {
    const oversized = 'a'.repeat(220_000)
    const multibyteOversized = 'é'.repeat(100_000) // 100k UTF-16 units, 200k UTF-8 bytes.
    const events = [
      event(1, { payload: { text: 'small one' } }),
      event(2, { payload: { text: oversized } }),
      event(3, { payload: { text: 'small two' } }),
      event(4, { payload: { text: multibyteOversized } }),
      ...Array.from({ length: 5 }, (_, index) =>
        event(index + 5, { payload: { text: 'm'.repeat(60_000) } })
      ),
    ]
    const { read } = reader(events)
    const bounded = read('session-a', { generation: 1, beforeSequence: '3', limit: 10 })
    expect(bounded.items.map((item) => item.seq)).toEqual(['1', '2'])
    expect(bounded.items[0]!.payload).toEqual({ text: 'small one' })
    expect(bounded.items[1]!.payload).toEqual({ omitted: 'history_payload_limit' })
    expect(bounded.items[1]!.eventId).toBe(events[1]!.eventId)
    expect(read('session-a', { generation: 1, beforeSequence: '3', limit: 10 })).toEqual(bounded)

    const multibyte = read('session-a', { generation: 1, beforeSequence: '5', limit: 1 })
    expect(multibyte.items.map((item) => item.seq)).toEqual(['4'])
    expect(multibyte.items[0]!.payload).toEqual({ omitted: 'history_payload_limit' })

    // A page of ~60 KiB events holds three (~180 KiB) and the cursor reaches the rest.
    const first = read('session-a', { generation: 1, limit: 500 })
    expect(first.items.map((item) => item.seq)).toEqual(['7', '8', '9'])
    expect(encodedItemBytes(first)).toBeLessThanOrEqual(PAGE_BYTES)
    expect(
      first.items.every((item) => (item.payload as { text: string }).text.length === 60_000)
    ).toBe(true)
    const rest = read('session-a', { generation: 1, cursor: first.nextCursor! })
    // The two oversized items are explicit envelopes, so the rest fits in one bounded page too.
    expect(rest.items.map((item) => item.seq)).toEqual(['1', '2', '3', '4', '5', '6'])
    expect(rest.items.filter((item) => (item.payload as { omitted?: string }).omitted).length).toBe(
      2
    )
    expect(encodedItemBytes(rest)).toBeLessThanOrEqual(PAGE_BYTES)
    expect(rest.nextCursor).toBeUndefined()
  })

  test('scans scope records once and avoids repeated sequence reads in the ordered fast path', () => {
    let seqReads = 0
    let scopeReads = 0
    const events: RuntimeEvent[] = []
    for (let session = 0; session < 5; session += 1) {
      for (let index = 0; index < 1000; index += 1) {
        const base = event(index + 1, {
          runtimeSessionId: `session-${session}`,
          sourceEventId: `session-${session}-${index}`,
        })
        events.push({
          ...base,
          get seq() {
            seqReads += 1
            return base.seq
          },
          get runtimeSessionId() {
            scopeReads += 1
            return base.runtimeSessionId
          },
          get generation() {
            scopeReads += 1
            return base.generation
          },
        } as RuntimeEvent)
      }
    }
    let readAllCalls = 0
    const { read } = reader(() => {
      readAllCalls += 1
      return events
    })
    const page = read('session-0', { generation: 1 })
    expect(page.items.map((item) => item.seq)).toEqual(
      Array.from({ length: 100 }, (_, index) => String(901 + index))
    )
    expect(readAllCalls).toBe(1)
    // The old path sorted and filtered candidates with per-comparison BigInt conversions.
    expect(seqReads).toBeLessThan(3000)
    expect(scopeReads).toBeLessThan(12000)
  })

  test('preserves unsorted readAll fallback, gap refusals past the page limit, and mutable events', () => {
    const ordered = Array.from({ length: 20 }, (_, index) => event(index + 1))
    const shuffled = ordered.toReversed()
    const shuffledReader = reader(shuffled)
    const page = shuffledReader.read('session-a', { generation: 1, limit: 5 })
    expect(page.items.map((item) => item.seq)).toEqual(['16', '17', '18', '19', '20'])
    const next = shuffledReader.read('session-a', {
      generation: 1,
      cursor: page.nextCursor!,
    })
    expect(next.items.map((item) => item.seq)).toEqual(['11', '12', '13', '14', '15'])

    // A gap immediately older than a full page still refuses instead of becoming a boundary.
    const gapped = reader([event(1), event(2), event(4)])
    expect(
      errorCode(() => gapped.read('session-a', { generation: 1, beforeSequence: '5', limit: 2 }))
    ).toBe('resync_required')
    expect(
      errorCode(() => gapped.read('session-a', { generation: 1, beforeSequence: '5', limit: 1 }))
    ).toBe('resync_required')

    // Mutable readAll records are not memoized: a changed payload is visible on the next read.
    const mutable = event(1, { payload: { text: 'before' } })
    const mutableReader = reader([mutable])
    expect(
      (mutableReader.read('session-a', { generation: 1 }).items[0]!.payload as { text: string })
        .text
    ).toBe('before')
    ;(mutable.payload as { text: string }).text = 'after'
    expect(
      (mutableReader.read('session-a', { generation: 1 }).items[0]!.payload as { text: string })
        .text
    ).toBe('after')

    // Retention floor replacement refuses a cursor without returning partial items.
    const retained = [event(5), event(6), event(7)]
    const live = retained.slice()
    const liveReader = reader(() => live)
    const firstPage = liveReader.read('session-a', { generation: 1, limit: 2 })
    live.shift()
    expect(
      errorCode(() =>
        liveReader.read('session-a', { generation: 1, cursor: firstPage.nextCursor! })
      )
    ).toBe('resync_required')
  })
})
