import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RoamSessionRow } from '@adea-ai/types/roam/sessions'
import { Files } from '@lucide/solid'

import { Button } from '@adea-ai/ui/components/ui/button'

import type { RoamAgentOps, RoamListSection } from '../../src/roam/areas'
import type { RoamHost, RoamOpened } from '../../src/roam/session-host'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createRoot, createSignal, flush } = await import('solid-js')
const { RoamAgentView, othersHere, roamStatus } = await import('../../src/roam/agent-view')
const { ROAM_COMPOSER_ITEMS, ROAM_SIDE_VIEWS, roamSideView } = await import('../../src/roam/areas')
const { RoamSessionList } = await import('../../src/roam/session-list')
const { createRoamHost, openRoamSession } = await import('../../src/roam/session-host')
const { RoamPane } = await import('../../src/roam/roam-pane')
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
const snapshot = {
  type: 'snapshot',
  entries: [
    {
      id: 1,
      at: 1,
      type: 'input',
      author: { kind: 'person', id: 'me', name: 'Me' },
      text: 'Hello agent',
      images: [],
      mentions: [],
    },
  ],
  live: idle,
  queue: [],
  figures: { spent: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } },
  may: { send: true, stop: true, compact: true },
  returned: [],
}
const people = (count: number, ...names: string[]) => ({
  count,
  first: names.map((name) => ({ id: name, name })),
})
const session = (id: string, touchedAt: number, more: Partial<RoamSessionRow> = {}) =>
  ({ id, name: id, main: '1', status: 'idle', touchedAt, madeAt: 0, ...more }) as RoamSessionRow

const open = () =>
  fakeRoam<RoamAgentOps>({ 'roam.identity': () => ({ personId: 'me' }) }, ({ op, handlers }) => {
    if (op === 'conversation.watch') handlers.onEvent(snapshot)
    if (op === 'sessions.presence') handlers.onEvent(people(2, 'me', 'Ada'))
  })

describe('the Roam session view', () => {
  test('shows the conversation, its state and who else is here', async () => {
    const { roam } = open()
    const root = show(() => (
      <RoamAgentView roam={roam} session="s1" conversation="1" title="Fix the build" />
    ))
    await until(() => root.textContent?.includes('Hello agent') === true)
    expect(root.textContent).toContain('Fix the build')
    expect(root.querySelector('[role=status]')?.textContent).toBe('Ready')
    await until(() => root.textContent?.includes('Ada also here') === true)
  })

  test('opens a view of an area beside the conversation, and closes it', async () => {
    const { roam } = open()
    const view = roamSideView<RoamAgentOps>({
      id: 'files',
      title: 'Files',
      icon: Files,
      component: (props) => <p>Files of {props.session}</p>,
    })
    const root = show(() => (
      <RoamAgentView roam={roam} session="s1" conversation="1" title="T" sideViews={[view]} />
    ))
    await until(() => root.textContent?.includes('Hello agent') === true)
    expect(root.textContent).not.toContain('Files of s1')
    button(root, 'Files')!.click()
    await until(() => root.textContent?.includes('Files of s1') === true)
    expect(button(root, 'Files')!.getAttribute('aria-pressed')).toBe('true')
    button(root, 'Close files')!.click()
    await until(() => root.textContent?.includes('Files of s1') === false)
    expect(root.textContent).toContain('Hello agent')
  })

  test('says why it did not open and opens it again', async () => {
    let round = 0
    const { roam } = fakeRoam<RoamAgentOps>(
      { 'roam.identity': () => ({ personId: 'me' }) },
      ({ op, handlers }) => {
        if (op !== 'conversation.watch') return
        round += 1
        if (round === 1) handlers.onEnd?.(undefined)
        else handlers.onEvent(snapshot)
      }
    )
    const root = show(() => <RoamAgentView roam={roam} session="s1" conversation="1" title="T" />)
    await until(() => button(root, 'Try again') !== undefined)
    button(root, 'Try again')!.click()
    await until(() => root.textContent?.includes('Hello agent') === true)
  })

  test('every area has its own entry, in the order of the titles', () => {
    for (const list of [ROAM_SIDE_VIEWS, ROAM_COMPOSER_ITEMS]) {
      expect(new Set(list.map(({ id }) => id)).size).toBe(list.length)
      const titles = list.map(({ title }) => title)
      expect(titles).toEqual(titles.toSorted((a, b) => a.localeCompare(b)))
    }
  })

  test('words for the state and the others', () => {
    const state = { status: 'live', entries: [], older: 'idle' } as const
    expect(roamStatus({ ...state, live: { ...idle, working: true } }).label).toBe('Working')
    expect(
      roamStatus({ ...state, live: { ...idle, working: true, retry: { at: 1, error: 'x' } } }).label
    ).toBe('Trying again')
    expect(roamStatus({ ...state, status: 'waiting' }).label).toBe('Reconnecting')
    expect(othersHere(people(1, 'me'), 'me')).toBeUndefined()
    expect(othersHere(people(5, 'me', 'Ada', 'Bo'), 'me')).toBe('Ada, Bo and 2 more also here')
  })
})

const flat = (): Followed => ({ value: () => undefined, ended: () => undefined, retry: () => {} })
type Followed = RoamHost['sessions']
const hostOf = (sessions: RoamSessionRow[], first?: RoamOpened, roam = open().roam) => {
  const [opened, setOpened] = createSignal<RoamOpened | undefined>(first)
  const host: RoamHost = {
    roam: () => roam,
    sessions: { ...flat(), value: () => ({ sessions }) },
    opened,
    open: (next) => void setOpened(next),
  }
  return host
}
const earlier: RoamListSection = {
  id: 'earlier',
  title: 'Earlier conversations',
  list: (props) => (
    <Button type="button" onClick={() => props.onOpen({ id: 'c1', message: 'm1' })}>
      {props.selected ?? 'none'}
    </Button>
  ),
  page: (props) => (
    <Button type="button" onClick={() => props.onBack()}>
      {`page ${props.item.id} ${props.item.message} ${props.workspaceId}`}
    </Button>
  ),
}

test('the sidebar lists the sessions by activity, then the sections, and opens one', async () => {
  const host = hostOf([session('Old', 1), session('New', 5, { status: 'working' })])
  const root = show(() => (
    <>
      <RoamSessionList
        host={host}
        client={{} as never}
        workspaceId="w1"
        onOpen={host.open}
        sections={[earlier]}
      />
      <RoamPane host={host} client={{} as never} workspaceId="w1" sections={[earlier]} />
    </>
  ))
  const rows = [...root.querySelectorAll<HTMLElement>('[data-conventional-nav-item]')]
  expect(rows.map((row) => row.textContent)).toEqual(['NewWorking', 'Old'])
  rows[1]!.click()
  flush()
  expect(host.opened()).toEqual({ kind: 'session', session: 'Old' })
  await until(() => root.textContent?.includes('Hello agent') === true)
  button(root, 'none')!.click()
  await until(() => button(root, 'page c1 m1 w1') !== undefined)
  expect(root.textContent).not.toContain('Hello agent')
  expect(button(root, 'c1')).toBeDefined()
  button(root, 'page c1 m1 w1')!.click()
  await until(() => button(root, 'page c1 m1 w1') === undefined)
})

test('a session that is not in the workspace is not opened', async () => {
  const { roam, watches } = open()
  const host = hostOf([session('Here', 1)], { kind: 'session', session: 'gone' }, roam)
  const root = show(() => <RoamPane host={host} client={{} as never} workspaceId="w1" />)
  await until(() => root.textContent?.includes('This conversation is not here') === true)
  expect(watches).toEqual([])
})

test('Roam is used only while the preference is on, and a session stays in its workspace', async () => {
  const made: string[] = []
  const { roam } = fakeRoam<RoamAgentOps>({})
  const client = {
    roam: (id: string) => {
      made.push(id)
      return roam
    },
  }
  for (const roamRuntime of [undefined, false, true]) {
    let asked = 0
    const [workspace, setWorkspace] = createSignal('w1')
    const [active, setActive] = createSignal(true)
    const { host, dispose } = createRoot((end) => ({
      dispose: end,
      host: createRoamHost({
        client,
        workspaceId: workspace,
        active,
        settings: () => ({ load: async () => ({ roamRuntime }) as never }),
        onAsked: () => {
          asked += 1
        },
      }),
    }))
    flush()
    await settle()
    host.open({ kind: 'session', session: 's' })
    flush()
    expect(host.roam() !== undefined).toBe(roamRuntime === true)
    expect(host.opened()).toEqual(roamRuntime ? { kind: 'session', session: 's' } : undefined)
    if (!roamRuntime) expect(made).toEqual([])
    setWorkspace('w2')
    flush()
    expect(host.opened()).toBeUndefined()
    // Asked for from another view: taken in its own workspace, once, and only while Roam is on.
    openRoamSession('w1', { session: 'linked', entry: 7 })
    flush()
    expect(host.opened()).toBeUndefined()
    setActive(false)
    flush()
    setActive(true)
    flush()
    await settle()
    setWorkspace('w1')
    flush()
    expect(asked).toBe(roamRuntime ? 1 : 0)
    if (roamRuntime) expect(host.opened()).toEqual({ kind: 'session', session: 'linked', entry: 7 })
    dispose()
  }
})
