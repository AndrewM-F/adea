// A person's first project: a folder that is not a Git repository was added, then every start said
// "main checkout is not listed by the runtime yet. Try again in a moment", which no wait could
// change. And an add that failed left its project selected, so Dev view said "That project link is
// no longer available" and moved the person to another project.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createRoot, createSignal, flush } = await import('solid-js')
const { DevWorkspaceSidebar } = await import('../src/sidebar/dev-workspace-sidebar')
const { createDevPendingStarts } = await import('../src/sidebar/pending-starts')
const { pause, sidebarChunksLoaded } = await import('./until')
await sidebarChunksLoaded()

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
  document.body.replaceChildren()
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

const settle = async () => {
  for (let tick = 0; tick < 40; tick += 1) await pause(5)
}

const repo = (git: boolean) => ({ id: 'repo-1', kind: git ? 'git' : 'folder', version: 1 })

/** A project whose folder has no Git, until `gitInit` runs in it. */
function mount(options: { refuseImport?: boolean } = {}) {
  let git = false
  let proven = false
  const operations: string[] = []
  const execute = async (command: DevCommand): Promise<DevReply> => {
    operations.push(command.operation)
    const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
    const ok = (value: unknown) => ({ ...base, ok: true, value }) as DevReply
    switch (command.operation) {
      case 'dev.repo.list':
        return ok({ items: [repo(proven)] })
      case 'dev.repo.inspect':
        proven = git
        return ok({ repo: repo(proven) })
      case 'dev.repo.initialize':
        git = proven = true
        return ok(repo(true))
      case 'dev.worktree.list':
        return ok({
          items: proven
            ? [
                {
                  id: 'wt-main',
                  projectId: PROJECT,
                  kind: 'primary',
                  repoId: 'repo-1',
                  headRef: 'refs/heads/main',
                  generation: 1,
                  version: 1,
                },
              ]
            : [],
        })
      case 'dev.gitbutler.status':
        return new Promise(() => undefined)
      case 'dev.project.authorizeRoot':
        return ok({ id: 'root-1', canonicalRoot: '/home/me/site' })
      case 'dev.project.import':
        return options.refuseImport
          ? ({
              ...base,
              ok: false,
              error: { code: 'path_denied', retryable: false, message: 'no' },
            } as DevReply)
          : ok({ id: PROJECT })
      case 'dev.worktree.create':
        return proven
          ? ok({ worktree: { id: 'wt-new' } })
          : ({
              ...base,
              ok: false,
              error: { code: 'invalid_state', retryable: false, message: 'no' },
            } as DevReply)
      case 'dev.session.create':
        return ok({ id: 'ses-new', generation: 1 })
      default:
        return ok({ items: [], entries: [], parentPath: '/' })
    }
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const pendingStarts = createRoot(() => createDevPendingStarts())
  const [selected, setSelected] = createSignal(PROJECT)
  const selections: { projectId: string; sessionId: string | null }[] = []
  let openAdd: (() => void) | undefined
  const dispose = render(
    () => (
      <DevWorkspaceSidebar
        runtime={{ execute } as never}
        scope={SCOPE}
        bindings={[
          {
            id: PROJECT,
            name: 'Notes',
            repository: 'repo-1',
            repoIds: ['repo-1'],
            branch: '',
            source: 'local_repo',
            version: 1,
            sessions: [],
          },
        ]}
        bindingsLoaded
        host={{
          activeWorkspaceId: SCOPE.workspaceId,
          projects: [{ id: PROJECT, name: 'Notes', sortOrder: 0 }],
        }}
        selectedProjectId={selected()}
        selectedSessionId=""
        compactOpen={false}
        onOpenChange={() => undefined}
        wideViewportAtLoad
        pendingStarts={pendingStarts}
        pickFolder={async () => '/home/me/site'}
        registerAddProject={(open) => {
          openAdd = open
        }}
        onSelectSession={(projectId, sessionId) => {
          selections.push({ projectId, sessionId })
          setSelected(projectId)
        }}
        onBindingsChanged={async () => undefined}
        announce={() => undefined}
      />
    ),
    container
  )
  return {
    operations,
    pendingStarts,
    selections,
    dispose,
    gitInit: () => (git = true),
    openAdd: () => openAdd?.(),
  }
}

const newSession = () => {
  document.querySelector<HTMLElement>('[aria-label="New session in Notes"]')!.click()
  flush()
}

const answer = (label: string) => {
  const buttons = [...document.querySelectorAll<HTMLElement>('[role="alertdialog"] button')]
  buttons.find((button) => button.textContent?.trim() === label)!.click()
  flush()
}

describe('a project folder without Git', () => {
  test('a start offers to make it a repository, and then runs in the folder itself', async () => {
    const view = mount()
    await settle()
    newSession()
    await settle()
    answer('Start repository')
    await settle()
    expect(view.operations).toContain('dev.repo.initialize')
    expect(view.operations).toContain('dev.session.create')
    // A worktree would hold none of the files, which are not committed yet.
    const after = view.operations.slice(view.operations.indexOf('dev.repo.initialize'))
    expect(after).not.toContain('dev.worktree.create')
    expect(view.pendingStarts.failures().has(PROJECT)).toBe(false)
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    view.dispose()
  })

  test('a start says it is not a Git repository, and works once it is one', async () => {
    const view = mount()
    await settle()
    newSession()
    await settle()
    expect(document.body.textContent).toContain('Start a Git repository in Notes?')
    answer('Cancel')
    await settle()
    expect(view.pendingStarts.failures().get(PROJECT)).toBe(
      'Notes is not a Git repository, so no session can start in it.'
    )
    expect(view.operations).not.toContain('dev.repo.initialize')
    expect(view.operations).not.toContain('dev.session.create')
    view.gitInit()
    newSession()
    await settle()
    expect(view.operations).toContain('dev.session.create')
    expect(view.pendingStarts.failures().has(PROJECT)).toBe(false)
    view.dispose()
  })
})

describe('an add that fails', () => {
  test('goes back to the project that was on show', async () => {
    const view = mount({ refuseImport: true })
    await settle()
    view.openAdd()
    await settle()
    const open = [...document.querySelectorAll('button')].find((button) =>
      /Open in Finder|Open folder…/.test(button.textContent ?? '')
    )!
    open.click()
    await settle()
    expect(view.selections).toHaveLength(2)
    expect(view.selections[0]!.projectId).not.toBe(PROJECT)
    expect(view.selections[1]).toEqual({ projectId: PROJECT, sessionId: null })
    expect(view.pendingStarts.projects()).toEqual([])
    view.dispose()
  })
})
