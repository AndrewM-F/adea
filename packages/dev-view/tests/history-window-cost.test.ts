// The History pane rebuilds its prompt list and its search from the whole
// retained window on every streamed frame and every keystroke. Each event's
// text is redacted once, not once per rebuild, so a rebuild costs a pass over
// the window instead of a redaction of every retained reply.
import { expect, test } from 'bun:test'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import {
  redactSearchText,
  searchConversationHistory,
} from '../src/chat/search/conversation-search-model'
import { buildAllSessionsView } from '../src/history/all-sessions-model'
import type { AllSessionsScan } from '../src/history/all-sessions-scan'
import { buildHistoryTurns } from '../src/history/turns-model'
import { cpuBoundMs } from '../../types/tests/support/cpu-time'

const KINDS = [
  'turn.user_input',
  'turn.assistant_message',
  'tool.requested',
  'tool.completed',
  'turn.result',
]

function windowOf(session: string, count: number): RuntimeEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    schemaVersion: 1,
    eventId: `${session}-event-${index}`,
    runtimeSessionId: session,
    generation: 1,
    seq: String(index + 1),
    occurredAt: new Date(1_700_000_000_000 + index * 1_000).toISOString(),
    receivedAt: new Date(1_700_000_000_000 + index * 1_000).toISOString(),
    source: 'host',
    sourceEventId: `source-${index}`,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind: KINDS[index % KINDS.length]!,
    payload: { text: `word ${index} `.repeat(400), name: 'bash' },
  })) as RuntimeEvent[]
}

// The cost of the work itself, not the time a loaded runner keeps the process waiting for a CPU.
const elapsed = cpuBoundMs

const CALLS = 500
const ROUNDS = 7

/** The cheapest of ROUNDS readings of CALLS redactions: the one least disturbed by the scheduler. */
function redactionCost(text: string): number {
  let cheapest = Infinity
  for (let round = 0; round < ROUNDS; round += 1) {
    cheapest = Math.min(
      cheapest,
      elapsed(() => {
        for (let index = 0; index < CALLS; index += 1) redactSearchText(text)
      })
    )
  }
  return cheapest
}

// The preview keeps the first 240 characters of a reply. Stopping there leaves only the redaction
// passes over the reply (native regex scans), so 500 calls on a 60,000-character reply cost about
// ten times as much as 500 on a text just past the limit. Walking the whole reply to cut the preview
// reads 30 to 50 times, and splitting it into an array first about 100 times, so the bound is 20.
// Both sides are read in the same run, so a loaded runner slows them alike; a bound in milliseconds
// read 240 ms against 100 allowed on a loaded runner (test-suite job 18643027692).
test('a preview is cut from the start of a long text, not from the whole text', () => {
  const long = 'word '.repeat(12_000)
  const short = 'word '.repeat(49)
  expect(redactSearchText(long)).toBe('word '.repeat(48))
  expect(redactSearchText(short)).toBe('word '.repeat(48))
  expect(redactSearchText('a\u0007b\u007fc', 2)).toBe('ab')
  // Warms both paths so neither side pays for compilation.
  redactionCost(short)
  redactionCost(long)
  const longCost = redactionCost(long)
  const shortCost = redactionCost(short)
  expect(longCost).toBeLessThan(shortCost * 20)
})

test('a preview still redacts matches that cross its cutoff', () => {
  const prefix = 'a '.repeat(119)
  const tail = ' '.repeat(100)
  expect(redactSearchText(prefix + 'secret-unitFixture1234' + tail)).toBe(prefix + '[s')
  // A home path keeps its place; the account name crossing the cutoff never shows.
  expect(redactSearchText(prefix + 'C:\\Users\\unit-fixture' + tail)).toBe(prefix + '~ ')
  expect(redactSearchText(prefix + '/home/unit-fixture' + tail)).toBe(prefix + '~ ')
  const bearer = prefix + 'Bearer' + tail + 'unitFixture1234'
  expect(redactSearchText(bearer, 260)).toBe(prefix + 'Bearer [secret redacte')
})

test('rebuilding the prompt list of an unchanged window does not redact it again', () => {
  const events = windowOf('session-1', 1_000)
  const first = buildHistoryTurns(events)
  expect(first).toHaveLength(200)
  expect(first[0]!.prompt.startsWith('word 995 word 995')).toBe(true)
  expect(
    elapsed(() => {
      for (let index = 0; index < 20; index += 1) buildHistoryTurns(events)
    })
  ).toBeLessThan(150)
})

test('searching an unchanged window again reuses its rows', () => {
  const events = new Map([['session-1', windowOf('session-1', 1_000)]])
  const search = (query: string) =>
    searchConversationHistory({ sessions: [], runs: [], events, query, matchOn: 'preview' })
  const first = search('word 99')
  expect(first.totalMatches).toBeGreaterThan(0)
  // The same event yields the same row object, so keyed lists keep its DOM.
  expect(search('word 99').items[0]).toBe(first.items[0])
  expect(
    elapsed(() => {
      for (let index = 0; index < 20; index += 1) search(`word ${index}`)
    })
  ).toBeLessThan(150)
})

test('a repeated search over unchanged windows scans only their boundaries and no sequences', () => {
  const SESSIONS = 20
  const EVENTS = 200
  const REPEATS = 10
  let indexReads = 0
  let seqReads = 0
  const events = new Map(
    Array.from({ length: SESSIONS }, (_, sessionIndex) => {
      const id = `s-${sessionIndex}`
      const counted = windowOf(id, EVENTS).map(
        (event) =>
          new Proxy(event, {
            get(target, property, receiver) {
              if (property === 'seq') seqReads += 1
              return Reflect.get(target, property, receiver)
            },
          }) as RuntimeEvent
      )
      const source = new Proxy(counted, {
        get(target, property, receiver) {
          if (typeof property === 'string' && /^(0|[1-9][0-9]*)$/.test(property)) indexReads += 1
          return Reflect.get(target, property, receiver)
        },
      })
      return [id, source] as const
    })
  )
  const input = {
    sessions: [],
    runs: [],
    events,
    query: 'word 9',
    matchOn: 'preview' as const,
  }
  const first = searchConversationHistory(input)
  expect(first.totalMatches).toBeGreaterThan(0)
  expect(searchConversationHistory(input).items[0]).toBe(first.items[0])
  indexReads = 0
  seqReads = 0
  for (let call = 0; call < REPEATS; call += 1)
    searchConversationHistory({
      ...input,
      query: `word ${call}`,
      matchOn: call % 2 === 0 ? 'all' : 'preview',
    })
  expect(seqReads).toBe(0)
  // A repeat search checks each kept window's endpoints; it never rescans its events.
  expect(indexReads).toBeLessThanOrEqual(SESSIONS * REPEATS * 2)
})

test('All sessions over twenty full windows rebuilds within a frame budget', () => {
  const scan = {
    sessions: [],
    runs: [],
    events: new Map(
      Array.from({ length: 20 }, (_, index) => [`s-${index}`, windowOf(`s-${index}`, 1_000)])
    ),
    searched: 20,
    partial: false,
    scannedAt: 0,
  } as unknown as AllSessionsScan
  buildAllSessionsView(scan, 'word 5', 50)
  buildAllSessionsView(scan, '', 50)
  expect(elapsed(() => buildAllSessionsView(scan, 'word 5', 50))).toBeLessThan(120)
  expect(elapsed(() => buildAllSessionsView(scan, '', 50))).toBeLessThan(120)
})

const previewsOf = (view: ReturnType<typeof buildAllSessionsView>) =>
  Object.fromEntries(
    view.groups.map((group) => [group.runtimeSessionId, group.rows.map((row) => row.preview)])
  )

function countingWindow(
  events: RuntimeEvent[],
  reads: { array: number; event: number }
): readonly RuntimeEvent[] {
  const proxied = events.map(
    (event) =>
      new Proxy(event, {
        get(target, prop, receiver) {
          reads.event += 1
          return Reflect.get(target, prop, receiver)
        },
      })
  )
  return new Proxy(proxied, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && (prop === 'length' || /^\d+$/.test(prop))) reads.array += 1
      return Reflect.get(target, prop, receiver)
    },
  })
}

test('repeating an all-sessions search does not re-read unchanged windows', () => {
  const reads = { array: 0, event: 0 }
  const windows = Array.from({ length: 4 }, (_, index) =>
    countingWindow(windowOf(`s${index}`, 100), reads)
  )
  const scan = {
    sessions: [],
    runs: [],
    events: new Map(windows.map((window, index) => [`s${index}`, window])),
    searched: 4,
    partial: false,
    scannedAt: 0,
  } as unknown as AllSessionsScan
  const first = buildAllSessionsView(scan, 'word 5', 50)
  expect(first.total).toBeGreaterThan(0)
  reads.array = 0
  reads.event = 0
  const second = buildAllSessionsView(scan, 'word 5', 50)
  expect(previewsOf(second)).toEqual(previewsOf(first))
  expect(reads).toEqual({ array: 0, event: 0 })
})

test('a live override re-searches only the changed session window', () => {
  const reads = Array.from({ length: 4 }, () => ({ array: 0, event: 0 }))
  const windows = Array.from({ length: 4 }, (_, index) =>
    countingWindow(windowOf(`s${index}`, 100), reads[index]!)
  )
  const scan = {
    sessions: [],
    runs: [],
    events: new Map(windows.map((window, index) => [`s${index}`, window])),
    searched: 4,
    partial: false,
    scannedAt: 0,
  } as unknown as AllSessionsScan
  const overrideReads = { array: 0, event: 0 }
  const live = countingWindow(windowOf('s0', 100), overrideReads)
  buildAllSessionsView(scan, 'word 5', 50, new Map([['s0', live]]))
  for (const counter of [...reads, overrideReads]) {
    counter.array = 0
    counter.event = 0
  }
  const nextLive = countingWindow(windowOf('s0', 100), overrideReads)
  buildAllSessionsView(scan, 'word 5', 50, new Map([['s0', nextLive]]))
  // Neither the unchanged scan windows nor the old override window is read.
  expect(reads).toEqual(Array.from({ length: 4 }, () => ({ array: 0, event: 0 })))
  // Only one 100-event window is scanned, rather than all four and the override.
  expect(overrideReads.event).toBeGreaterThan(0)
  expect(overrideReads.event).toBeLessThan(2_000)
})
