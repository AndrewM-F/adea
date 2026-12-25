// What holds between the parts of the session view: another session with a view open beside it, the
// same session told again, a search result followed, and a link whose session is gone.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RoamEntry } from '@adea-ai/types/roam/conversation'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamInboxOps, RoamRequest } from '@adea-ai/types/roam/inbox'

import type { RoamAgentOps } from '../../src/roam/areas'
import type { RoamHost, RoamOpened } from '../../src/roam/session-host'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createRoot, createSignal, flush } = await import('solid-js')
const { RoamError } = await import('@adea-ai/types/roam/core')
const { RoamAgentView } = await import('../../src/roam/agent-view')
const { RoamPane } = await import('../../src/roam/roam-pane')
const { createRoamHost } = await import('../../src/roam/session-host')
const { RoamShellLink } = await import('../../src/roam/shell-link')
const { createRoamRequests, createRoamWaiting, requestNeed } =
  await import('../../src/roam/waiting')
const { fakeRoam, settle } = await import('./roam-fake')
const { until } = await import('./until')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})
const show = (view: () => unknown) => {
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(render(view as never, root))
  return root
}
const button = (root: HTMLElement, name: string) =>
  [...root.querySelectorAll('button')].find(
    (each) => (each.getAttribute('aria-label') ?? each.textContent?.trim()) === name
  )

const idle = { working: false, parts: [], tools: [], compactions: [] }
const said = (id: number, text: string) =>
  ({
    id,
    at: id,
    type: 'input',
    author: { kind: 'person', id: 'me', name: 'Me' },
    text,
    images: [],
    mentions: [],
  }) satisfies RoamEntry
const replied = (id: number, text: string) =>
  ({
    id,
    at: id,
    type: 'answer',
    parts: [
      { type: 'thinking', text: 'Let me see' },
      { type: 'text', text },
    ],
    stop: 'stop',
    model: 'm',
  }) satisfies RoamEntry
const entries = [said(1, 'Hello agent'), replied(2, 'Hello person')]
const snapshot = {
  type: 'snapshot',
  entries,
  live: idle,
  queue: [],
  figures: { spent: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } },
  may: { send: true, stop: true, compact: true },
  returned: [],
}
const row = (id: string, answeredAt = 0) => ({
  id,
  name: id,
  main: '1',
  status: 'idle',
  answeredAt,
  touchedAt: 1,
  madeAt: 1,
})

const question = {
  request: 'r1',
  type: 'question',
  detail: { kind: 'question', question: 'Which one?', choices: [] },
  workspace: 'w1',
  place: 'Payments',
  asker: 'Planner',
  description: '',
  why: '',
  raisedAt: 1,
  expiresAt: Date.now() + 3_600_000,
  canAnswer: true,
  canWithdraw: false,
  answered: false,
  declined: false,
  outcome: null,
  from: { session: 's1', conversation: '1' },
} satisfies RoamRequest

const connect = () =>
  fakeRoam<RoamAgentOps & RoamInboxOps>(
    {
      'roam.identity': () => ({ personId: 'me' }),
      'inbox.list': () => ({ rows: [question] }),
      'inbox.read': () => question,
      'prompts.effective': () => ({ parts: [] }),
    },
    ({ op, input, handlers }) => {
      if (op === 'conversation.watch') handlers.onEvent(snapshot)
      if (op === 'inbox.watch') handlers.onEvent({ waiting: 1, more: false })
      if (op === 'canvas.watchBoards')
        handlers.onEvent([{ board: `b-${input.workspace}`, name: `Board of ${input.workspace}` }])
      if (op === 'widgets.watchWidgets') handlers.onEvent([])
    }
  )
const hostWith = (roam: RoamConnection<RoamAgentOps>, first?: RoamOpened) => {
  const [opened, open] = createSignal<RoamOpened | undefined>(first)
  const [sessions, setSessions] = createSignal([row('s1'), row('s2')])
  const host = {
    roam: () => roam,
    sessions: {
      value: () => ({ sessions: sessions() }),
      ended: () => undefined,
      retry: () => {},
    },
    opened,
    open,
  } as unknown as RoamHost
  return { host, setSessions }
}

test('another session never shows the views of the one before', async () => {
  const { roam } = connect()
  const { host } = hostWith(roam, { kind: 'session', session: 's1' })
  const root = show(() => <RoamPane host={host} client={{} as never} workspaceId="w1" />)
  await until(() => button(root, 'Boards, widgets and previews') !== undefined, 'the buttons')
  button(root, 'Boards, widgets and previews')!.click()
  await until(() => root.textContent?.includes('Board of s1') === true, 'the first boards')
  host.open({ kind: 'session', session: 's2' })
  await until(() => root.textContent?.includes('Board of s2') === true, 'the other boards')
  expect(root.textContent).not.toContain('Board of s1')
})

test('an answer being written stays when the same session is told again', async () => {
  const { roam, watches } = connect()
  const { host, setSessions } = hostWith(roam, { kind: 'session', session: 's1' })
  const root = show(() => <RoamPane host={host} client={{} as never} workspaceId="w1" />)
  await until(
    () => root.querySelector('textarea[aria-label="Your answer"]') !== null,
    'the request'
  )
  const field = root.querySelector('textarea[aria-label="Your answer"]')!
  field.value = 'The second'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  const started = watches.length
  // As the address does when a view opens beside the session, and Roam after every activity.
  host.open({ kind: 'session', session: 's1', side: undefined })
  setSessions([row('s1'), row('s2')])
  flush()
  await settle()
  expect(root.querySelector('textarea[aria-label="Your answer"]')).toBe(field)
  expect(field.value).toBe('The second')
  expect(watches.length).toBe(started)
})

test('the open session is read up to its newest answer, also the first time', async () => {
  const { roam, made } = connect()
  const { host, setSessions } = hostWith(roam, { kind: 'session', session: 's1' })
  show(() => <RoamPane host={host} client={{} as never} workspaceId="w1" />)
  await settle()
  setSessions([row('s1'), row('s2', 4)])
  flush()
  await settle()
  setSessions([row('s1', 9), row('s2', 4)])
  flush()
  await settle()
  expect(made.filter(({ op }) => op === 'sessions.markRead').map(({ input }) => input)).toEqual([
    { session: 's1', answeredAt: 0 },
    { session: 's1', answeredAt: 9 },
  ])
})

const scrolledTo: (string | null)[] = []
HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
  scrolledTo.push(this.textContent)
}

test('a search result is shown once, and again only when it is picked again', async () => {
  const { roam, live } = connect()
  const [picked, setPicked] = createSignal({ entry: 1 })
  scrolledTo.length = 0
  show(() => (
    <RoamAgentView roam={roam} session="s1" conversation="1" title="T" entry={picked().entry} />
  ))
  await until(() => scrolledTo.length > 0, 'the result')
  await settle(50)
  expect(scrolledTo).toHaveLength(1)
  for (const id of [3, 4]) {
    live('conversation.watch')[0]!.handlers.onEvent({ type: 'change', entries: [said(id, 'More')] })
    await settle(50)
  }
  expect(scrolledTo).toHaveLength(1)
  setPicked({ entry: 1 })
  await until(() => scrolledTo.length === 2, 'the result again')
})

test('a search result that is an agent’s reply is scrolled to', async () => {
  const { roam } = connect()
  scrolledTo.length = 0
  show(() => <RoamAgentView roam={roam} session="s1" conversation="1" title="T" entry={2} />)
  await until(() => scrolledTo.length > 0, 'the reply')
  expect(scrolledTo[0]).toContain('Hello person')
})

test('a conversation that ended after it was read can be opened again', async () => {
  const { roam, live } = connect()
  const root = show(() => <RoamAgentView roam={roam} session="s1" conversation="1" title="T" />)
  await until(() => root.textContent?.includes('Hello agent') === true, 'the conversation')
  live('conversation.watch')[0]!.handlers.onEnd?.(new RoamError('busy'))
  await until(() => root.textContent?.includes('Not connected') === true, 'the end')
  button(root, 'Try again')!.click()
  await until(() => root.textContent?.includes('Ready') === true, 'the conversation again')
  expect(button(root, 'Try again')).toBeUndefined()
})

test('the open session stays when the workspace is read again', async () => {
  const { roam, watches } = connect()
  const [workspace, setWorkspace] = createSignal({ id: 'w1' })
  const { host, dispose } = createRoot((end) => ({
    dispose: end,
    host: createRoamHost({
      roam: () => roam,
      workspaceId: () => workspace().id,
      onAsked: () => {},
    }),
  }))
  mounted.push(dispose)
  await settle()
  host.open({ kind: 'session', session: 's1' })
  flush()
  const started = watches.length
  setWorkspace({ id: 'w1' })
  flush()
  await settle()
  expect(host.opened()).toEqual({ kind: 'session', session: 's1' })
  expect(watches.length).toBe(started)
})

test('the count of waiting requests stays while the same Roam is told again', async () => {
  const { roam } = connect()
  const [services, setServices] = createSignal({ roam })
  const { waiting, dispose } = createRoot((end) => ({
    dispose: end,
    waiting: createRoamWaiting(() => services().roam),
  }))
  mounted.push(dispose)
  await until(() => waiting() === 1, 'the count')
  setServices({ roam })
  flush()
  expect(waiting()).toBe(1)
})

test('Home lists what waits for the person, and drops what was answered', async () => {
  let rows: RoamRequest[] = [question]
  const { roam, live } = fakeRoam<RoamInboxOps>(
    { 'inbox.list': () => ({ rows }) },
    ({ handlers }) => handlers.onEvent({ waiting: 1, more: false })
  )
  const [on, setOn] = createSignal(true)
  const { requests, dispose } = createRoot((end) => ({
    dispose: end,
    requests: createRoamRequests(() => (on() ? roam : undefined)),
  }))
  mounted.push(dispose)
  await until(() => requests().length === 1, 'the request')
  expect(requests().map(requestNeed)).toEqual([
    {
      id: 'roam-request:r1',
      who: 'Planner',
      title: 'Planner has a question',
      detail: 'Which one?',
      since: new Date(1).toISOString(),
      choices: [],
    },
  ])
  rows = []
  live('inbox.watch')[0]!.handlers.onEvent({ waiting: 0, more: false })
  await until(() => requests().length === 0, 'the answer')
  setOn(false)
  flush()
  expect(live('inbox.watch')).toHaveLength(0)
})

test('a link to a session that is gone leaves the address once another one is opened', async () => {
  const { roam } = connect()
  const { host } = hostWith(roam)
  const [view, setView] = createSignal<string | undefined>('gone/doc')
  show(() => (
    <RoamShellLink
      host={host}
      route={{ view, setView: (next) => void setView(next) }}
      onOpen={(next) => void host.open(next)}
    />
  ))
  flush()
  await settle()
  expect(host.opened()).toMatchObject({ session: 'gone' })
  expect(view()).toBe('gone/doc')
  host.open({ kind: 'session', session: 's1' })
  flush()
  await settle()
  expect(host.opened()).toMatchObject({ session: 's1' })
  expect(view()).toBeUndefined()
})
