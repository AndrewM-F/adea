import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RoamAgentOps } from '../../src/roam/areas'
import type { RoamSessionRow } from '@adea-ai/types/roam/sessions'
import { Files } from '@lucide/solid'

import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'

import type { RoamListSection } from '../../src/roam/areas'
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
const part = (id: string, title: string, fills?: boolean) =>
  roamSideView<RoamAgentOps>({
    id,
    title,
    icon: Files,
    ...(fills ? { fills } : {}),
    component: () => <p>{`Shown ${id}`}</p>,
  })
const escape = (at: Element) =>
  at.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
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
const failed = (error: string) => ({
  ...snapshot,
  entries: [...snapshot.entries, { id: 2, at: 2, type: 'answer', parts: [], stop: 'error', error }],
})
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

  test('a conversation still being opened does not ask what to work on', async () => {
    const { roam, watches } = fakeRoam<RoamAgentOps>({
      'roam.identity': () => ({ personId: 'me' }),
    })
    const root = show(() => <RoamAgentView roam={roam} session="s1" conversation="1" title="T" />)
    const watch = () => watches.find(({ op }) => op === 'conversation.watch')
    await until(() => watch() !== undefined)
    const opening = () => root.querySelector('[aria-label="Opening this conversation"]')
    expect(opening()).not.toBeNull()
    expect(root.textContent).not.toContain('What should we work on?')
    watch()!.handlers.onEvent({ type: 'waiting' })
    await settle()
    expect(opening()).not.toBeNull()
    watch()!.handlers.onEvent({ ...snapshot, entries: [] })
    await until(() => root.textContent?.includes('What should we work on?') === true)
    expect(opening()).toBeNull()
  })

  test('an answer that failed on the key says so and leads to the providers', async () => {
    const { roam, watches } = fakeRoam<RoamAgentOps>(
      { 'roam.identity': () => ({ personId: 'me' }) },
      ({ op, handlers }) => {
        if (op === 'conversation.watch')
          handlers.onEvent(failed('401: {"message":"Incorrect API key provided"}'))
      }
    )
    const root = show(() => <RoamAgentView roam={roam} session="s1" conversation="1" title="T" />)
    const link = () => root.querySelector('a[href="#settings/machine-providers"]')
    await until(() => root.textContent?.includes('didn’t accept your key') === true)
    expect(root.textContent).not.toContain('Incorrect API key')
    expect(link()?.textContent?.trim()).toBe('Open Providers')

    watches
      .find(({ op }) => op === 'conversation.watch')!
      .handlers.onEvent(failed('503: try later'))
    await until(() => root.textContent?.includes('503: try later') === true)
    expect(link()).toBeNull()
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

  test('focus goes into a view that is opened, and Escape takes it back to the message', async () => {
    const { roam } = open()
    const view = roamSideView<RoamAgentOps>({
      id: 'files',
      title: 'Files',
      icon: Files,
      component: () => <Input aria-label="Find" />,
    })
    const root = show(() => (
      <RoamAgentView roam={roam} session="s1" conversation="1" title="T" sideViews={[view]} />
    ))
    await until(() => root.querySelector('[data-roam-composer] textarea') !== null)
    const panel = () => root.querySelector<HTMLElement>('[data-roam-side-view]')
    button(root, 'Files')!.click()
    await until(() => panel()?.contains(document.activeElement) === true)
    await until(() => panel()!.querySelector('input') !== null)
    // A field in the view keeps its Escape.
    escape(panel()!.querySelector('input')!)
    await settle()
    expect(panel()).not.toBeNull()
    escape(panel()!)
    await until(() => panel() === null)
    expect(document.activeElement?.closest('[data-roam-composer]')).not.toBeNull()
  })

  test('a link opens its view, and one that fills can take the conversation’s place', async () => {
    const { roam } = open()
    const [side, setSide] = createSignal<string | undefined>('views')
    const root = show(() => (
      <RoamAgentView
        roam={roam}
        session="s1"
        conversation="1"
        title="T"
        side={side()}
        sideViews={[part('files', 'Files'), part('views', 'Views', true)]}
      />
    ))
    await until(() => root.textContent?.includes('Shown views') === true)
    button(root, 'Expand views')!.click()
    flush()
    expect(button(root, 'Show the conversation')?.getAttribute('aria-pressed')).toBe('true')
    // The conversation keeps its place in the page: only what lies over it changed.
    expect(root.textContent).toContain('Shown views')
    setSide('files')
    await until(() => root.textContent?.includes('Shown files') === true)
    expect(button(root, 'Expand files')).toBeUndefined()
  })

  test('offers the views in one menu too, for a pane without room for their buttons', async () => {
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
    await until(() => button(root, 'Views of this session') !== undefined)
    const trigger = button(root, 'Views of this session')!
    trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    trigger.click()
    await until(() => document.querySelector('[role=menuitem]') !== null)
    const item = document.querySelector<HTMLElement>('[role=menuitem]')!
    expect(item.textContent).toBe('Files')
    item.focus()
    item.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await until(() => root.textContent?.includes('Files of s1') === true)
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
    expect(roamStatus({ ...state, status: 'waiting' }, true).label).toBe('Reconnecting')
    expect(roamStatus({ ...state, live: { ...idle, failure: { reason: 'no_model' } } }).label).toBe(
      'Stopped by an error'
    )
    expect(roamStatus({ ...state, live: { ...idle, failure: { reason: 'aborted' } } }).label).toBe(
      'Ready'
    )
    expect(othersHere(people(1, 'me'), 'me')).toBeUndefined()
    expect(othersHere(people(5, 'me', 'Ada', 'Bo'), 'me')).toBe('Ada, Bo and 2 more also here')
  })
})

const flat = (): Followed => ({ value: () => undefined, ended: () => undefined, retry: () => {} })
type Followed = RoamHost['sessions']
const hostOf = (
  sessions: RoamSessionRow[],
  first?: RoamOpened,
  roam = open().roam,
  needsYou: readonly string[] = []
) => {
  const [opened, setOpened] = createSignal<RoamOpened | undefined>(first)
  const host: RoamHost = {
    roam: () => roam,
    sessions: { ...flat(), value: () => ({ sessions }) },
    needsYou: () => new Set(needsYou),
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

/** A client whose workspaces this machine serves, or stops serving. */
function servedClient(served: boolean) {
  let port: object | undefined = served ? {} : undefined
  const listeners = new Set<(workspace: string) => void>()
  return {
    client: {
      localAgentPort: () => port,
      onLocalAgentChange: (listener: (workspace: string) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      readLegacyArchive: async () => Response.json({ source: 'legacy_archive', value: [] }),
    } as never,
    serve(next: boolean) {
      port = next ? {} : undefined
      for (const listener of listeners) listener('w1')
      flush()
    },
  }
}

test('this computer’s earlier conversations are listed only in its own workspace', async () => {
  const { client, serve } = servedClient(false)
  const root = show(() => (
    <RoamSessionList host={hostOf([])} client={client} workspaceId="w1" onOpen={() => {}} />
  ))
  await settle()
  expect(root.textContent).not.toContain('Earlier conversations')
  serve(true)
  await until(() => root.textContent?.includes('None on this computer') === true)
  expect(root.textContent).toContain('Earlier conversations')
  serve(false)
  expect(root.textContent).not.toContain('Earlier conversations')
})

test('the sidebar lists the sessions by activity, then the sections, and opens one', async () => {
  const host = hostOf([session('Old', 1), session('New', 5, { status: 'working' })])
  const root = show(() => (
    <>
      <RoamSessionList
        host={host}
        client={servedClient(true).client}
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

test('a session that leaves the sidebar leaves the keyboard on the next one', async () => {
  const [sessions, setSessions] = createSignal([session('A', 3), session('B', 2), session('C', 1)])
  const host: RoamHost = {
    ...hostOf([]),
    sessions: { ...flat(), value: () => ({ sessions: sessions() }) },
  }
  const { client } = servedClient(false)
  const root = show(() => (
    <RoamSessionList host={host} client={client} workspaceId="w1" onOpen={host.open} />
  ))
  await settle()
  const row = (name: string) =>
    [...root.querySelectorAll<HTMLElement>('[data-conventional-nav-item]')].find(
      (each) => each.textContent === name
    )
  row('B')!.focus()
  setSessions((all) => all.filter(({ id }) => id !== 'B'))
  await until(() => row('B') === undefined)
  await until(() => document.activeElement === row('C'))
})

test('a session whose agent waits for the person says so in its row and its header', async () => {
  const sessions = [session('Asks', 5, { status: 'working' }), session('Other', 1)]
  const host = hostOf(sessions, { kind: 'session', session: 'Asks' }, undefined, ['Asks'])
  const root = show(() => (
    <>
      <RoamSessionList
        host={host}
        client={servedClient(false).client}
        workspaceId="w1"
        onOpen={host.open}
      />
      <RoamPane host={host} client={{} as never} workspaceId="w1" />
    </>
  ))
  const rows = [...root.querySelectorAll<HTMLElement>('[data-conventional-nav-item]')]
  expect(rows.map((row) => row.textContent)).toEqual(['AsksNeeds you', 'Other'])
  const status = () => root.querySelector('[data-roam-session] [role="status"]')?.textContent
  await until(() => status() === 'Needs you')
  host.open({ kind: 'session', session: 'Other' })
  await until(() => status() === 'Ready')
})

test('a session that is not in the workspace is not opened', async () => {
  const { roam, watches } = open()
  const host = hostOf([session('Here', 1)], { kind: 'session', session: 'gone' }, roam)
  const root = show(() => <RoamPane host={host} client={{} as never} workspaceId="w1" />)
  await until(() => root.textContent?.includes('This conversation is not here') === true)
  expect(watches).toEqual([])
})

test('Roam is used only while the workspace has one, and a session stays in its workspace', async () => {
  const { roam } = fakeRoam<RoamAgentOps>({})
  for (const served of [false, true]) {
    let asked = 0
    const [workspace, setWorkspace] = createSignal('w1')
    const { host, dispose } = createRoot((end) => ({
      dispose: end,
      host: createRoamHost({
        roam: () => (served ? roam : undefined),
        workspaceId: workspace,
        onAsked: () => {
          asked += 1
        },
      }),
    }))
    flush()
    await settle()
    host.open({ kind: 'session', session: 's' })
    flush()
    expect(host.roam() !== undefined).toBe(served)
    expect(host.opened()).toEqual(served ? { kind: 'session', session: 's' } : undefined)
    setWorkspace('w2')
    flush()
    expect(host.opened()).toBeUndefined()
    // Asked for from another view: taken in its own workspace, once, and only while Roam is on.
    openRoamSession('w1', { session: 'linked', entry: 7 })
    flush()
    expect(host.opened()).toBeUndefined()
    setWorkspace('w1')
    flush()
    expect(asked).toBe(served ? 1 : 0)
    if (served) expect(host.opened()).toEqual({ kind: 'session', session: 'linked', entry: 7 })
    dispose()
  }
})

test('the session list is not read again when only the other services changed', async () => {
  const { roam } = fakeRoam<RoamAgentOps>({})
  const opened: string[] = []
  const counted = {
    ...roam,
    watch: ((...input: Parameters<typeof roam.watch>) => {
      opened.push(input[0])
      return roam.watch(...input)
    }) as typeof roam.watch,
  }
  const [services, setServices] = createSignal({ roam: counted })
  const dispose = createRoot((end) => {
    createRoamHost({ roam: () => services().roam, workspaceId: () => 'w1', onAsked: () => {} })
    return end
  })
  flush()
  expect(opened.toSorted()).toEqual(['inbox.watch', 'sessions.list'])
  setServices({ roam: counted })
  flush()
  expect(opened.toSorted()).toEqual(['inbox.watch', 'sessions.list'])
  dispose()
})

test('a deleted session leaves the list at once and is deleted when its Undo ends', async () => {
  const { deleteRoamSession } = await import('../../src/roam/session-row-menu')
  const { Toaster } = await import('@adea-ai/ui/components/ui/toast')
  let fail = false
  const { roam, made } = fakeRoam<RoamAgentOps>({
    'sessions.remove': () => {
      if (fail) throw new Error('no')
      return {}
    },
  })
  show(() => <Toaster />)
  const hidden: boolean[] = []
  deleteRoamSession(roam, { id: 'a', name: 'Kept' }, (value) => hidden.push(value))
  await until(() => button(document.body, 'Undo') !== undefined)
  button(document.body, 'Undo')!.click()
  await settle()
  expect(hidden).toEqual([true, false])
  // Its toast leaves with it: one that stayed held back the toasts, and the deletes, after it.
  await until(() => button(document.body, 'Undo') === undefined, 'the toast to leave')
  expect(made).toEqual([])

  deleteRoamSession(roam, { id: 'b', name: 'Gone' }, (value) => hidden.push(value))
  await until(() => button(document.body, 'Undo') !== undefined)
  // The window can close before the time to undo is over.
  window.dispatchEvent(new Event('pagehide'))
  expect(made).toEqual([{ op: 'sessions.remove', input: { session: 'b' } }])
  await settle()
  expect(made).toHaveLength(1)
})
