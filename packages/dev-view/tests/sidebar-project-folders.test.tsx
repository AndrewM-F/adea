// A project's folders in the sidebar (adea#316): New session starts at once in the folder used last,
// the chevron beside it ("Start in") and the project row's "New session in" start in another and
// remember it, and a project's extra folder on this computer leaves it from its row's menu after a
// confirm, as a machine's folder does.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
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
const { chosenStartFolder, folderName, projectStartFolders } =
  await import('../src/sidebar/start-folders')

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
  for (let tick = 0; tick < ticks; tick += 1) await new Promise((resolve) => setTimeout(resolve, 5))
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
  options: { folders?: readonly unknown[]; removeRefusal?: string; machine?: boolean } = {}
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
          projects: [{ id: PROJECT, name: 'App', sortOrder: 0 }],
        }}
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

  test('+ starts in the main folder; a picked folder starts there and is remembered', async () => {
    const { bodies, runtime } = fakeRuntime()
    renderSidebar(runtime, { tabs: true })
    await settle()
    await press(document.querySelector('[data-dev-session-tab-new]'))
    expect(created(bodies).map((body) => body.repoId)).toEqual(['repo-1'])

    await press(document.querySelector('[data-dev-session-tab-start-in]'))
    const items = menuItems()
    expect(items.map((item) => item.getAttribute('data-dev-session-start-folder'))).toEqual([
      'f-main',
      'f-docs',
    ])
    expect(items[0]!.hasAttribute('data-checked')).toBe(true)
    await press(items[1])
    expect(created(bodies).map((body) => body.repoId)).toEqual(['repo-1', 'repo-2'])
    expect(localStorage.getItem(FOLDER_KEY)).toBe('f-docs')

    // The + now starts in the folder used last, at once.
    await press(document.querySelector('[data-dev-session-tab-new]'))
    expect(created(bodies).map((body) => body.repoId)).toEqual(['repo-1', 'repo-2', 'repo-2'])
    await press(document.querySelector('[data-dev-session-tab-start-in]'))
    expect(
      menuItems()
        .filter((item) => item.hasAttribute('data-checked'))
        .map((item) => item.getAttribute('data-dev-session-start-folder'))
    ).toEqual(['f-docs'])
  })

  test("worktrees off: a picked folder starts on that folder's own checkout", async () => {
    const { bodies, runtime } = fakeRuntime()
    renderSidebar(runtime, { tabs: true })
    await settle()
    announceGitButlerState({ worktrees: false, sessionBranches: [] } as never)
    flush()
    await press(document.querySelector('[data-dev-session-tab-start-in]'))
    await press(
      menuItems().find((item) => item.getAttribute('data-dev-session-start-folder') === 'f-docs')
    )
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
    expect(sandbox.textContent).toContain('Sandboxes are not available on this machine yet.')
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

  test('the project row menu has New session in, with the same folders', async () => {
    const { bodies, runtime } = fakeRuntime()
    renderSidebar(runtime)
    await settle()
    await press(document.querySelector('[aria-label="Project options for App"]'))
    const trigger = document.querySelector('[data-menu-item-id="new-session-in"]')
    expect(trigger?.textContent).toContain('New session in')
    const choices = [...document.querySelectorAll<HTMLElement>('[data-menu-choice]')]
    if (choices.length === 0) {
      // The submenu opens on hover or a press of its trigger.
      await press(trigger)
    }
    const listed = [...document.querySelectorAll<HTMLElement>('[data-menu-choice]')]
    expect(listed.map((item) => item.getAttribute('data-menu-choice'))).toEqual([
      'f-main',
      'f-docs',
    ])
    await press(listed[1])
    expect(created(bodies).map((body) => body.repoId)).toEqual(['repo-2'])
    expect(localStorage.getItem(FOLDER_KEY)).toBe('f-docs')
  })
})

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

  test('the project row reaches it in any layout, through Remove folder', async () => {
    const { bodies, runtime } = fakeRuntime()
    const said: string[] = []
    // Session tabs over the panes: a project's checkout has no row of its own.
    renderSidebar(runtime, { tabs: true, announce: (text) => said.push(text) })
    await settle()
    await press(document.querySelector('[aria-label="Project options for App"]'))
    const trigger = document.querySelector('[data-menu-item-id="remove-folder"]')
    expect(trigger?.textContent).toContain('Remove folder')
    if (
      document.querySelectorAll('[data-menu-item-id="remove-folder"][data-menu-choice]').length ===
      0
    )
      await press(trigger)
    const listed = [
      ...document.querySelectorAll<HTMLElement>(
        '[data-menu-item-id="remove-folder"][data-menu-choice]'
      ),
    ]
    // Never the project's main folder.
    expect(listed.map((item) => item.getAttribute('data-menu-choice'))).toEqual(['f-docs'])
    await press(listed[0])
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
