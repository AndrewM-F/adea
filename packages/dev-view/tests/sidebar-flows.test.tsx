// Flows of the Dev sidebar that a person can interrupt, repeat or run on another machine's rows.
import { afterAll, afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { delegateEvents, render } = await import('@solidjs/web')
delegateEvents(['click', 'focusin', 'pointerover'])
const { toast } = await import('@adea-ai/ui/components/ui/toast')
const { createRoot, createSignal, flush } = await import('solid-js')
const { workspaceStore } = await import('@adea-ai/state')
const { DevWorkspaceSidebar } = await import('../src/sidebar/dev-workspace-sidebar')
const { createDevPendingStarts } = await import('../src/sidebar/pending-starts')
const { DEV_NAV_MARKS_STORAGE_KEY, emptyDevNavMarks, readDevNavMarks } =
  await import('../src/sidebar/nav-marks')
const { setDevSessionLayout } = await import('../src/layout/session-layout')
const { reportSessionPanes } = await import('../src/layout/session-panes')
const { pause, sidebarChunksLoaded } = await import('./until')
await sidebarChunksLoaded()

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
let dispose: (() => void) | undefined
beforeEach(() => {
  jest.useFakeTimers()
  localStorage.clear()
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  jest.useRealTimers()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const PROJECT = '00000000-0000-4000-8000-0000000000a1'

const settle = async (ticks = 12) => {
  for (let tick = 0; tick < ticks; tick += 1) await pause(5)
}

type Body = Record<string, unknown>
type Answer = (body: Body) => unknown
/** Thrown by a handler: the runtime refuses the command. */
class Refusal extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

const primary = (id: string, repoId: string) => ({
  id,
  projectId: PROJECT,
  kind: 'primary',
  repoId,
  canonicalRoot: `/work/${repoId}`,
  headRef: 'refs/heads/main',
  generation: 1,
  version: 1,
})
const managed = (id: string, branch: string, repoId = 'repo-1') => ({
  id,
  projectId: PROJECT,
  kind: 'managed',
  provenance: 'adea',
  repoId,
  canonicalRoot: `/work/trees/${id}`,
  branchRef: `refs/heads/${branch}`,
  generation: 1,
  version: 1,
})
const session = (id: string, worktreeId: string, title: string) => ({
  id,
  title,
  worktreeId,
  state: 'active' as const,
  generation: 1,
  executionMode: 'worktree' as 'worktree' | 'local',
})

function mount(
  options: {
    answers?: Record<string, Answer>
    worktrees?: readonly unknown[]
    sessions?: readonly ReturnType<typeof session>[]
    selected?: string
    tabs?: boolean
    repoIds?: readonly string[]
    host?: Record<string, unknown>
    props?: Record<string, unknown>
  } = {}
) {
  const calls: { operation: string; body: Body }[] = []
  const execute = async (command: DevCommand): Promise<DevReply> => {
    const body = command.body as Body
    calls.push({ operation: command.operation, body })
    const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
    const answer = options.answers?.[command.operation]
    try {
      if (answer) return { ...base, ok: true, value: await answer(body) } as DevReply
      if (command.operation === 'dev.worktree.list')
        return {
          ...base,
          ok: true,
          value: { items: options.worktrees ?? [primary('wt-main', 'repo-1')] },
        } as DevReply
      return { ...base, ok: true, value: { items: [] } } as DevReply
    } catch (error) {
      if (!(error instanceof Refusal)) throw error
      return {
        ...base,
        ok: false,
        error: { code: error.code, message: error.message, retryable: false },
      } as DevReply
    }
  }
  const container = document.createElement('div')
  const tabsMount = document.createElement('div')
  document.body.append(container, tabsMount)
  setDevSessionLayout(options.tabs ? 'horizontal' : 'vertical')
  const pendingStarts = createRoot(() => createDevPendingStarts())
  const [selectedSession, setSelectedSession] = createSignal(options.selected ?? '')
  const [selectedProject, setSelectedProject] = createSignal(PROJECT)
  const [sessions, setSessions] = createSignal(options.sessions ?? [])
  const selected: [string, string | null][] = []
  const announced: string[] = []
  let tabs: { closeSelected(): boolean } | undefined
  const close = render(
    () => (
      <DevWorkspaceSidebar
        runtime={{ execute } as never}
        scope={SCOPE}
        bindings={[
          {
            id: PROJECT,
            name: 'App',
            repository: 'repo-1',
            repoIds: options.repoIds ?? ['repo-1'],
            branch: 'main',
            source: 'local_repo',
            version: 1,
            sessions: sessions(),
          },
        ]}
        bindingsLoaded
        host={{
          activeWorkspaceId: SCOPE.workspaceId,
          projects: [{ id: PROJECT, name: 'App', sortOrder: 0 }],
          ...options.host,
        }}
        selectedProjectId={selectedProject()}
        selectedSessionId={selectedSession()}
        compactOpen={false}
        onOpenChange={() => undefined}
        wideViewportAtLoad
        pendingStarts={pendingStarts}
        {...(options.tabs ? { sessionTabsMount: tabsMount } : {})}
        onSelectSession={(projectId, sessionId) => {
          selected.push([projectId, sessionId])
          setSelectedProject(projectId)
          setSelectedSession(sessionId ?? '')
        }}
        onBindingsChanged={() => Promise.resolve()}
        registerSessionTabs={(api) => {
          tabs = api
        }}
        announce={(text) => announced.push(text)}
        {...options.props}
      />
    ),
    container
  )
  dispose = () => {
    close()
    container.remove()
    tabsMount.remove()
  }
  return {
    calls,
    container,
    tabsMount,
    selected,
    announced,
    setSessions,
    open: setSelectedSession,
    tabs: () => tabs,
  }
}
const leafRow = (view: ReturnType<typeof mount>, id: string) =>
  view.container.querySelector<HTMLElement>(`[data-leaf-id="${id}"]`)
const projectRow = (view: ReturnType<typeof mount>, id: string) =>
  view.container.querySelector<HTMLElement>(`[data-project-id="${id}"]`)!
const selectedRow = (view: ReturnType<typeof mount>) =>
  view.container.querySelector('[data-leaf-id][aria-selected="true"]')
const press = async (element: Element | null | undefined, ticks?: number) => {
  expect(element).toBeTruthy()
  ;(element as HTMLElement).click()
  flush()
  await settle(ticks)
}
const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
    item.textContent?.includes(label)
  )
const WORKTREES_ON = {
  gitbutler: { state: 'missing' },
  testedVersion: '0.23.2',
  downloadMb: 60,
  install: { state: 'idle' },
  worktrees: true,
  worktreesLocked: false,
  consent: 'accepted',
  sessionBranches: [],
}
const FOLDERS = [
  { id: 'f-main', projectId: PROJECT, hostId: 'local', path: '/work/app', repoId: 'repo-1' },
  { id: 'f-docs', projectId: PROJECT, hostId: 'local', path: '/work/docs', repoId: 'repo-2' },
]
const machineAnswers = (
  terminals: readonly unknown[],
  attached: boolean
): Record<string, Answer> => ({
  'dev.machine.list': () => ({ items: [{ name: 'devbox', state: 'connected' }] }),
  'dev.machine.roots': () => ({
    items: [
      { id: 'root-1', machine: 'devbox', label: 'adea', path: '/srv/adea', runtimeSessionId: 's1' },
    ],
  }),
  'dev.terminal.list': () => ({ items: terminals }),
  'dev.project.folderList': () => ({
    items: attached
      ? [
          FOLDERS[0],
          {
            id: 'f-box',
            projectId: PROJECT,
            hostId: 'ssh:devbox',
            path: '/srv/adea',
            rootId: 'root-1',
          },
        ]
      : [FOLDERS[0]],
  }),
})
const form = () => document.querySelector<HTMLFormElement>('[role="dialog"] form')
const popoverForm = () => document.querySelector<HTMLFormElement>('[data-slot="dev-new-worktree"]')
const dialogButton = (label: string) =>
  [...document.querySelectorAll('[role="dialog"] button')].find(
    (candidate) => candidate.textContent?.trim() === label
  )
const typeInto = (input: HTMLInputElement, value: string) => {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}
const submit = async (target: HTMLFormElement | null) => {
  target!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
}
const escape = async () => {
  document.activeElement!.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
  )
  await settle()
}

/** The project's two folders here, each a row of its own. */
const otherFolder = (options: Parameters<typeof mount>[0] = {}) =>
  mount({
    repoIds: ['repo-1', 'repo-2'],
    worktrees: [
      primary('wt-main', 'repo-1'),
      primary('wt-docs', 'repo-2'),
      managed('wt-1', 'one'),
      managed('wt-2', 'two', 'repo-2'),
    ],
    ...options,
    answers: {
      'dev.project.folderList': () => ({ items: FOLDERS }),
      'dev.session.create': () => ({ id: 'ses-new', generation: 1 }),
      'dev.gitbutler.status': () => WORKTREES_ON,
      ...options.answers,
    },
  })

describe("a row of the project's other folder (adea#326) acts on the project", () => {
  test('a worktree with no session starts one in the project', async () => {
    const view = otherFolder()
    await settle()
    await press(leafRow(view, 'wt-2'))
    const created = view.calls.find((call) => call.operation === 'dev.session.create')
    expect(created?.body).toMatchObject({ projectId: PROJECT, worktreeId: 'wt-2' })
    expect(view.selected).toEqual([
      [PROJECT, null],
      [PROJECT, 'ses-new'],
    ])
  })

  test('its session opens in a new window, and closes, under the project', async () => {
    const opened: unknown[] = []
    const view = otherFolder({
      tabs: true,
      sessions: [session('ses-2', 'wt-2', 'Two')],
      selected: 'ses-2',
      props: { openInNewWindow: (target: unknown) => opened.push(target) },
    })
    await settle()
    const tab = view.tabsMount.querySelector('[data-dev-session-tab="wt-2"]')!
    tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await settle()
    await press(menuItem('Open in new window'))
    expect(opened).toMatchObject([{ projectId: PROJECT, sessionId: 'ses-2' }])
    view.tabs()?.closeSelected()
    await settle()
    expect(view.selected).toEqual([[PROJECT, null]])
  })

  test('its session names its branch to the chat', async () => {
    const shown: unknown[] = []
    otherFolder({
      tabs: true,
      sessions: [session('ses-2', 'wt-2', 'Two')],
      selected: 'ses-2',
      props: { onSelectedLeafChange: (leaf: unknown) => shown.push(leaf) },
    })
    await settle()
    expect(shown.at(-1)).toEqual({ projectId: PROJECT, projectName: 'App', branch: 'two' })
  })

  test('Files shows its own folder when the row is clicked, and while no session is open', async () => {
    const browsed: (string | undefined)[] = []
    const checkouts: (string | undefined)[] = []
    const view = otherFolder({
      tabs: true,
      props: {
        onBrowseCheckoutChange: (id?: string) => browsed.push(id),
        onProjectCheckoutChange: (id?: string) => checkouts.push(id),
      },
    })
    await settle()
    expect(checkouts.at(-1)).toBe('wt-main')
    projectRow(view, 'instance:f-docs').click()
    flush()
    expect(browsed).toContain('wt-docs')
    await settle()
    expect(checkouts.at(-1)).toBe('wt-docs')
  })

  test('each row reopens on the session it last showed', async () => {
    const view = otherFolder({
      tabs: true,
      worktrees: [
        primary('wt-main', 'repo-1'),
        primary('wt-docs', 'repo-2'),
        managed('wt-1', 'one'),
        managed('wt-2', 'two', 'repo-2'),
        managed('wt-3', 'three'),
        managed('wt-4', 'four', 'repo-2'),
      ],
      sessions: [
        session('ses-1', 'wt-1', 'One'),
        session('ses-3', 'wt-3', 'Three'),
        session('ses-2', 'wt-2', 'Two'),
        session('ses-4', 'wt-4', 'Four'),
      ],
      selected: 'ses-1',
    })
    await settle()
    const order = [PROJECT, 'instance:f-docs']
    // Both of a row's sessions are shown in turn, so whichever it lists first is not the last one.
    for (const [rowId, tabs] of [
      [order[0], ['wt-1', 'wt-3']],
      [order[1], ['wt-2', 'wt-4']],
    ] as const)
      for (const last of tabs) {
        const other = rowId === order[0] ? order[1] : order[0]
        await press(projectRow(view, rowId!))
        await press(view.tabsMount.querySelector(`[data-dev-session-tab="${last}"]`))
        const shown = view.selected.at(-1)
        await press(projectRow(view, other!))
        await press(projectRow(view, rowId!))
        expect(view.selected.at(-1)).toEqual(shown!)
      }
  })
})

test('a double click on a worktree with no session starts one session', async () => {
  let answer: (() => void) | undefined
  const view = mount({
    worktrees: [primary('wt-main', 'repo-1'), managed('wt-1', 'one')],
    answers: {
      'dev.session.create': async () => {
        await new Promise<void>((resolve) => (answer = resolve))
        return { id: 'ses-new', generation: 1 }
      },
    },
  })
  await settle()
  await press(leafRow(view, 'wt-1'))
  await press(leafRow(view, 'wt-1'))
  answer?.()
  await settle()
  expect(view.calls.filter((call) => call.operation === 'dev.session.create')).toHaveLength(1)
  expect(view.selected.at(-1)).toEqual([PROJECT, 'ses-new'])
})

/** `wt-1` has no session and cannot start one; `wt-2` has one. */
const failingStart = (failed?: Promise<void>) =>
  mount({
    worktrees: [primary('wt-main', 'repo-1'), managed('wt-1', 'one'), managed('wt-2', 'two')],
    sessions: [session('ses-2', 'wt-2', 'Two')],
    answers: {
      'dev.gitbutler.status': () => WORKTREES_ON,
      'dev.worktree.create': () => ({ worktree: { id: 'wt-new' } }),
      'dev.session.create': async (body) => {
        if (body.worktreeId === 'wt-1') {
          await failed
          throw new Refusal('not_found', 'The folder is gone.')
        }
        return { id: 'ses-new', generation: 1 }
      },
    },
  })

describe('a worktree whose session does not start', () => {
  test('does not stay the selected row once another session is opened', async () => {
    const view = failingStart()
    await settle()
    await press(leafRow(view, 'wt-1'))
    expect(selectedRow(view)?.getAttribute('data-leaf-id')).toBe('wt-1')
    // Opened from elsewhere (a notification, a link, Archived sessions).
    view.open('ses-2')
    await settle()
    expect(selectedRow(view)?.getAttribute('data-leaf-id')).toBe('wt-2')
  })

  test('keeps its row selected while it starts, until New session opens one', async () => {
    let fail!: () => void
    const view = failingStart(new Promise((resolve) => (fail = resolve)))
    await settle()
    await press(leafRow(view, 'wt-1'))
    // With no session chosen, the project's first live one is on show meanwhile.
    view.open('ses-2')
    await settle()
    expect(selectedRow(view)?.getAttribute('data-leaf-id')).toBe('wt-1')
    await press(projectRow(view, PROJECT).querySelector('[aria-label^="New session"]'))
    expect(view.selected.at(-1)).toEqual([PROJECT, 'ses-new'])
    expect(selectedRow(view)).toBeNull()
    fail()
    await settle()
  })
})

/** Marks as another window (or an earlier run) left them. */
const storeMarks = (marks: Record<string, readonly string[]>) =>
  localStorage.setItem(
    DEV_NAV_MARKS_STORAGE_KEY,
    JSON.stringify({ [SCOPE.workspaceId]: { ...emptyDevNavMarks, ...marks } })
  )

describe('pins, unread marks and closed tabs', () => {
  const TWO = {
    worktrees: [primary('wt-main', 'repo-1'), managed('wt-1', 'one'), managed('wt-2', 'two')],
    sessions: [session('ses-1', 'wt-1', 'One'), session('ses-2', 'wt-2', 'Two')],
    selected: 'ses-1',
    answers: { 'dev.gitbutler.status': () => WORKTREES_ON },
  }

  test('closing a tab opens its neighbour and reads it', async () => {
    storeMarks({ unreadLeaves: ['wt-2'] })
    const view = mount({ ...TWO, tabs: true })
    await settle()
    expect(view.tabs()?.closeSelected()).toBe(true)
    expect(view.selected).toEqual([[PROJECT, 'ses-2']])
    expect(readDevNavMarks(SCOPE.workspaceId, localStorage)).toMatchObject({
      unreadLeaves: [],
      closedWorktreeTabs: ['wt-1'],
    })
  })

  test('a mark made here keeps the ones another window made since', async () => {
    storeMarks({ unreadLeaves: ['wt-2'] })
    const view = mount(TWO)
    await settle()
    // Another window pinned one row and read the other.
    storeMarks({ pinnedLeaves: ['wt-1'] })
    leafRow(view, 'wt-2')!.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    )
    await settle()
    await press(menuItem('Pin'))
    expect(readDevNavMarks(SCOPE.workspaceId, localStorage)).toMatchObject({
      pinnedLeaves: ['wt-1', 'wt-2'],
      unreadLeaves: [],
    })
  })
})

describe('a dialog closed while its work is still running', () => {
  const WORKTREES = [primary('wt-main', 'repo-1'), managed('wt-1', 'one'), managed('wt-2', 'two')]
  for (const refused of [false, true])
    test(`never closes the next one${refused ? ', and its refusal is said' : ''}`, async () => {
      const said = spyOn(toast, 'error').mockImplementation(() => 1)
      let finish: (() => void) | undefined
      const view = mount({
        worktrees: WORKTREES,
        answers: {
          'dev.gitbutler.status': () => WORKTREES_ON,
          'dev.worktree.rename': async () => {
            await new Promise<void>((resolve) => (finish = resolve))
            if (refused) throw new Refusal('invalid_state', 'The title could not be kept.')
            return {}
          },
        },
      })
      const rename = async (id: string) => {
        leafRow(view, id)!.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
        )
        await settle()
        await press(menuItem('Rename'))
      }
      await settle()
      await rename('wt-1')
      await submit(form())
      await escape()
      expect(form()).toBeNull()
      await rename('wt-2')
      typeInto(form()!.querySelector('input')!, 'typed')
      finish?.()
      await settle()
      expect(form()?.querySelector('input')?.value).toBe('typed')
      const titles = said.mock.calls.map(([title]) => title)
      said.mockRestore()
      expect(titles).toEqual(refused ? ['The title could not be kept.'] : [])
    })

  test('the New worktree shortcut opens its popover with worktrees off, ready to type', async () => {
    let shortcut: (() => void) | undefined
    const view = mount({
      answers: { 'dev.gitbutler.status': () => ({ ...WORKTREES_ON, worktrees: false }) },
      props: { registerNewWorktree: (open: () => void) => (shortcut = open) },
    })
    const row = () => view.container.querySelector('[data-slot="dev-new-worktree-row"]')
    await settle()
    expect(row()).toBeNull()
    shortcut!()
    await settle()
    const name = popoverForm()?.querySelector('input')
    expect(name).toBeTruthy()
    expect(document.activeElement).toBe(name!)
    await escape()
    expect(popoverForm()).toBeNull()
    expect(row()).toBeNull()
  })

  test('the New worktree popover keeps what was typed after it was opened again', async () => {
    let finish: (() => void) | undefined
    const view = mount({
      answers: {
        'dev.gitbutler.status': () => WORKTREES_ON,
        'dev.worktree.create': async () => {
          await new Promise<void>((resolve) => (finish = resolve))
          return { worktree: { id: 'wt-new' } }
        },
      },
    })
    const open = () => press(view.container.querySelector('[data-slot="dev-new-worktree-row"]'))
    await settle()
    await open()
    await submit(popoverForm())
    await escape()
    expect(popoverForm()).toBeNull()
    await open()
    typeInto(popoverForm()!.querySelector('input')!, 'typed')
    finish?.()
    await settle()
    expect(popoverForm()?.querySelector('input')?.value).toBe('typed')
  })

  test('Remove project stays the same dialog when the terminals on its machine are read', async () => {
    let finish: (() => void) | undefined
    const machine = machineAnswers([{ id: 't1', generation: 1, state: 'running' }], true)
    const view = mount({
      host: { onDeleteProject: async () => undefined },
      answers: {
        ...machine,
        'dev.terminal.list': async (body) => {
          if (body.worktreeId) await new Promise<void>((resolve) => (finish = resolve))
          return machine['dev.terminal.list']!(body)
        },
      },
    })
    await settle()
    projectRow(view, PROJECT).dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    )
    await settle()
    await press(menuItem('Remove project'))
    const dialog = document.querySelector('[role="alertdialog"]')!
    expect(dialog.textContent).not.toContain('still running')
    finish?.()
    await settle()
    expect(dialog.isConnected).toBe(true)
    expect(dialog.textContent).toContain('1 terminal on devbox still running')
  })

  test('terminals left running stay so when the dialog is opened again meanwhile', async () => {
    let finish: (() => void) | undefined
    const view = mount({
      host: { onDeleteProject: () => new Promise<void>((resolve) => (finish = resolve)) },
      answers: machineAnswers([{ id: 't1', generation: 1, state: 'running' }], true),
    })
    await settle()
    const open = async () => {
      projectRow(view, PROJECT).dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
      )
      await settle()
      await press(menuItem('Remove project'))
      return document.querySelector('[role="alertdialog"]')!
    }
    const dialog = await open()
    await press(dialog.querySelector('[data-dev-confirm-option] input'))
    await press([...dialog.querySelectorAll('button')].at(-1))
    await escape()
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    await open()
    finish!()
    await settle()
    expect(view.calls.some((call) => call.operation === 'dev.terminal.terminate')).toBe(false)
  })
})

describe('a program that waits in a folder on a machine', () => {
  const waiting = {
    id: 't1',
    worktreeId: 'root-1',
    state: 'running',
    agentStatus: { state: 'blocked', kind: 'permission' },
  }
  for (const attached of [false, true])
    test(`shows its dot and what it waits for ${attached ? 'under its project' : 'under its machine'}`, async () => {
      const view = mount({ answers: machineAnswers([waiting], attached) })
      await settle()
      const row = leafRow(view, 'root-1')!
      expect(row.textContent).toContain('Needs you: A program is waiting for your approval')
      // The row that lists it wears the dot too: collapsed, and in the tabs layout, that is all
      // there is to see.
      expect(
        view.container.querySelectorAll('[data-slot="workspace-nav-needs-you-dot"]')
      ).toHaveLength(1)
    })
})

test('a project whose folder on a machine is refused is not left in the workspace', async () => {
  const projects = new Set<string>()
  let openAdd: ((machine?: string) => void) | undefined
  mount({
    answers: {
      ...machineAnswers([], false),
      'dev.project.folderAdd': () => {
        throw new Refusal('invalid_state', 'That folder is not a git repository.')
      },
    },
    host: {
      onCreateProject: async () => {
        projects.add('new')
        return 'new'
      },
      onDeleteProject: async (id: string) => {
        projects.delete(id)
      },
    },
    props: {
      registerAddProject: (open: (machine?: string) => void) => {
        openAdd = open
      },
    },
  })
  await settle()
  openAdd!('devbox')
  await settle()
  const folder = [...document.querySelectorAll('[role="dialog"] button')].find((button) =>
    button.textContent?.includes('/srv/adea')
  )
  await press(folder)
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  expect([...projects]).toEqual([])
})

test('a folder on a machine can be added again once its project was removed', async () => {
  const machine = machineAnswers([], false)
  const GONE = '00000000-0000-4000-8000-0000000000a9'
  const held = { id: 'f-gone', projectId: GONE, hostId: 'ssh:devbox', path: '/srv/adea' }
  let folders: unknown[] = [FOLDERS[0], { ...held, rootId: 'root-1' }]
  const bound: unknown[] = []
  let openAdd: ((machine?: string) => void) | undefined
  mount({
    answers: {
      ...machine,
      'dev.project.folderList': () => ({ items: folders }),
      'dev.project.folderRemove': (body) => {
        folders = folders.filter((folder) => (folder as { id: string }).id !== body.folderId)
        return {}
      },
      // As the host answers: a folder is in one project at a time.
      'dev.project.folderAdd': (body) => {
        if (folders.length > 1)
          throw new Refusal('identity_mismatch', 'that folder is already in another project')
        bound.push(body)
        return {}
      },
    },
    host: { onCreateProject: async () => 'new', onDeleteProject: async () => undefined },
    props: {
      registerAddProject: (open: (machine?: string) => void) => {
        openAdd = open
      },
    },
  })
  await settle()
  openAdd!('devbox')
  await settle()
  await press(
    [...document.querySelectorAll('[role="dialog"] button')].find((button) =>
      button.textContent?.includes('/srv/adea')
    )
  )
  expect(bound).toEqual([{ projectId: 'new', machineRootId: 'root-1' }])
})

test('a paired machine that does not answer holds up nothing on this computer', async () => {
  const view = mount({
    worktrees: [primary('wt-main', 'repo-1'), managed('wt-1', 'one')],
    answers: { 'dev.peer.list': () => new Promise(() => undefined) },
  })
  await settle()
  expect(leafRow(view, 'wt-1')).not.toBeNull()
})

test('a tab whose worktree was renamed is named for it, not for its pane', async () => {
  const view = mount({
    tabs: true,
    worktrees: [primary('wt-main', 'repo-1'), managed('wt-1', 'one'), managed('wt-2', 'two')].map(
      (item) => (item.id === 'wt-1' ? { ...item, title: 'Checkout flow' } : item)
    ),
    sessions: [session('ses-1', 'wt-1', 'One'), session('ses-2', 'wt-2', 'Two')],
    selected: 'ses-1',
    answers: { 'dev.gitbutler.status': () => WORKTREES_ON },
  })
  reportSessionPanes('ses-1', [{ leafId: 'pane-1', terminalId: 'term-1' }], 'pane-1')
  reportSessionPanes('ses-2', [{ leafId: 'pane-2', terminalId: 'term-2' }], 'pane-2')
  await settle()
  const label = (id: string) =>
    view.tabsMount.querySelector(`[data-dev-session-tab="${id}"]`)?.textContent
  expect(label('wt-1')).toContain('Checkout flow')
  expect(label('wt-2')).toContain('Terminal')
})

test("a session's own title does not name its tab: its pane does", async () => {
  const view = mount({
    tabs: true,
    sessions: [{ ...session('ses-1', 'wt-main', 'One'), executionMode: 'local' }],
    selected: 'ses-1',
    answers: { 'dev.gitbutler.status': () => ({ ...WORKTREES_ON, worktrees: false }) },
  })
  reportSessionPanes('ses-1', [{ leafId: 'pane-1', terminalId: 'term-1' }], 'pane-1')
  await settle()
  const tab = view.tabsMount.querySelector('[data-dev-session-tab]')?.textContent
  expect(tab).toContain('Terminal')
  expect(tab).not.toContain('One')
})

test('a double click on a row renames it, and one on its buttons does not', async () => {
  const view = mount({
    worktrees: [primary('wt-main', 'repo-1'), managed('wt-1', 'one')],
    sessions: [session('ses-1', 'wt-1', 'One')],
    answers: { 'dev.gitbutler.status': () => WORKTREES_ON },
  })
  await settle()
  const row = leafRow(view, 'wt-1')!
  const double = async (target: Element) => {
    target.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    await settle()
  }
  await double(row.querySelector('[data-row-action="archive"]')!)
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  await double(row)
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Rename one')
})

test('New session starts when the name picked for its branch is taken', async () => {
  const branches: unknown[] = []
  const view = mount({
    answers: {
      'dev.gitbutler.status': () => WORKTREES_ON,
      'dev.worktree.create': (body) => {
        branches.push(body.branchName)
        // As the host answers for a branch a deleted worktree left behind.
        if (branches.length === 1)
          throw new Refusal('name_collision', `branch already exists: ${String(body.branchName)}`)
        return { worktree: managed('wt-new', String(body.branchName)) }
      },
      'dev.session.create': () => ({ id: 'ses-new', generation: 1 }),
    },
  })
  await settle()
  await press(projectRow(view, PROJECT).querySelector('[data-row-action="create"]'), 40)
  expect(branches).toHaveLength(2)
  expect(branches[1]).not.toBe(branches[0])
  expect(view.selected.at(-1)).toEqual([PROJECT, 'ses-new'])
})

test('a group another window changed can be renamed on the second try', async () => {
  let group = { id: 'g', name: 'Release', pinned: false, order: 0, version: 1, members: [] }
  const view = mount({
    answers: {
      'dev.sessionGroup.list': () => ({ items: [group] }),
      'dev.sessionGroup.put': (body) => {
        if (body.expectedVersion !== group.version)
          throw new Refusal('stale_version', 'the group changed')
        group = { ...group, name: String(body.name), version: group.version + 1 }
        return group
      },
    },
  })
  await settle()
  await press(view.container.querySelector('[aria-label="Release options"]'))
  await press(menuItem('Rename'))
  // Another window pins it meanwhile.
  group = { ...group, pinned: true, version: 2 }
  typeInto(form()!.querySelector('input')!, 'Launch')
  await submit(form())
  expect(group.name).toBe('Release')
  await submit(form())
  expect(group).toMatchObject({ name: 'Launch', pinned: true })
  expect(form()).toBeNull()
})

test('a worktree another window renamed can be renamed on the second try', async () => {
  let worktree = { ...managed('wt-1', 'one'), title: 'First' }
  const view = mount({
    answers: {
      'dev.gitbutler.status': () => WORKTREES_ON,
      'dev.worktree.list': () => ({ items: [primary('wt-main', 'repo-1'), worktree] }),
      'dev.worktree.rename': (body) => {
        if (body.expectedVersion !== worktree.version)
          throw new Refusal('stale_version', 'worktree version moved')
        worktree = { ...worktree, title: String(body.title), version: worktree.version + 1 }
        return worktree
      },
    },
  })
  await settle()
  leafRow(view, 'wt-1')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
  await settle()
  worktree = { ...worktree, title: 'Theirs', version: 2 }
  typeInto(form()!.querySelector('input')!, 'Mine')
  await submit(form())
  expect(worktree.title).toBe('Theirs')
  await submit(form())
  expect(worktree.title).toBe('Mine')
  expect(form()).toBeNull()
})

test('each reason a worktree cannot be deleted is said on its own', async () => {
  const reasons = ['push state is unknown', 'a session still holds this worktree']
  const view = mount({
    answers: {
      'dev.gitbutler.status': () => WORKTREES_ON,
      'dev.worktree.list': () => ({
        items: [primary('wt-main', 'repo-1'), managed('wt-1', 'one')],
      }),
      'dev.worktree.cleanupPlan': () => ({
        id: 'plan-1',
        digest: 'd',
        steps: [],
        blockers: reasons.map((message) => ({ message })),
      }),
    },
  })
  await settle()
  leafRow(view, 'wt-1')!.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
  )
  await settle()
  await press(menuItem('Delete'))
  await settle()
  const said = [...document.querySelectorAll('[data-dev-confirm-blockers]')]
  expect(said.map((line) => line.textContent?.trim())).toEqual(reasons)
})

const PEER = {
  machineId: 'mini',
  name: 'Mac mini',
  state: 'reachable',
  grant: 'live',
  access: 'full',
  scope: SCOPE,
}
const PEER_SESSION = {
  id: 'ses-peer',
  projectId: 'p-api',
  displayName: 'Bench',
  repoId: 'repo-api',
  worktreeId: 'wt-api',
  lifecycle: 'ready',
  generation: 1,
}
const savedGroup = (body: Body) => ({ pinned: false, order: 0, members: [], ...body, version: 1 })
test("a session tab's menu adds its session to a group", async () => {
  let groups = [savedGroup({ id: 'grp-1', name: 'Release' })]
  const view = mount({
    tabs: true,
    worktrees: [primary('wt-main', 'repo-1'), managed('wt-1', 'one')],
    sessions: [session('ses-1', 'wt-1', 'One')],
    selected: 'ses-1',
    answers: {
      'dev.gitbutler.status': () => WORKTREES_ON,
      'dev.sessionGroup.list': () => ({ items: groups }),
      'dev.sessionGroup.put': (body) => {
        groups = [savedGroup({ ...body, id: 'grp-1' })]
        return groups[0]
      },
    },
  })
  await settle()
  const openGroups = async () => {
    view.tabsMount
      .querySelector('[data-dev-session-tab="wt-1"]')!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await settle()
  }
  await openGroups()
  await press(menuItem('Add to group'))
  await press(menuItem('Release'))
  expect(groups[0]).toMatchObject({ name: 'Release', members: [{ runtimeSessionId: 'ses-1' }] })
  // It keeps its tab, and its menu takes it out again. The group it is in is not offered.
  await openGroups()
  await press(menuItem('Move to group'))
  expect(menuItem('Release')).toBeUndefined()
  await openGroups()
  await press(menuItem('Remove from group'))
  expect(groups[0]!.members).toEqual([])
  await openGroups()
  await press(menuItem('Add to group'))
  await press(menuItem('New group…'))
  expect(form()?.textContent).toContain('Group name')
})

const groupsHost = () => {
  const held = { groups: [savedGroup({ id: 'grp-1', name: 'Release' })] }
  return {
    held,
    answers: {
      'dev.gitbutler.status': () => WORKTREES_ON,
      'dev.sessionGroup.list': () => ({ items: held.groups }),
      'dev.sessionGroup.put': (body: Body) => {
        const saved = savedGroup({ ...body, id: String(body.groupId ?? 'grp-2') })
        const at = held.groups.findIndex((group) => group.id === saved.id)
        held.groups = at < 0 ? [...held.groups, saved] : held.groups.with(at, saved)
        return saved
      },
    },
  }
}
const contextMenu = async (row: Element | null | undefined) => {
  row!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  await settle()
}

const rowsIn = (root: Element | null, attribute: 'data-leaf-id' | 'data-project-id') =>
  [...root!.querySelectorAll(`[${attribute}]`)].map((row) => row.getAttribute(attribute)).toSorted()

test('a whole project moves into a group and back, and is drawn once', async () => {
  const { held, answers } = groupsHost()
  const view = mount({
    worktrees: [
      primary('wt-main', 'repo-1'),
      managed('wt-1', 'one'),
      managed('wt-2', 'two'),
      managed('wt-3', 'three'),
    ],
    sessions: [session('ses-1', 'wt-1', 'One'), session('ses-2', 'wt-2', 'Two')],
    answers,
    props: { compactOpen: true },
  })
  await settle()
  const group = (id = 'grp-1') =>
    view.container.querySelector<HTMLElement>(`[data-dev-session-group="${id}"]`)!
  expect(group().textContent).toContain('Empty. Add a project or session from its menu.')
  const place = async (item: string, name: string) => {
    await contextMenu(projectRow(view, PROJECT))
    await press(menuItem(item))
    await press(menuItem(name))
  }
  await place('Add to group', 'Release')
  expect(held.groups[0]).toMatchObject({ members: [], projects: [{ projectId: PROJECT }] })
  expect(view.announced.at(-1)).toBe('Added to Release.')
  // Its one row is the whole row, in the group: nothing of it stays in the projects list, and an
  // empty list there is no empty workspace. No line of counts.
  const leaves = ['wt-1', 'wt-2', 'wt-3', 'wt-main']
  expect(rowsIn(view.container, 'data-project-id')).toEqual([PROJECT])
  expect(rowsIn(group(), 'data-leaf-id')).toEqual(leaves)
  expect(rowsIn(view.container, 'data-leaf-id')).toEqual(leaves)
  expect(view.container.querySelector('[data-slot="workspace-nav-empty"]')).toBeNull()
  expect(group().textContent).not.toMatch(/\d (session|project)|Empty/)

  // It folds on its own, and a session in it opens and keeps its menu.
  await press(projectRow(view, PROJECT))
  expect(projectRow(view, PROJECT).getAttribute('aria-expanded')).toBe('false')
  expect(rowsIn(group(), 'data-leaf-id')).toEqual([])
  await press(projectRow(view, PROJECT))
  await press(leafRow(view, 'wt-2'))
  expect(view.selected.at(-1)).toEqual([PROJECT, 'ses-2'])

  // In one group at a time: a new one takes it out of the first.
  await contextMenu(projectRow(view, PROJECT))
  await press(menuItem('Move to group'))
  expect(menuItem('Release')).toBeUndefined()
  await press(menuItem('New group…'))
  typeInto(form()!.querySelector('input')!, 'Later')
  await settle()
  await submit(form())
  expect(held.groups[0]).not.toHaveProperty('projects')
  expect(held.groups[1]).toMatchObject({ name: 'Later', projects: [{ projectId: PROJECT }] })
  expect(rowsIn(group('grp-2'), 'data-project-id')).toEqual([PROJECT])

  // Out of its group it is back in the projects list, and the keyboard is on the group it left.
  await contextMenu(projectRow(view, PROJECT))
  await press(menuItem('Remove from group'))
  expect(held.groups[1]).not.toHaveProperty('projects')
  expect(rowsIn(group('grp-2'), 'data-project-id')).toEqual([])
  expect(rowsIn(view.container, 'data-leaf-id')).toEqual(leaves)
  expect(group('grp-2').contains(document.activeElement)).toBe(true)
})

test('a session grouped out of its project comes back when the group is deleted', async () => {
  const { held, answers } = groupsHost()
  const view = mount({
    worktrees: [primary('wt-main', 'repo-1'), managed('wt-1', 'one'), managed('wt-2', 'two')],
    sessions: [session('ses-1', 'wt-1', 'One'), session('ses-2', 'wt-2', 'Two')],
    answers: {
      ...answers,
      'dev.sessionGroup.delete': () => {
        held.groups = []
        return {}
      },
    },
  })
  await settle()
  const group = () => view.container.querySelector('[data-dev-session-group="grp-1"]')
  const all = ['wt-1', 'wt-2', 'wt-main']
  await contextMenu(leafRow(view, 'wt-1'))
  await press(menuItem('Add to group'))
  await press(menuItem('Release'))
  // One row, in the group and naming its project; its project keeps the others.
  expect(rowsIn(group(), 'data-leaf-id')).toEqual(['wt-1'])
  expect(leafRow(view, 'wt-1')!.textContent).toContain('App')
  expect(rowsIn(view.container, 'data-leaf-id')).toEqual(all)
  expect(rowsIn(group(), 'data-project-id')).toEqual([])
  await press(leafRow(view, 'wt-1'))
  expect(view.selected.at(-1)).toEqual([PROJECT, 'ses-1'])

  await press(group()!.querySelector('[aria-label="Release options"]'))
  await press(menuItem('Delete group'))
  await press(
    [...document.querySelectorAll('button')].find((b) => b.textContent === 'Delete group')
  )
  expect(group()).toBeNull()
  expect(rowsIn(view.container, 'data-leaf-id')).toEqual(all)
})

test("a project's other folder, and a project on a paired machine, join a group as their rows", async () => {
  const { held, answers } = groupsHost()
  const view = otherFolder({
    sessions: [session('ses-1', 'wt-1', 'One'), session('ses-2', 'wt-2', 'Two')],
    answers: {
      ...answers,
      'dev.peer.list': () => ({ items: [PEER] }),
      'dev.peer.projects': () => ({ items: [{ id: 'p-api', name: 'API' }] }),
      'dev.peer.sessions': () => ({ items: [PEER_SESSION] }),
    },
  })
  await settle()
  const before = rowsIn(view.container, 'data-project-id')
  for (const id of ['instance:f-docs', 'peer:mini:p-api']) {
    await contextMenu(projectRow(view, id))
    await press(menuItem('Add to group'))
    await press(menuItem('Release'))
  }
  expect((held.groups[0] as Body).projects).toEqual([
    { projectId: PROJECT, instanceId: 'f-docs' },
    { projectId: 'p-api', hostId: 'direct:mini' },
  ])
  const group = view.container.querySelector('[data-dev-session-group="grp-1"]')
  expect(rowsIn(group, 'data-project-id')).toEqual(['instance:f-docs', 'peer:mini:p-api'])
  expect(rowsIn(group, 'data-leaf-id')).toContain('peer-session:mini:ses-peer')
  expect(rowsIn(view.container, 'data-project-id')).toEqual(before)
})

test('with sessions as tabs, a grouped project opens as it does in the list, on any session', async () => {
  const { held, answers } = groupsHost()
  held.groups = [
    savedGroup({ id: 'grp-1', name: 'Release', projects: [{ projectId: PROJECT }] }),
    savedGroup({ id: 'grp-2', name: 'Next', members: [{ runtimeSessionId: 'ses-1' }] }),
  ]
  const view = mount({
    tabs: true,
    worktrees: [primary('wt-main', 'repo-1'), managed('wt-1', 'one')],
    sessions: [session('ses-1', 'wt-1', 'One')],
    answers,
  })
  await settle()
  expect(rowsIn(view.container, 'data-project-id')).toEqual([PROJECT])
  expect(rowsIn(view.container, 'data-leaf-id')).toEqual(['wt-1'])
  expect(projectRow(view, PROJECT).hasAttribute('aria-expanded')).toBe(false)
  // Its only session has a row of its own in another group, and is still the one it opens.
  await press(projectRow(view, PROJECT))
  expect(view.selected.at(-1)).toEqual([PROJECT, 'ses-1'])
})

test("a checkout's session and a row with several sessions can join a group", async () => {
  const { held, answers } = groupsHost()
  const view = mount({
    worktrees: [primary('wt-main', 'repo-1'), managed('wt-1', 'one')],
    sessions: [
      session('ses-main', 'wt-main', 'Main'),
      session('ses-1', 'wt-1', 'One'),
      session('ses-2', 'wt-1', 'Two'),
    ],
    answers,
  })
  await settle()
  for (const row of ['wt-main', 'wt-1']) {
    await contextMenu(leafRow(view, row))
    await press(menuItem('Add to group'))
    await press(menuItem('Release'))
  }
  // The row's newest session is the one it opens.
  expect(held.groups[0]!.members as unknown).toEqual([
    { runtimeSessionId: 'ses-main' },
    { runtimeSessionId: 'ses-2' },
  ])
  // With every row grouped the project is still listed, to start the next session in.
  expect(rowsIn(view.container, 'data-project-id')).toEqual([PROJECT])
})

test("a task folder's worktrees are listed as soon as they are made", async () => {
  const worktrees: unknown[] = [primary('wt-main', 'repo-1')]
  const folder = { id: 'tf-1', taskName: 'Toolbar', state: 'ready', version: 1, members: [] }
  const view = mount({
    answers: {
      'dev.gitbutler.status': () => WORKTREES_ON,
      'dev.worktree.list': () => ({ items: [...worktrees] }),
      'dev.repo.list': () => ({
        items: [
          { id: 'repo-1', kind: 'git', canonicalRoot: '/work/app', defaultRef: 'refs/heads/main' },
        ],
      }),
      'dev.taskFolder.plan': () => ({ digest: 'd', root: '/work/tasks/toolbar', members: [] }),
      'dev.taskFolder.create': () => {
        worktrees.push(managed('wt-task', 'adea/toolbar'))
        return folder
      },
    },
  })
  await settle()
  projectRow(view, PROJECT).dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
  )
  await settle()
  await press(menuItem('Task folders'))
  await press(dialogButton('New task folder'))
  typeInto(document.querySelector<HTMLInputElement>('#dev-task-folder-name')!, 'Toolbar')
  await settle()
  await press(dialogButton('Preview'))
  await press(dialogButton('Create task folder'))
  expect(leafRow(view, 'wt-task')).not.toBeNull()
})

test('Recent shows no made-up activity time', async () => {
  const view = mount({ worktrees: [primary('wt-main', 'repo-1'), managed('wt-1', 'one')] })
  workspaceStore.getState().setSidebarGroupBy(SCOPE.workspaceId, 'recent')
  try {
    await settle()
    expect(leafRow(view, 'wt-1')?.textContent).toContain('one')
    expect(leafRow(view, 'wt-1')?.textContent).not.toMatch(/Active|Jan 1|Dec 31/)
  } finally {
    workspaceStore.getState().setSidebarGroupBy(SCOPE.workspaceId, 'project')
  }
})

test('work GitButler would not commit is told once, with its reason', async () => {
  const warned = spyOn(toast, 'warning').mockReturnValue('toast')
  const sessions = [session('ses-1', 'wt-main', 'Fix login')]
  const view = mount({
    sessions,
    answers: {
      'dev.gitbutler.status': () => ({
        ...WORKTREES_ON,
        worktrees: false,
        sessionBranches: [
          { sessionId: 'ses-1', branch: 'adea/fix-login', problem: 'A hook refused the commit.' },
        ],
      }),
    },
  })
  await settle()
  view.setSessions([...sessions, session('ses-2', 'wt-main', 'Docs')])
  flush()
  await settle()
  expect(warned.mock.calls).toEqual([
    ['Fix login has work GitButler did not commit', { description: 'A hook refused the commit.' }],
  ])
  warned.mockRestore()
})
