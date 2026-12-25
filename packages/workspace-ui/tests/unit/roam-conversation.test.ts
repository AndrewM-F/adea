import { expect, test } from 'bun:test'
import { decodeRuntimeEvent } from '@adea-ai/types/dev-runtime-wire'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import type {
  RoamConversationEvent,
  RoamConversationOps,
  RoamEntry,
  RoamLive,
} from '@adea-ai/types/roam/conversation'
import { RoamError } from '@adea-ai/types/roam/core'

import { createRoamTranscript, textPieces } from '../../src/roam/conversation-events'
import {
  applyRoamEvent,
  createRoamConversationStore,
  type RoamConversationState,
} from '../../src/roam/conversation-store'
import { runFailure } from '../../src/roam/session-words'
import { fakeRoam, settle } from './roam-fake'

const target = { session: 's1', conversation: '1' }
const at = Date.parse('2026-12-24T10:00:00Z')
const me = { kind: 'person' as const, id: 'p', name: 'Sam' }
const said = (id: number, text: string): RoamEntry => ({
  id,
  at: at + id,
  type: 'input',
  author: me,
  text,
  images: [],
  mentions: [],
})
const answered = (id: number, text: string, more: object = {}): RoamEntry => ({
  id,
  at: at + id,
  type: 'answer',
  parts: [{ type: 'text', text }],
  stop: 'stop',
  model: 'm',
  ...more,
})
const quiet: RoamLive = { working: false, parts: [], tools: [], compactions: [] }
const rest = {
  live: quiet,
  queue: [],
  figures: { spent: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } },
  may: { send: true, stop: true, compact: true },
  returned: [],
}
const snapshot = (entries: RoamEntry[], before?: number): RoamConversationEvent => ({
  type: 'snapshot',
  entries,
  ...(before === undefined ? {} : { before }),
  ...rest,
})
const opening: RoamConversationState = { status: 'opening', entries: [], older: 'idle' }
const after = (...events: RoamConversationEvent[]) => events.reduce(applyRoamEvent, opening)
const ids = (state: RoamConversationState) => state.entries.map(({ id }) => id)

const callId = (event: RuntimeEvent) => (event.payload as { callId?: string }).callId

test('a snapshot after a reconnect neither doubles nor loses an entry', () => {
  const held = after(snapshot([said(5, 'a'), answered(6, 'b')], 5))
  const joined = applyRoamEvent(held, snapshot([answered(6, 'b'), said(7, 'c')], 6))
  expect(ids(joined)).toEqual([5, 6, 7])
  expect(joined.before).toBe(5)
  // Entries 7 to 19 were never seen: what is held cannot stay.
  const apart = applyRoamEvent(joined, snapshot([said(20, 'd')], 20))
  expect(ids(apart)).toEqual([20])
  expect(apart.before).toBe(20)
  // Another conversation's past, or a restored older state: the snapshot is the truth.
  expect(ids(applyRoamEvent(held, snapshot([said(2, 'x')])))).toEqual([2])
})

test('a repeated change adds nothing, and appended text lands in its part', () => {
  const live: RoamLive = {
    working: true,
    parts: [
      { type: 'thinking', text: 'hm' },
      { type: 'text', text: 'He' },
    ],
    tools: [{ call: 'c', name: 'bash', status: 'running', output: 'a' }],
    compactions: [],
  }
  const state = after(
    snapshot([said(1, 'a')]),
    { type: 'change', entries: [answered(2, 'b')], live },
    {
      type: 'change',
      entries: [answered(2, 'b')],
      append: [
        { part: 1, text: 'llo' },
        { call: 'c', text: 'b' },
      ],
    },
    { type: 'waiting' }
  )
  expect(ids(state)).toEqual([1, 2])
  expect(state.live?.parts[1]).toEqual({ type: 'text', text: 'Hello' })
  expect(state.live?.tools[0]?.output).toBe('ab')
  expect(live.parts[1]).toEqual({ type: 'text', text: 'He' })
  expect(state.status).toBe('waiting')
})

test('older pages join, a page of a replaced conversation is dropped, and an end can be reopened', async () => {
  const pages: ((page: unknown) => void)[] = []
  const fake = fakeRoam<RoamConversationOps>({
    'conversation.entries': () => new Promise((resolve) => pages.push(resolve)),
  })
  const store = createRoamConversationStore({ roam: fake.roam, target, onChange: () => {} })
  const watch = fake.watches[0]!
  watch.handlers.onEvent(snapshot([said(50, 'x')], 50))
  watch.handlers.onWaiting?.()
  expect(store.state()).toMatchObject({ status: 'waiting', before: 50 })
  watch.handlers.onEvent({ type: 'change' })
  expect(store.state().status).toBe('live')
  const first = store.loadOlder()
  void store.loadOlder()
  expect(pages).toHaveLength(1)
  pages[0]!({ entries: [said(40, 'w'), said(41, 'v')], before: 40 })
  await first
  expect(ids(store.state())).toEqual([40, 41, 50])
  expect(store.state().before).toBe(40)
  const late = store.loadOlder()
  watch.handlers.onEvent(snapshot([said(90, 'y')], 90))
  pages[1]!({ entries: [said(30, 'u')] })
  await late
  expect(ids(store.state())).toEqual([90])
  expect(store.state().before).toBe(90)
  fake.end('conversation.watch', new RoamError('unavailable'))
  expect(store.state().status).toBe('ended')
  store.reopen()
  await settle()
  expect(fake.live('conversation.watch').length).toBeGreaterThan(0)
  expect(fake.made.filter(({ op }) => op === 'conversation.send')).toEqual([])
  store.dispose()
})

test('a conversation says so while Roam is away, and is live again with the next event', () => {
  const fake = fakeRoam<RoamConversationOps>({})
  const store = createRoamConversationStore({ roam: fake.roam, target, onChange: () => {} })
  const { handlers } = fake.watches[0]!
  handlers.onEvent(snapshot([said(50, 'x')], 50))
  handlers.onWaiting?.()
  expect(store.state().status).toBe('waiting')
  expect(ids(store.state())).toEqual([50])
  handlers.onEvent(snapshot([said(50, 'x')], 50))
  expect(store.state().status).toBe('live')
  store.dispose()
})

const decoded = (events: readonly RuntimeEvent[]) => {
  for (const event of events) decodeRuntimeEvent(event, { source: event.source })
  expect(new Set(events.map(({ eventId }) => eventId)).size).toBe(events.length)
  return events
}

const resultOf = (stop: 'aborted' | 'error') =>
  decoded(
    createRoamTranscript(target)({
      entries: [said(1, 'go'), { ...answered(2, 'half'), stop } as RoamEntry],
      live: quiet,
    })
  )
    .filter(({ kind }) => kind === 'turn.result')
    .map(({ payload }) => payload)

test('a stopped answer is not shown as an error, a failed one is', () => {
  expect(resultOf('aborted')).toMatchObject([{ summary: 'Stopped.', isError: false }])
  expect(resultOf('error')).toMatchObject([{ summary: 'The model failed.', isError: true }])
})

test('a run that ended on the key is told without the provider’s own answer', () => {
  const words = runFailure({ reason: 'error', detail: '401: {"message":"Incorrect key"}' })
  expect(words).toContain('didn’t accept your key')
  expect(words).not.toContain('{')
  const signIn = 'providers: codex-1f2e needs a sign-in again'
  expect(runFailure({ reason: 'error', detail: signIn })).toBe(words)
})

/** What the transcript gets for the text of a tool that failed. */
const failedWith = (text: string) =>
  (
    decoded(
      createRoamTranscript(target)({
        entries: [
          { id: 1, type: 'result', call: 'c', name: 'bash', text, images: [], failed: true },
        ],
        live: quiet,
      })
    )[0]!.payload as { output: { value: string } }
  ).output.value
const aboutCall = (...lines: string[]) => ['<harness>', ...lines, '</harness>'].join('\n')

test('a failed tool says why in words, not in the form the model reads', () => {
  expect(failedWith(`oops\n\n${aboutCall('[error] Command exited with code 3')}`)).toBe(
    'oops\n\nCommand exited with code 3'
  )
  expect(failedWith(aboutCall('[warn] Output truncated', '[error] No such file'))).toBe(
    'Output truncated\nNo such file'
  )
  expect(failedWith(aboutCall('[error] Tool bash was aborted'))).toBe('Stopped.')
  const quoted = `${aboutCall('[error] quoted')}\nmore`
  expect(failedWith(quoted)).toBe(quoted)
})

test('a model that failed several times in a row says so once', () => {
  const draw = createRoamTranscript(target)
  const failed = (id: number) =>
    ({ ...answered(id, ''), parts: [], stop: 'error', error: `try ${id}` }) as RoamEntry
  const drawn = (...entries: RoamEntry[]) =>
    decoded(draw({ entries: [said(1, 'go'), ...entries], live: quiet }))
      .slice(1)
      .map(({ payload }) => {
        const { summary, text } = payload as { summary?: string; text?: string }
        return summary ?? text
      })
  expect(drawn(failed(2))).toEqual(['The model failed: try 2'])
  expect(drawn(failed(2), failed(3))).toEqual(['The model failed: try 3'])
  expect(drawn(failed(2), failed(3), answered(4, 'Here'))).toEqual(['Here'])
  expect(drawn(failed(2), said(5, 'again'), failed(6))).toEqual([
    'The model failed: try 2',
    'again',
    'The model failed: try 6',
  ])
})

test('an answer keeps its names from the first word to its entry', () => {
  const draw = createRoamTranscript(target)
  const parts = [
    { type: 'thinking' as const, text: 'Look first.' },
    { type: 'text' as const, text: 'Let me check.' },
    { type: 'call' as const, call: 'call_0', name: 'bash', arguments: null },
  ]
  const start = [said(1, 'go')]
  const written = decoded(draw({ entries: start, live: { ...quiet, working: true, parts } }))
  const called: RoamEntry = {
    ...answered(2, ''),
    parts: [parts[0]!, parts[1]!, { ...parts[2]!, arguments: { command: 'ls' } }],
    stop: 'toolUse',
  } as RoamEntry
  const running = decoded(
    draw({
      entries: [...start, called],
      live: {
        ...quiet,
        working: true,
        tools: [
          {
            call: 'call_0',
            name: 'bash',
            status: 'running',
            arguments: { command: 'ls' },
            output: 'x',
          },
        ],
      },
    })
  )
  expect(running.slice(0, 4).map(({ eventId }) => eventId)).toEqual(
    written.map(({ eventId }) => eventId)
  )
  expect(callId(running.at(-1)!)).toBe(callId(running.at(-2)!))
  const result: RoamEntry = {
    id: 3,
    type: 'result',
    call: 'call_0',
    name: 'bash',
    text: 'x\ny',
    images: [],
    failed: false,
  }
  // The same provider call id again, in the next answer of the turn, is another call.
  const again: RoamEntry = { ...called, id: 4 }
  const all = decoded(draw({ entries: [...start, called, result, again], live: quiet }))
  const calls = all.filter(({ kind }) => kind.startsWith('tool.')).map(callId)
  expect(calls[0]).toBe(calls[1])
  expect(calls[2]).not.toBe(calls[0])
  // What did not change keeps its objects.
  const next = draw({
    entries: [...start, called, result, again],
    live: { ...quiet, working: true },
  })
  expect(next.every((event, index) => event === all[index])).toBe(true)
})

test('odd and very large content still passes the wire checks', () => {
  const deep = JSON.parse('['.repeat(40) + ']'.repeat(40)) as unknown
  const entries: RoamEntry[] = [
    said(1, '漢'.repeat(60_000)),
    answered(2, `${'word '.repeat(20_000)}\n\ud800`),
    {
      ...answered(3, ''),
      parts: [
        { type: 'thinking', text: '漢'.repeat(9_000) },
        { type: 'call', call: 'a|b c', name: 'n'.repeat(400), arguments: deep },
        { type: 'call', call: 'big', name: 'write', arguments: { text: '\u0001'.repeat(50_000) } },
      ],
      stop: 'toolUse',
    } as RoamEntry,
    {
      id: 4,
      type: 'result',
      call: 'big',
      name: 'write',
      text: '\u0001'.repeat(60_000),
      images: [],
      failed: true,
    },
    {
      id: 5,
      type: 'result',
      call: 'gone',
      name: '',
      text: '漢'.repeat(60_000),
      images: [],
      failed: false,
    },
    { ...answered(6, ''), parts: [], stop: 'error', error: 'boom' } as RoamEntry,
    { id: 7, type: 'compaction', reason: 'manual', summary: 's'.repeat(9_000) },
    { id: 8, type: 'reset' },
    { id: 9, type: 'other', kind: 'x' },
  ]
  decoded(
    createRoamTranscript(target)({
      entries,
      live: {
        ...quiet,
        working: true,
        tools: [
          {
            call: 'n',
            parent: 'big',
            name: 'read',
            status: 'running',
            arguments: { a: '漢'.repeat(9_000) },
            output: '漢'.repeat(60_000),
          },
          {
            call: 'm',
            name: 'read',
            status: 'done',
            output: '',
            error: 'no',
            failed: true,
            durationMs: 1.5,
          },
        ],
      },
    })
  )
})

test('a long answer is cut between lines and keeps its code blocks', () => {
  const code = Array.from({ length: 3_000 }, (_, index) => `const value${index} = ${index}`)
  const text = ['Before', '```ts', ...code, '```', 'After'].join('\n')
  const pieces = textPieces(text)
  expect(pieces.length).toBeGreaterThan(1)
  for (const piece of pieces) expect(piece.match(/```/g)?.length).toBe(2)
  const lines = pieces
    .flatMap((piece) => piece.split('\n'))
    .filter((line) => !line.startsWith('```'))
  expect(lines).toEqual(['Before', ...code, 'After'])
  expect(textPieces('short')).toEqual(['short'])
})

const shownAs = (text: string) =>
  (
    createRoamTranscript(target)({ entries: [said(1, text)], live: quiet })[0]!.payload as {
      text: string
    }
  ).text

test('a message too long to draw whole says so and keeps its end', () => {
  const shown = shownAs(`first ${'word '.repeat(12_000)}last`)
  expect(shown).toStartWith('first word')
  expect(shown).toContain('characters left out')
  expect(shown).toEndWith('word last')
})

test('what a view sent for the person reads as words', () => {
  expect(
    shownAs(
      '<canvas-send board="b1" name="Plan &amp; map">\n<region x="0" y="0" w="329.5" h="616"/>\n<note>Why &lt;here&gt;?</note>\n</canvas-send>'
    )
  ).toBe('From the board “Plan & map”\n\nWhy <here>?')
  expect(
    shownAs(
      '<canvas-send board="b1" name="Plan">\n<region x="0" y="0" w="1" h="1"/>\n</canvas-send>'
    )
  ).toBe('From the board “Plan”')
  expect(
    shownAs(
      '<widget-send widget="w1" name="Counter" version="2">{"a":1,"text":"&lt;b&gt;"}</widget-send>'
    )
  ).toBe('From the widget “Counter”\n\n{"a":1,"text":"<b>"}')
  expect(
    shownAs(
      '<review-comments root="/w">\n<comment id="1" path="a.txt" side="new" lines="5">\n<quote>\nfive\n</quote>\n<text>Use digits &lt;b&gt;</text>\n</comment>\n<comment id="2" path="b.txt" side="old" lines="3-4">\n<text>Why?</text>\n</comment>\n</review-comments>'
    )
  ).toBe(
    'Comments on changes\n\na.txt, line 5\n“five”\nUse digits <b>\n\nb.txt, old lines 3-4\nWhy?'
  )
  // Words that only look like one stay as they were written.
  expect(shownAs('What does <canvas-send> do?')).toBe('What does <canvas-send> do?')
  expect(shownAs('<review-comments root="/w">\n?\n</review-comments>')).toBe(
    '<review-comments root="/w">\n?\n</review-comments>'
  )
})

test('the note that a request was answered draws no message', () => {
  const note: RoamEntry = {
    id: 2,
    at,
    type: 'input',
    author: { kind: 'system' },
    text: '',
    images: [],
    mentions: [],
  }
  const events = createRoamTranscript(target)({
    entries: [said(1, 'go'), note, answered(3, 'done')],
    live: quiet,
  })
  expect(events.map(({ kind }) => kind)).toEqual(['turn.user_input', 'turn.assistant_message'])
})
