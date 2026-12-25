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
const { createRoamRequests, createRoamRuns, createRoamWaiting, requestNeed, sessionRun } =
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
    needsYou: () => new Set(),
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

/** The view as a new page builds it. The page's own storage is what stays from one to the next. */
const page = async (sessions: readonly string[], workspaceId = 'w1', mayReopen = true) => {
  const { roam, live } = connect()
  let asked = 0
  const { host, dispose } = createRoot((end) => ({
    dispose: end,
    host: createRoamHost({
      roam: () => roam,
      workspaceId: () => workspaceId,
      onAsked: () => {
        asked += 1
        host.open(undefined)
      },
      mayReopen: () => mayReopen,
    }),
  }))
  await settle()
  const answer = async () => {
    live('sessions.list')[0]!.handlers.onEvent({ sessions: sessions.map((id) => row(id)) })
    flush()
    await settle()
  }
  return { host, answer, close: dispose, asked: () => asked }
}
const leave = async (...opened: RoamOpened[]) => {
  sessionStorage.clear()
  const first = await page(['s1', 's2'])
  await first.answer()
  for (const each of opened) first.host.open(each)
  flush()
  first.close()
}

test('a reload opens the open conversation again, once Roam has listed it', async () => {
  await leave({ kind: 'session', session: 's2', conversation: '7', side: 'files' })
  const second = await page(['s1', 's2'])
  mounted.push(second.close)
  expect(second.host.opened()).toBe(undefined)
  await second.answer()
  expect(second.host.opened()).toEqual({ kind: 'session', session: 's2', conversation: '7' })
  expect(second.asked()).toBe(1)
  // Closed by the person, it stays closed.
  second.host.open(undefined)
  flush()
  const third = await page(['s1', 's2'])
  mounted.push(third.close)
  await third.answer()
  expect(third.host.opened()).toBe(undefined)
})

const afterReload = async (...view: Parameters<typeof page>) => {
  const { host, answer, close } = await page(...view)
  mounted.push(close)
  await answer()
  return host.opened()
}

test('a reload opens nothing that is gone, was left, or belongs elsewhere', async () => {
  const s1: RoamOpened = { kind: 'session', session: 's1' }
  await leave(s1)
  expect(await afterReload(['s2'])).toBe(undefined)
  await leave(s1)
  expect(await afterReload(['s1'], 'w2')).toBe(undefined)
  await leave(s1)
  expect(await afterReload(['s1'], 'w1', false)).toBe(undefined)
  await leave(s1, { kind: 'new' })
  expect(await afterReload(['s1'])).toBe(undefined)
})

test('a reload takes nobody away from what they began meanwhile', async () => {
  await leave({ kind: 'session', session: 's1' })
  const { host, answer, close } = await page(['s1'])
  mounted.push(close)
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'h' }))
  await answer()
  expect(host.opened()).toBe(undefined)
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

test('a session needs the person while a request of it can be answered by them', async () => {
  let rows: RoamRequest[] = [
    { ...question, from: { session: 's1', conversation: '1' } },
    { ...question, request: 'r2', canAnswer: false, from: { session: 's2', conversation: '1' } },
  ]
  const { roam, live } = fakeRoam<RoamInboxOps>(
    { 'inbox.list': () => ({ rows }) },
    ({ op, handlers }) => {
      if (op === 'inbox.watch') handlers.onEvent({ waiting: 1, more: false })
    }
  )
  const { host, dispose } = createRoot((end) => ({
    dispose: end,
    host: createRoamHost({ roam: () => roam as never, workspaceId: () => 'w1', onAsked: () => {} }),
  }))
  mounted.push(dispose)
  await until(() => host.needsYou().size > 0, 'the request')
  expect([...host.needsYou()]).toEqual(['s1'])
  rows = []
  live('inbox.watch')[0]!.handlers.onEvent({ waiting: 0, more: false })
  await until(() => host.needsYou().size === 0, 'the answer')
})

test('Mark all read reads every session with something new up to its newest answer', async () => {
  let rows = [
    { ...row('s1', 7), status: 'unread' },
    { ...row('s2', 5), status: 'working' },
    row('s3', 3),
  ]
  const { roam, made, live } = fakeRoam<RoamAgentOps>(
    { 'sessions.markRead': () => ({}) },
    ({ op, handlers }) => {
      if (op === 'sessions.list') handlers.onEvent({ sessions: rows })
    }
  )
  const { host, dispose } = createRoot((end) => ({
    dispose: end,
    host: createRoamHost({ roam: () => roam, workspaceId: () => 'w1', onAsked: () => {} }),
  }))
  mounted.push(dispose)
  await until(() => host.hasUnread(), 'the unread session')
  await host.markAllRead()
  expect(made.filter(({ op }) => op === 'sessions.markRead').map(({ input }) => input)).toEqual([
    { session: 's1', answeredAt: 7 },
    { session: 's2', answeredAt: 5 },
  ])
  rows = [row('s1', 7)]
  live('sessions.list')[0]!.handlers.onEvent({ sessions: rows })
  await until(() => !host.hasUnread(), 'nothing unread')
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

test('Home lists the sessions that work, while they do', async () => {
  const { roam, live } = fakeRoam<RoamAgentOps>({}, ({ handlers }) =>
    handlers.onEvent({
      sessions: [
        { ...row('s1'), busy: 1 },
        { ...row('s2'), busy: 0 },
      ],
    })
  )
  const { runs, dispose } = createRoot((end) => ({
    dispose: end,
    runs: createRoamRuns(() => roam),
  }))
  mounted.push(dispose)
  await until(() => runs().length === 1, 'the run')
  expect(runs().map(sessionRun)).toEqual([
    {
      id: 'roam-session:s1',
      title: 's1',
      detail: 'Pi Roam',
      status: 'Working',
      tone: 'accent',
      live: true,
    },
  ])
  live('sessions.list')[0]!.handlers.onEvent({ sessions: [{ ...row('s1'), busy: 0 }] })
  await until(() => runs().length === 0, 'the end of the run')
})

test('Home leaves out what someone else has to answer, as the bell does', async () => {
  const rows = [{ ...question, request: 'theirs', canAnswer: false }, question]
  const { roam } = fakeRoam<RoamInboxOps>({ 'inbox.list': () => ({ rows }) }, ({ handlers }) =>
    handlers.onEvent({ waiting: 1, more: false })
  )
  const { requests, waiting, dispose } = createRoot((end) => ({
    dispose: end,
    requests: createRoamRequests(() => roam),
    waiting: createRoamWaiting(() => roam),
  }))
  mounted.push(dispose)
  await until(() => requests().length > 0, 'the request')
  expect(requests().map(({ request }) => request)).toEqual(['r1'])
  expect(requests()).toHaveLength(waiting()!)
})

test('Home empties with the bell when the list cannot be read after the last answer', async () => {
  let down = false
  const { roam, live } = fakeRoam<RoamInboxOps>(
    {
      'inbox.list': () => {
        if (down) throw new Error('offline')
        return { rows: [question] }
      },
    },
    ({ handlers }) => handlers.onEvent({ waiting: 1, more: false })
  )
  const { requests, dispose } = createRoot((end) => ({
    dispose: end,
    requests: createRoamRequests(() => roam),
  }))
  mounted.push(dispose)
  await until(() => requests().length === 1, 'the request')
  down = true
  live('inbox.watch')[0]!.handlers.onEvent({ waiting: 0, more: false })
  await settle()
  expect(requests()).toEqual([])
  expect(requests.failed()).toBe(false)
})

test('Home is told when the requests and sessions could not be read', async () => {
  const { roam } = fakeRoam<RoamInboxOps & RoamAgentOps>(
    {
      'inbox.list': () => {
        throw new Error('offline')
      },
    },
    ({ op, handlers }) =>
      op === 'inbox.watch'
        ? handlers.onEvent({ waiting: 1, more: false })
        : handlers.onEnd?.(undefined)
  )
  const { requests, runs, dispose } = createRoot((end) => ({
    dispose: end,
    requests: createRoamRequests(() => roam),
    runs: createRoamRuns(() => roam),
  }))
  mounted.push(dispose)
  await until(() => requests.failed() && runs.failed(), 'both failures')
  expect(requests()).toEqual([])
  expect(runs()).toEqual([])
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
