import { RoamError } from '@adea-ai/types/roam/core'
import type { RoamWidgetOps } from '@adea-ai/types/roam/widgets'
import { expect, test } from 'bun:test'

import {
  speaksWidgetChannel,
  WIDGET_CHANNEL,
  WIDGET_HOLDER,
  WIDGET_POLICY,
  WIDGET_SANDBOX,
  widgetLoad,
  widgetMessage,
} from '../../src/roam/widget-frame'
import { createWidgetSession, type WidgetSendRequest } from '../../src/roam/widget-session'
import { WIDGET_STATE_MODULE } from '../../src/roam/widget-state-module'
import { fakeRoam } from './roam-visual-fake'
import { promisesSettled } from './until'

const channel = WIDGET_CHANNEL
const PAGE = `<!doctype html><script>const channel = "${channel}";"__piWidgetState";"state-module"</script>`

test('the frame has its own origin and no way out', () => {
  // `allow-same-origin` beside `allow-scripts` would let a widget take its own sandbox off.
  expect(WIDGET_SANDBOX).toBe('allow-scripts')
  expect(WIDGET_HOLDER).toContain(`sandbox', '${WIDGET_SANDBOX}'`)
  expect(WIDGET_HOLDER).toContain(WIDGET_POLICY)
  for (const closed of ['default-src', 'connect-src', 'frame-src', 'worker-src', 'form-action'])
    expect(WIDGET_POLICY).toContain(`${closed} 'none'`)
  expect(WIDGET_POLICY).not.toMatch(/https?:|\*/)
})

test('the guard comes before the first script, and the doctype stays first', () => {
  const { html } = widgetLoad('<!-- a --><!DOCTYPE html><script>first()</script>', 'A')
  expect(html.startsWith('<!-- a --><!DOCTYPE html><script>')).toBe(true)
  expect(html.indexOf('RTCPeerConnection')).toBeLessThan(html.indexOf('first()'))
  // A doctype inside a script is not the page's.
  expect(widgetLoad('<script>"<!doctype html>"</script>', 'A').html).toStartWith('<script>(()')
})

test('messages from a widget are checked field by field', () => {
  expect(widgetMessage({ kind: 'ready' })).toBeUndefined()
  expect(widgetMessage({ channel, kind: 'ready' })).toEqual({ kind: 'ready' })
  expect(widgetMessage({ channel, kind: 'open-file', path: '/etc/passwd' })).toBeUndefined()
  expect(
    widgetMessage({ channel, kind: 'send', id: '1', json: 'x'.repeat(70_000) })
  ).toBeUndefined()
  expect(widgetMessage({ channel, kind: 'change', id: '1', ops: 'all' })).toBeUndefined()
  expect(widgetMessage({ channel, kind: 'error', source: 'x', text: 'y'.repeat(9000) })).toEqual({
    kind: 'error',
    report: { kind: 'uncaught', text: 'y'.repeat(2000) },
  })
  expect(speaksWidgetChannel('<p>hello</p>')).toBe(false)
})

function running(answers: Record<string, (input: never) => unknown> = {}) {
  const fake = fakeRoam<RoamWidgetOps>({
    'widgets.page': () => ({ version: 2, html: PAGE }),
    'widgets.changeState': () => ({ revision: 5 }),
    ...answers,
  })
  const posted: Record<string, unknown>[] = []
  const phases: string[] = []
  const requests: (WidgetSendRequest | undefined)[] = []
  let revoked = 0
  const clock = { at: 0 }
  const session = createWidgetSession({
    roam: fake.roam,
    workspace: 'w',
    widget: 'x',
    name: 'Chart',
    version: 2,
    frame: 'f',
    post: (message) => posted.push(message as Record<string, unknown>),
    onPhase: (phase) => phases.push(phase),
    onSendRequest: (request) => requests.push(request),
    onRevoked: () => (revoked += 1),
    now: () => clock.at,
  })
  const start = async () => {
    session.received({ kind: 'adea.widget-holder-ready' })
    await promisesSettled()
    session.received({ channel, kind: 'ready' })
  }
  return { clock, fake, posted, phases, requests, session, start, revoked: () => revoked }
}

test('a widget gets the shared state once it is ready, and its changes go to Roam', async () => {
  const { fake, posted, phases, session, start } = running()
  session.event({ kind: 'state', state: { value: { n: 1 }, revision: 4 } })
  expect(posted).toEqual([])
  await start()
  expect(phases).toEqual(['running'])
  expect(posted.map(({ kind }) => kind)).toEqual(['adea.widget-load', 'state-module', 'state'])
  const ops = [['s', ['n'], 2]]
  session.received({ channel, kind: 'change', id: '1', ops })
  await promisesSettled()
  expect(fake.made('widgets.changeState')).toEqual([{ workspace: 'w', widget: 'x', ops }])
  expect(posted.at(-1)).toEqual({ channel, kind: 'changed', id: '1', ok: true, revision: 5 })
})

test('a widget sends to the agent only what the person allows, one at a time', async () => {
  const { clock, fake, posted, requests, session, start } = running()
  await start()
  session.received({ channel, kind: 'send', id: '1', json: '"a"' })
  session.received({ channel, kind: 'send', id: '2', json: '"b"' })
  expect(requests).toEqual([{ id: '1', json: '"a"' }])
  expect(posted.at(-1)).toMatchObject({ kind: 'sent', id: '2', ok: false })
  expect(fake.made('widgets.send')).toEqual([])
  await session.answerSend('1', false)
  expect(fake.made('widgets.send')).toEqual([])
  clock.at += 5_000
  session.received({ channel, kind: 'send', id: '3', json: '"c"' })
  await session.answerSend('3', true)
  expect(fake.made('widgets.send')).toMatchObject([{ json: '"c"', version: 2 }])
  expect(posted.at(-1)).toMatchObject({ kind: 'sent', id: '3', ok: true })
})

test('a widget cannot ask again right after the person refused, and waits longer each time', async () => {
  const { clock, posted, requests, session, start } = running()
  await start()
  let id = 0
  const asks = () => {
    id += 1
    session.received({ channel, kind: 'send', id: String(id), json: '1' })
    return requests.at(-1)?.id === String(id)
  }
  for (const wait of [5_000, 10_000, 20_000]) {
    expect(asks()).toBe(true)
    await session.answerSend(String(id), false)
    clock.at += wait - 1
    expect(asks()).toBe(false)
    expect(posted.at(-1)).toMatchObject({ kind: 'sent', id: String(id), ok: false })
    clock.at += 1
  }
  expect(asks()).toBe(true)
  await session.answerSend(String(id), true)
  expect(asks()).toBe(true)
  await session.answerSend(String(id), false)
  clock.at += 5_000
  expect(asks()).toBe(true)
})

test('only an answer to something Roam asked is passed on, once per ask', async () => {
  const { fake, posted, session, start } = running()
  await start()
  session.received({ channel, kind: 'answer', id: 'made-up', ok: true })
  expect(fake.made('widgets.answer')).toEqual([])
  const asks = { kind: 'asks', asks: [{ id: 'q', code: '1+1' }] }
  fake.push('widgets.watchFrame', asks)
  fake.push('widgets.watchFrame', asks)
  expect(posted.filter(({ kind }) => kind === 'run')).toHaveLength(1)
  session.received({ channel, kind: 'answer', id: 'q', ok: true, json: '2' })
  session.received({ channel, kind: 'answer', id: 'q', ok: true, json: '3' })
  expect(fake.made('widgets.answer')).toHaveLength(1)
})

test('a widget that tells its presence in a loop has one call on its way, then the latest', async () => {
  const { fake, session, start } = running()
  await start()
  session.seen({ width: 1, height: 1, visible: true })
  await promisesSettled()
  for (let at = 0; at < 50; at += 1)
    session.received({ channel, kind: 'presence-set', json: String(at) })
  expect(fake.made('widgets.present')).toHaveLength(1)
  await promisesSettled()
  expect(fake.made('widgets.present')).toMatchObject([{ json: '0' }, { json: '49' }])
})

test('repeated errors are reported once and at most twenty times', async () => {
  const { fake, session, start } = running()
  await start()
  for (let at = 0; at < 50; at += 1)
    session.received({ channel, kind: 'error', source: 'console', text: `e${at % 30}` })
  expect(fake.made('widgets.report')).toHaveLength(20)
})

test('a frame Roam forgot is told again once the connection is back', async () => {
  const { fake, session, start } = running()
  await start()
  const seen = { width: 10, height: 10, visible: true }
  session.seen(seen)
  await promisesSettled()
  session.received({ channel, kind: 'presence-set', json: '{"at":1}' })
  for (const back of [[false, true], [true]]) {
    const before = fake.made('widgets.seen').length
    for (const live of back) fake.push('widgets.watchFrame', { kind: 'access', live })
    await promisesSettled()
    expect(fake.made('widgets.seen')).toHaveLength(before + 1)
    expect(fake.made('widgets.seen').at(-1)).toMatchObject({ seen })
    expect(fake.calls.at(-1)).toMatchObject({ op: 'widgets.present', input: { json: '{"at":1}' } })
  }
})

test('a page cannot hold up the app with what it begins or says', () => {
  const began = performance.now()
  widgetLoad(`${'<!---->'.repeat(28)}<p>`, 'A')
  expect(performance.now() - began).toBeLessThan(200)
  const error = { toString: 1, valueOf: 1 }
  expect(widgetMessage({ channel, kind: 'answer', id: '1', ok: false, error })).toEqual({
    kind: 'answer',
    answer: { id: '1', ok: false, error: '' },
  })
})

test('a page of an unknown version does not run, and lost access ends the widget', async () => {
  const other = running({ 'widgets.page': () => ({ version: 2, html: '<p>new</p>' }) })
  await other.start()
  expect(other.phases[0]).toBe('unsupported')
  expect(other.posted.some(({ kind }) => kind === 'adea.widget-load')).toBe(false)
  const refused = running({
    'widgets.page': () => {
      throw new RoamError('forbidden')
    },
  })
  await promisesSettled()
  expect(refused.revoked()).toBe(1)
  const ended = running()
  await ended.start()
  ended.fake.end('widgets.watchFrame', new RoamError('forbidden'))
  expect(ended.revoked()).toBe(1)
  ended.session.stop()
  expect(ended.fake.made('widgets.closed')).toHaveLength(1)
  expect(ended.fake.watching('widgets.watchFrame')).toBe(false)
})

type State = {
  value: Record<string, unknown>
  pending: number
  change(edit: (draft: never) => void): Promise<void>
}
function stateModule() {
  const posted: { kind: string; id: string; ops: unknown[] }[] = []
  let tell: ((message: unknown) => void) | undefined
  const own = globalThis as {
    __piWidgetState?: (io: {
      post(message: never): void
      listen(on: (message: unknown) => void): void
    }) => State
  }
  // The text the frame runs, run here: it is ours, and nothing else is in it.
  new Function(WIDGET_STATE_MODULE)()
  const state = own['__piWidgetState']!({
    post: (message) => posted.push(message),
    listen: (on) => {
      tell = on
    },
  })
  delete own['__piWidgetState']
  return { state, posted, tell: (message: unknown) => tell?.(message) }
}

test('a change becomes the smallest operations, shown at once and kept over others’ changes', async () => {
  const { state, posted, tell } = stateModule()
  tell({ kind: 'state', value: { list: [1, 2], a: { b: 1, c: 2 } }, revision: 1 })
  const saved = state.change((draft: { list: number[]; a: { b: number; c?: number } }) => {
    draft.list.push(3)
    draft.a.b = 9
    delete draft.a.c
  })
  await promisesSettled()
  expect(posted[0]!.ops).toEqual([
    ['p', ['list'], 2, 0, [3]],
    ['d', ['a', 'c']],
    ['s', ['a', 'b'], 9],
  ])
  expect(state.value).toEqual({ list: [1, 2, 3], a: { b: 9 } })
  // Someone else's change arrives first: this frame's own stays on top.
  tell({ kind: 'state', value: { list: [1, 2], a: { b: 1, c: 2 }, other: true }, revision: 2 })
  expect(state.value).toEqual({ list: [1, 2, 3], a: { b: 9 }, other: true })
  tell({ kind: 'changed', id: '1', ok: true, revision: 3 })
  await saved
  tell({ kind: 'state', value: { list: [1, 2, 3], a: { b: 9 }, other: true }, revision: 3 })
  expect(state.value).toEqual({ list: [1, 2, 3], a: { b: 9 }, other: true })
  expect(state.pending).toBe(0)
})

test('a refused change is taken back', async () => {
  const { state, tell } = stateModule()
  tell({ kind: 'state', value: { n: 1 }, revision: 1 })
  const saved = state.change((draft: { n: number }) => {
    draft.n = 2
  })
  const refused = saved.then(
    () => 'saved',
    (error: Error) => error.message
  )
  await promisesSettled()
  expect(state.value).toEqual({ n: 2 })
  tell({ kind: 'changed', id: '1', ok: false, error: 'no' })
  expect(await refused).toBe('no')
  expect(state.value).toEqual({ n: 1 })
})
