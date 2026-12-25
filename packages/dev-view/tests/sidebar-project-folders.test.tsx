// A project's folders in the sidebar (adea#316, adea#326): each folder is a project row of its own,
// on its machine, whose New session starts there; a project's extra folder leaves it from its row's
// menu after a confirm, as a machine's folder does.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { delegateEvents, render } = await import('@solidjs/web')
delegateEvents(['click', 'focusin', 'pointerover'])
const { createRoot, flush } = await import('solid-js')
const { DevWorkspaceSidebar } = await import('../src/sidebar/dev-workspace-sidebar')
const { DevSessionTabs } = await import('../src/sidebar/session-tabs')
const { createDevPendingStarts } = await import('../src/sidebar/pending-starts')
const { setDevSessionLayout } = await import('../src/layout/session-layout')
const { announceGitButlerState } = await import('../src/gitbutler/state-events')
const { machineSettingsTarget, selectMachineSettingsTarget } =
  await import('../src/machines/machine-settings-target')
const { chosenStartFolder, folderName, projectStartFolders } =
  await import('../src/sidebar/start-folders')
const { pause, sidebarChunksLoaded } = await import('./until')
await sidebarChunksLoaded()

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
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
const FOLDER_KEY = `adea.dev.new-session-folder.${PROJECT}`
const LOCAL = {
  kind: 'this-computer',
  title: 'This computer',
  label: 'On this computer',
  off: false,
}

const settle = async (ticks = 10) => {
  for (let tick = 0; tick < ticks; tick += 1) await pause(5)
}

let dispose: (() => void) | undefined
beforeEach(() => {
  localStorage.clear()
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})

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

function fakeRuntime(
  options: {
    folders?: readonly unknown[]
    removeRefusal?: string
    machine?: boolean
    /** Live terminals in the machine folder root-1. */
    machineTerminals?: readonly unknown[]
  } = {}
): {
  bodies: { operation: string; body: Record<string, unknown> }[]
  runtime: { execute(command: DevCommand): Promise<DevReply> }
} {
  const bodies: { operation: string; body: Record<string, unknown> }[] = []
  const execute = async (command: DevCommand): Promise<DevReply> => {
    bodies.push({ operation: command.operation, body: command.body as Record<string, unknown> })
    const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
    const ok = (value: unknown) => ({ ...base, ok: true, value }) as DevReply
    switch (command.operation) {
      case 'dev.worktree.list':
        return ok({ items: [primary('wt-main', 'repo-1'), primary('wt-docs', 'repo-2')] })
      case 'dev.project.folderList':
        return ok({
          items: options.folders ?? [
            {
              id: 'f-main',
              projectId: PROJECT,
              hostId: 'local',
              path: '/work/app',
              repoId: 'repo-1',
            },
            {
              id: 'f-docs',
              projectId: PROJECT,
              hostId: 'local',
              path: '/work/docs',
              repoId: 'repo-2',
            },
          ],
        })
      case 'dev.machine.list':
        return ok({
          items: options.machine
            ? [{ name: 'devbox', state: 'connected', nickname: 'Devbox' }]
            : [],
        })
      case 'dev.machine.roots':
        return ok({
          items: [
            {
              id: 'root-1',
              machine: 'devbox',
              label: 'adea',
              path: '/srv/adea',
              runtimeSessionId: 's1',
            },
          ],
        })
      case 'dev.project.folderRemove':
        if (options.removeRefusal)
          return {
            ...base,
            ok: false,
            error: { code: 'invalid_state', retryable: false, message: options.removeRefusal },
          } as DevReply
        return ok({ id: 'f-docs' })
      case 'dev.worktree.create':
        return ok({ worktree: { id: 'wt-new' } })
      case 'dev.session.create':
        return ok({ id: 'ses-new', generation: 1 })
      case 'dev.terminal.list':
        return ok({
          items:
            (command.body as { worktreeId?: unknown }).worktreeId === 'root-1'
              ? (options.machineTerminals ?? [])
              : [],
        })
      case 'dev.worktree.prepare':
        return ok({ repoId: 'repo-1', scheduled: true })
      default:
        return ok({ items: [] })
    }
  }
  return { bodies, runtime: { execute } }
}

function renderSidebar(
  runtime: { execute(command: DevCommand): Promise<DevReply> },
  options: {
    tabs?: boolean
    announce?: (text: string) => void
    executionMode?: 'local' | 'worktree' | 'sandbox'
    iconKey?: string
    onCreateProject?: (name: string) => Promise<string>
    onDeleteProject?: (projectId: string) => Promise<void>
    registerAddProject?: (open: () => void) => void
  } = {}
) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const tabsMount = document.createElement('div')
  document.body.appendChild(tabsMount)
  setDevSessionLayout(options.tabs ? 'horizontal' : 'vertical')
  const pendingStarts = createRoot(() => createDevPendingStarts())
  dispose = render(
    () => (
      <DevWorkspaceSidebar
        runtime={runtime as never}
        scope={SCOPE}
        bindings={[
          {
            id: PROJECT,
            name: 'App',
            repository: 'repo-1',
            repoIds: ['repo-1', 'repo-2'],
            branch: 'main',
            source: 'local_repo',
            version: 1,
            ...(options.executionMode ? { executionMode: options.executionMode } : {}),
            sessions: [],
          },
        ]}
        bindingsLoaded
        host={{
          activeWorkspaceId: SCOPE.workspaceId,
          projects: [
            {
              id: PROJECT,
              name: 'App',
              sortOrder: 0,
              ...(options.iconKey ? { iconKey: options.iconKey } : {}),
            },
          ],
          ...(options.onCreateProject ? { onCreateProject: options.onCreateProject } : {}),
          ...(options.onDeleteProject ? { onDeleteProject: options.onDeleteProject } : {}),
        }}
        {...(options.registerAddProject ? { registerAddProject: options.registerAddProject } : {})}
        selectedProjectId={PROJECT}
        selectedSessionId=""
        compactOpen={false}
        onOpenChange={() => undefined}
        wideViewportAtLoad
        pendingStarts={pendingStarts}
        {...(options.tabs ? { sessionTabsMount: tabsMount } : {})}
        onSelectSession={() => undefined}
        onBindingsChanged={() => Promise.resolve()}
        announce={options.announce ?? (() => undefined)}
      />
    ),
    container
  )
}

// The folders and menu rows, without the New session menu's execution modes (adea#325).
const menuItems = () =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].filter(
    (item) =>
      !item.hasAttribute('data-dev-new-session-mode') &&
      !item.hasAttribute('data-dev-new-session-settings')
  )
const modeItem = (mode: string) =>
  document.querySelector<HTMLElement>(`[role="menuitem"][data-dev-new-session-mode="${mode}"]`)
const press = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy()
  ;(element as HTMLElement).click()
  flush()
  await settle()
}
const created = (bodies: { operation: string; body: Record<string, unknown> }[]) =>
  bodies.filter((entry) => entry.operation === 'dev.worktree.create').map((entry) => entry.body)

describe('where New session starts', () => {
  test('the folders a project can start in, its main one first, and the default', () => {
    const folders = projectStartFolders({
      projectId: PROJECT,
      repoIds: ['repo-1', 'repo-2'],
      folders: [
        { id: 'f-docs', projectId: PROJECT, hostId: 'local', path: '/work/docs', repoId: 'repo-2' },
        { id: 'f-main', projectId: PROJECT, hostId: 'local', path: '/work/app', repoId: 'repo-1' },
        { id: 'f-gone', projectId: PROJECT, hostId: 'local', path: '/work/old', repoId: 'repo-9' },
        { id: 'f-other', projectId: 'other', hostId: 'local', path: '/x', repoId: 'repo-1' },
      ],
      locationTargets: new Map(),
      localHost: LOCAL as never,
    })
    expect(folders.map((folder) => [folder.id, folder.name, folder.where, folder.main])).toEqual([
      ['f-main', 'app', 'This computer', true],
      ['f-docs', 'docs', 'This computer', false],
    ])
    expect(chosenStartFolder(folders, undefined)?.id).toBe('f-main')
    expect(chosenStartFolder(folders, 'f-docs')?.id).toBe('f-docs')
    // A remembered folder the project no longer has falls back to the main one.
    expect(chosenStartFolder(folders, 'f-gone')?.id).toBe('f-main')
    expect(folderName({ label: 'Docs', path: '/work/docs' })).toBe('Docs')
  })

  test('the chevron shows only with two or more folders, and lists each with its machine', async () => {
    const picked: string[] = []
    const one = [{ value: 'f-main', label: 'app', detail: 'This computer', checked: true }]
    const two = [
      {
        value: 'f-main',
        label: 'app',
        detail: 'This computer',
        host: LOCAL as never,
        checked: true,
      },
      {
        value: 'f-box',
        label: 'adea',
        detail: 'devbox',
        host: { kind: 'server', title: 'devbox', label: 'On devbox', off: false } as never,
      },
    ]
    const host = document.createElement('div')
    document.body.append(host)
    const disposeOne = render(
      () => (
        <DevSessionTabs
          projectName="App"
          tabs={[]}
          activeId={undefined}
          onSelect={() => undefined}
          onClose={() => undefined}
          onNew={() => undefined}
          startFolders={one}
          onNewIn={(id) => picked.push(id)}
        />
      ),
      host
    )
    flush()
    expect(host.querySelector('[data-dev-session-tab-new]')).not.toBeNull()
    expect(host.querySelector('[data-dev-session-tab-start-in]')).toBeNull()
    disposeOne()

    dispose = render(
      () => (
        <DevSessionTabs
          projectName="App"
          tabs={[]}
          activeId={undefined}
          onSelect={() => undefined}
          onClose={() => undefined}
          onNew={() => undefined}
          startFolders={two}
          onNewIn={(id) => picked.push(id)}
        />
      ),
      host
    )
    flush()
    const chevron = host.querySelector('[data-dev-session-tab-start-in]')
    expect(chevron?.getAttribute('aria-label')).toBe('New session options')
    await press(chevron)
    const items = menuItems()
    expect(items.map((item) => item.textContent)).toEqual([
      'appThis computer(last used)',
      'adeadevbox',
    ])
    expect(items[0]!.querySelector('[data-host-kind="this-computer"], svg')).not.toBeNull()
    expect(items[0]!.hasAttribute('data-checked')).toBe(true)
    expect(items[1]!.hasAttribute('data-checked')).toBe(false)
    expect(document.body.textContent).toContain('Start in')
    await press(items[1])
    expect(picked).toEqual(['f-box'])
  })

  test('each folder is a project row of its own, whose + starts there (adea#326)', async () => {
    const { bodies, runtime } = fakeRuntime()
    renderSidebar(runtime)
    await settle()
    expect(
      [...document.querySelectorAll('[data-project-id]')].map((row) =>
        row.getAttribute('data-project-id')
      )
    ).toEqual([PROJECT, 'instance:f-docs'])
    await press(inRow(PROJECT, '[data-row-action="create"]'))
    expect(created(bodies).map((body) => body.repoId)).toEqual(['repo-1'])
    await press(inRow('instance:f-docs', '[data-row-action="create"]'))
    // The other folder's row starts in its own repository, in the same project.
    expect(created(bodies).map((body) => [body.projectId, body.repoId])).toEqual([
      [PROJECT, 'repo-1'],
      [PROJECT, 'repo-2'],
    ])
    // Nothing is remembered: each row always starts in its own folder.
    expect(localStorage.getItem(FOLDER_KEY)).toBeNull()
  })

  test('session tabs: the + starts in the selected row, with no Start in', async () => {
    const { bodies, runtime } = fakeRuntime()
    renderSidebar(runtime, { tabs: true })
    await settle()
    await press(document.querySelector('[data-dev-session-tab-new]'))
    expect(created(bodies).map((body) => body.repoId)).toEqual(['repo-1'])
    await press(document.querySelector('[data-dev-session-tab-start-in]'))
    expect(document.body.textContent).not.toContain('Start in')
    expect(modeItem('worktree')).not.toBeNull()
  })

  test("worktrees off: the other folder's row starts on that folder's own checkout", async () => {
    const { bodies, runtime } = fakeRuntime()
    renderSidebar(runtime)
    await settle()
    announceGitButlerState({ worktrees: false, sessionBranches: [] } as never)
    flush()
    await settle()
    await press(inRow('instance:f-docs', '[data-row-action="create"]'))
    const sessions = bodies.filter((entry) => entry.operation === 'dev.session.create')
    expect(sessions.map((entry) => entry.body)).toEqual([
      expect.objectContaining({ projectId: PROJECT, repoId: 'repo-2', worktreeId: 'wt-docs' }),
    ])
    expect(created(bodies)).toEqual([])
  })

  test('a project with no folder here starts in its first folder on a machine', () => {
    const location = {
      leafId: 'root-1',
      machine: 'devbox',
      connection: 'connected',
      root: {
        id: 'root-1',
        label: 'adea',
        path: '/srv/adea',
        runtimeSessionId: 's',
        status: 'idle',
      },
      machineTitle: 'devbox',
      project: { id: PROJECT, name: 'App', folderId: 'f-box' },
    } as const
    const folders = projectStartFolders({
      projectId: PROJECT,
      repoIds: [],
      folders: [
        {
          id: 'f-box',
          projectId: PROJECT,
          hostId: 'ssh:devbox',
          path: '/srv/adea',
          rootId: 'root-1',
        },
      ],
      locationTargets: new Map([['root-1', location as never]]),
      localHost: LOCAL as never,
    })
    expect(folders.map((folder) => [folder.name, folder.where, folder.host.kind])).toEqual([
      ['adea', 'devbox', 'server'],
    ])
    expect(chosenStartFolder(folders, undefined)?.location?.leafId).toBe('root-1')
  })

  test('one folder: the chevron lists the execution modes and no Start in', async () => {
    const { runtime } = fakeRuntime({
      folders: [
        { id: 'f-main', projectId: PROJECT, hostId: 'local', path: '/work/app', repoId: 'repo-1' },
      ],
    })
    renderSidebar(runtime, { tabs: true })
    await settle()
    expect(document.querySelector('[data-dev-session-tab-new]')).not.toBeNull()
    await press(document.querySelector('[data-dev-session-tab-start-in]'))
    expect(modeItem('local')).not.toBeNull()
    expect(document.body.textContent).not.toContain('Start in')
  })

  test('New session menu (adea#325): the default is marked, a mode starts once, Sandbox explains, settings link', async () => {
    const { bodies, runtime } = fakeRuntime()
    renderSidebar(runtime, { tabs: true })
    await settle()
    await press(document.querySelector('[data-dev-session-tab-start-in]'))
    // Worktrees on: Worktree is the default the + uses.
    expect(modeItem('worktree')?.textContent).toContain('(default)')
    expect(modeItem('local')?.textContent).not.toContain('(default)')
    const sandbox = modeItem('sandbox')!
    expect(sandbox.getAttribute('aria-disabled')).toBe('true')
    expect(sandbox.textContent).toContain('Sandboxes are not available on this computer yet.')
    // Local for this session only: the session starts on the project's own checkout.
    await press(modeItem('local'))
    expect(created(bodies)).toEqual([])
    expect(
      bodies.filter((entry) => entry.operation === 'dev.session.create').map((entry) => entry.body)
    ).toEqual([expect.objectContaining({ projectId: PROJECT, worktreeId: 'wt-main' })])
    // The + still uses the default: a new worktree.
    await press(document.querySelector('[data-dev-session-tab-new]'))
    expect(created(bodies).length).toBe(1)
    await press(document.querySelector('[data-dev-session-tab-start-in]'))
    await press(document.querySelector('[data-dev-new-session-settings]'))
    expect(window.location.hash).toBe('#settings/machine-execution')
  })

  test('a project override wins over the machine default for +', async () => {
    const { bodies, runtime } = fakeRuntime()
    renderSidebar(runtime, { tabs: true, executionMode: 'local' })
    await settle()
    await press(document.querySelector('[data-dev-session-tab-start-in]'))
    expect(modeItem('local')?.textContent).toContain('(default)')
    await press(document.querySelector('[data-dev-session-tab-new]'))
    expect(created(bodies)).toEqual([])
    expect(bodies.some((entry) => entry.operation === 'dev.session.create')).toBe(true)
  })

  test('the project row menu adds the project on another machine, and starts in no other', async () => {
    const { runtime } = fakeRuntime()
    renderSidebar(runtime)
    await settle()
    await press(inRow(PROJECT, '[aria-label="Project options for App"]'))
    expect(document.querySelector('[data-menu-item-id="new-session-in"]')).toBeNull()
    expect(document.querySelector('[data-menu-item-id="remove-folder"]')).toBeNull()
    expect(document.querySelector('[data-menu-item-id="add-folder"]')?.textContent).toContain(
      'Add on another machine'
    )
  })
})

/** A row draws its real controls once hovered or focused; focus it so they are there. */
const mountRowActions = async (rowId: string) => {
  document
    .querySelector(`[data-project-id="${rowId}"]`)
    ?.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
  flush()
  await settle()
}
/** An element of one project row, by the row's id. */
const inRow = (rowId: string, selector: string) =>
  document.querySelector<HTMLElement>(`[data-project-id="${rowId}"] ${selector}`)
const ICON = '[data-slot="project-location-icon"]'

/** The folder a checkout row names beside its branch. */
const folderOf = (leafId: string) =>
  document
    .querySelector(`[data-leaf-id="${leafId}"] [data-slot="workspace-nav-leaf-folder"]`)
    ?.textContent?.trim()

/** The row menu of a folder's row. */
const openRowMenu = async (leafId: string) => {
  const trigger = [...document.querySelectorAll('[aria-haspopup="menu"]')].find((node) =>
    node.closest(`[data-leaf-id="${leafId}"]`)
  )
  await press(trigger)
}

describe('Remove from project', () => {
  test("only the project's extra folder here has it, and it asks first", async () => {
    const { bodies, runtime } = fakeRuntime()
    const said: string[] = []
    renderSidebar(runtime, { announce: (text) => said.push(text) })
    await settle()
    // Each folder has a checkout row naming it, even on the same branch.
    expect(folderOf('wt-main')).toBe('repo-1')
    expect(folderOf('wt-docs')).toBe('repo-2')
    expect(
      [...document.querySelectorAll('[data-leaf-kind="checkout"]')].map((row) =>
        row.getAttribute('data-leaf-id')
      )
    ).toEqual(['wt-main', 'wt-docs'])
    // The main folder leaves only with its project: its row has no Remove.
    await openRowMenu('wt-main')
    expect(menuItems().some((item) => item.textContent?.includes('Remove from project'))).toBe(
      false
    )
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await settle()
    await press(document.querySelector('[aria-label="Project options for App"]'))
    expect(menuItems().some((item) => item.textContent?.includes('Remove from project'))).toBe(
      false
    )
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await settle()

    await openRowMenu('wt-docs')
    const remove = menuItems().find((item) => item.textContent?.includes('Remove from project'))
    await press(remove)
    await settle()
    const dialog = document.querySelector('[role="alertdialog"]')
    expect(dialog?.textContent).toContain('Remove docs from App?')
    expect(dialog?.textContent).toContain(
      'The folder stays on this computer. Sessions in it must be archived first.'
    )
    expect(bodies.some((entry) => entry.operation === 'dev.project.folderRemove')).toBe(false)
    const confirm = [...dialog!.querySelectorAll('button')].find(
      (button) => button.textContent === 'Remove'
    )
    expect([...dialog!.querySelectorAll('button')].map((button) => button.textContent)).toContain(
      'Cancel'
    )
    await press(confirm)
    await settle()
    expect(
      bodies.filter((entry) => entry.operation === 'dev.project.folderRemove').map((e) => e.body)
    ).toEqual([{ projectId: PROJECT, folderId: 'f-docs' }])
    expect(said).toContain('docs removed from App.')
  })

  test("the other folder's row removes it in any layout, as Remove project", async () => {
    const { bodies, runtime } = fakeRuntime()
    const said: string[] = []
    // Session tabs over the panes: a project's checkout has no row of its own.
    renderSidebar(runtime, { tabs: true, announce: (text) => said.push(text) })
    await settle()
    await press(inRow('instance:f-docs', '[aria-label="Project options for App"]'))
    const remove = document.querySelector('[data-menu-item-id="remove-folder"]')
    expect(remove?.textContent).toContain('Remove project')
    await press(remove)
    await settle()
    const dialog = document.querySelector('[role="alertdialog"]')
    expect(dialog?.textContent).toContain('Remove docs from App?')
    expect(dialog?.textContent).toContain('The folder stays on this computer.')
    await press([...dialog!.querySelectorAll('button')].find((b) => b.textContent === 'Remove'))
    await settle()
    expect(
      bodies.filter((entry) => entry.operation === 'dev.project.folderRemove').map((e) => e.body)
    ).toEqual([{ projectId: PROJECT, folderId: 'f-docs' }])
    expect(said).toContain('docs removed from App.')
  })

  test("a refusal says the runtime's reason", async () => {
    const { runtime } = fakeRuntime({ removeRefusal: 'archive the sessions in this folder first' })
    const said: string[] = []
    renderSidebar(runtime, { announce: (text) => said.push(text) })
    await settle()
    await openRowMenu('wt-docs')
    await press(menuItems().find((item) => item.textContent?.includes('Remove from project')))
    await settle()
    const dialog = document.querySelector('[role="alertdialog"]')
    await press([...dialog!.querySelectorAll('button')].find((b) => b.textContent === 'Remove'))
    await settle()
    expect(said).toContain('docs could not be removed: archive the sessions in this folder first')
  })

  test('a folder on a machine asks first too, naming the machine', async () => {
    const { bodies, runtime } = fakeRuntime({
      machine: true,
      folders: [
        { id: 'f-main', projectId: PROJECT, hostId: 'local', path: '/work/app', repoId: 'repo-1' },
        {
          id: 'f-box',
          projectId: PROJECT,
          hostId: 'ssh:devbox',
          path: '/srv/adea',
          rootId: 'root-1',
        },
      ],
    })
    const said: string[] = []
    renderSidebar(runtime, { announce: (text) => said.push(text) })
    await settle()
    await openRowMenu('root-1')
    await press(menuItems().find((item) => item.textContent?.includes('Remove from project')))
    await settle()
    const dialog = document.querySelector('[role="alertdialog"]')
    expect(dialog?.textContent).toContain('Remove adea from App?')
    expect(dialog?.textContent).toContain(
      'The folder stays on Devbox. Sessions in it must be archived first.'
    )
    expect(bodies.some((entry) => entry.operation === 'dev.project.folderRemove')).toBe(false)
    await press([...dialog!.querySelectorAll('button')].find((b) => b.textContent === 'Remove'))
    await settle()
    expect(
      bodies.filter((entry) => entry.operation === 'dev.project.folderRemove').map((e) => e.body)
    ).toEqual([{ projectId: PROJECT, folderId: 'f-box' }])
    expect(said).toContain('adea removed from App.')
  })
})

describe('project rows on their machines (adea#326)', () => {
  const onDevbox = [
    { id: 'f-main', projectId: PROJECT, hostId: 'local', path: '/work/app', repoId: 'repo-1' },
    { id: 'f-box', projectId: PROJECT, hostId: 'ssh:devbox', path: '/srv/adea', rootId: 'root-1' },
  ]

  test('each row wears its location icon and names its machine, folder and reach', async () => {
    const { runtime } = fakeRuntime({ machine: true, folders: onDevbox })
    renderSidebar(runtime)
    await settle()
    const remote = inRow('instance:f-box', ICON)
    expect(remote?.getAttribute('data-location')).toBe('machine')
    expect(remote?.textContent).toBe('Devbox · /srv/adea · reachable')
    expect(inRow(PROJECT, ICON)?.textContent).toContain('/work/app')
  })

  test('a chosen icon is kept, and the row still names its machine', async () => {
    const { runtime } = fakeRuntime({ machine: true, folders: onDevbox })
    renderSidebar(runtime, { iconKey: 'rocket' })
    await settle()
    const remote = inRow('instance:f-box', ICON)
    expect(remote?.getAttribute('data-location')).toBe('custom')
    expect(remote?.textContent).toBe('Devbox · /srv/adea · reachable')
  })

  // adea#347 Q10, Q23: the machine row's chevron offered This computer's modes and reasons, a
  // Sandbox pick did nothing, and its settings link opened This computer's Execution page.
  test("the machine row's chevron offers that machine's modes and opens its settings", async () => {
    const { bodies, runtime } = fakeRuntime({ machine: true, folders: onDevbox })
    renderSidebar(runtime)
    await settle()
    // GitButler on This computer must not decide anything for the machine's folder.
    announceGitButlerState({ worktrees: false, sessionBranches: [] } as never)
    flush()
    await settle()
    await mountRowActions('instance:f-box')
    await press(inRow('instance:f-box', '[data-dev-new-session-menu]'))
    expect(modeItem('local')?.getAttribute('aria-disabled')).not.toBe('true')
    expect(modeItem('worktree')?.getAttribute('aria-disabled')).toBe('true')
    expect(modeItem('worktree')?.textContent).toContain(
      'Worktrees run on this computer only for now.'
    )
    expect(modeItem('worktree')?.textContent).not.toContain('GitButler')
    expect(modeItem('sandbox')?.getAttribute('aria-disabled')).toBe('true')
    expect(modeItem('sandbox')?.textContent).toContain(
      'Sandboxes run on this computer only for now.'
    )
    await press(document.querySelector('[data-dev-new-session-settings]'))
    expect(machineSettingsTarget()).toBe('ssh:devbox')
    expect(window.location.hash).toBe('#settings/machine-execution')
    expect(created(bodies)).toEqual([])
  })

  test("the project's own chevron still opens This computer's settings", async () => {
    const { runtime } = fakeRuntime({ machine: true, folders: onDevbox })
    renderSidebar(runtime)
    await settle()
    selectMachineSettingsTarget('ssh:devbox')
    await mountRowActions(PROJECT)
    await press(inRow(PROJECT, '[data-dev-new-session-menu]'))
    expect(modeItem('sandbox')?.textContent).toContain(
      'Sandboxes are not available on this computer yet.'
    )
    await press(document.querySelector('[data-dev-new-session-settings]'))
    expect(machineSettingsTarget()).toBe('local')
  })

  test('the other machine row starts there, never on this computer', async () => {
    const { bodies, runtime } = fakeRuntime({ machine: true, folders: onDevbox })
    renderSidebar(runtime)
    await settle()
    await press(inRow('instance:f-box', '[data-row-action="create"]'))
    expect(created(bodies)).toEqual([])
    expect(bodies.some((entry) => entry.operation === 'dev.session.create')).toBe(false)
  })

  // adea#347 Q18/Q32: a machine folder keeps no session record, so removing the project left its
  // terminals running there unseen. The confirm lists them and offers to end them.
  test('Remove project lists its terminals on the machine and ends them when asked', async () => {
    const { bodies, runtime } = fakeRuntime({
      machine: true,
      folders: onDevbox,
      machineTerminals: [
        { id: 'term-1', generation: 3, state: 'running' },
        { id: 'term-2', generation: 1, state: 'exited' },
      ],
    })
    const removed: string[] = []
    const said: string[] = []
    renderSidebar(runtime, {
      announce: (text) => said.push(text),
      onDeleteProject: async (projectId) => {
        removed.push(projectId)
      },
    })
    await settle()
    await press(inRow(PROJECT, '[aria-label="Project options for App"]'))
    await press(document.querySelector('[data-menu-item-id="remove"]'))
    await settle()
    const dialog = document.querySelector('[role="alertdialog"]')
    expect(dialog?.textContent).toContain('1 terminal on Devbox still running')
    expect(dialog?.querySelector('[data-dev-confirm-option]')?.textContent).toContain('End them')
    expect(bodies.some((entry) => entry.operation === 'dev.terminal.terminate')).toBe(false)
    await press(
      [...dialog!.querySelectorAll('button')].find((b) => b.textContent === 'Remove project')
    )
    await settle()
    expect(removed).toEqual([PROJECT])
    expect(
      bodies.filter((entry) => entry.operation === 'dev.terminal.terminate').map((e) => e.body)
    ).toEqual([{ terminalId: 'term-1', expectedGeneration: 3, confirmationId: 'close-term-1-3' }])
    expect(said).toContain('App removed.')
  })

  test('Remove project leaves the terminals running when the person unticks it', async () => {
    const { bodies, runtime } = fakeRuntime({
      machine: true,
      folders: onDevbox,
      machineTerminals: [{ id: 'term-1', generation: 3, state: 'running' }],
    })
    renderSidebar(runtime, { onDeleteProject: async () => undefined })
    await settle()
    await press(inRow(PROJECT, '[aria-label="Project options for App"]'))
    await press(document.querySelector('[data-menu-item-id="remove"]'))
    await settle()
    const dialog = document.querySelector('[role="alertdialog"]')!
    await press(dialog.querySelector('[data-dev-confirm-option] input'))
    await press(
      [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Remove project')
    )
    await settle()
    expect(bodies.some((entry) => entry.operation === 'dev.terminal.terminate')).toBe(false)
  })

  test('Add project lists each machine; a folder there becomes a new project on it', async () => {
    const { bodies, runtime } = fakeRuntime({
      machine: true,
      folders: [onDevbox[0]],
    })
    let open: (() => void) | undefined
    const names: string[] = []
    renderSidebar(runtime, {
      onCreateProject: async (name) => {
        names.push(name)
        return '00000000-0000-4000-8000-0000000000b2'
      },
      registerAddProject: (opener) => {
        open = opener
      },
    })
    await settle()
    open?.()
    flush()
    await settle(40)
    const machineSource = [
      ...document.querySelectorAll<HTMLElement>(
        '[data-slot="command-item"], [cmdk-item], [role="option"]'
      ),
    ].find((item) => item.textContent?.includes('On Devbox'))
    await press(machineSource)
    await settle(40)
    const root = [...document.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('/srv/adea')
    )
    await press(root)
    await settle(20)
    expect(names).toEqual(['adea'])
    expect(
      bodies.filter((entry) => entry.operation === 'dev.project.folderAdd').map((e) => e.body)
    ).toEqual([{ projectId: '00000000-0000-4000-8000-0000000000b2', machineRootId: 'root-1' }])
  })
})
