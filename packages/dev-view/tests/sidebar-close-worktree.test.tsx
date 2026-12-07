// #336 Q32 (omarchy recheck): with Worktree as the machine default, closing a session (its row's
// Archive, its tab's Close or ×, Alt+Shift+W) only archived the worktree. The session stayed listed
// as a row of its own and a tab, Settings › Archived sessions stayed empty, and closing that row
// again said "is not listed by the runtime yet". Every close path now closes the row's sessions:
// each is archived (the host archives its own worktree with it), so the row and tab go and the
// session waits in Archived sessions with Restore and Delete.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { DevWorkspaceSidebar } = await import('../src/sidebar/dev-workspace-sidebar')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const PROJECT = '00000000-0000-4000-8000-0000000000a1'

const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

/** A runtime listing the checkout and, unless `archived`, the session's own worktree. */
function fakeRuntime(options: { worktreeArchived?: boolean } = {}) {
  const operations: string[] = []
  const execute = async (command: DevCommand): Promise<DevReply> => {
    operations.push(command.operation)
    const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
    const ok = (value: unknown) => ({ ...base, ok: true, value }) as DevReply
    switch (command.operation) {
      case 'dev.worktree.list':
        return ok({
          items: [
            {
              id: 'wt-main',
              projectId: PROJECT,
              kind: 'primary',
              repoId: 'repo-1',
              headRef: 'refs/heads/main',
              generation: 1,
              version: 1,
            },
            {
              id: 'wt-1',
              projectId: PROJECT,
              kind: 'managed',
              provenance: 'adea',
              repoId: 'repo-1',
              branchRef: 'refs/heads/adea/feature',
              generation: 1,
              version: 1,
              ...(options.worktreeArchived ? { archived: true } : {}),
            },
          ],
        })
      case 'dev.session.get':
        return ok({ id: 'ses-1', generation: 1, executionMode: 'worktree', hasActivity: false })
      case 'dev.session.archive':
        return ok({ id: 'ses-1' })
      default:
        return ok({ items: [] })
    }
  }
  return { operations, runtime: { execute } }
}

async function mountSidebar(options: { worktreeArchived?: boolean } = {}) {
  const { operations, runtime } = fakeRuntime(options)
  const errors: string[] = []
  const announced: string[] = []
  let tabs: { closeSelected(): boolean } | undefined
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <DevWorkspaceSidebar
        runtime={runtime as never}
        scope={SCOPE}
        bindings={[
          {
            id: PROJECT,
            name: 'App',
            repository: 'repo-1',
            repoIds: ['repo-1'],
            branch: 'main',
            source: 'local_repo',
            version: 1,
            sessions: [
              {
                id: 'ses-1',
                title: 'Feature',
                worktreeId: 'wt-1',
                state: 'active',
                generation: 1,
                executionMode: 'worktree',
              },
            ],
          },
        ]}
        bindingsLoaded
        host={{
          activeWorkspaceId: SCOPE.workspaceId,
          projects: [{ id: PROJECT, name: 'App', sortOrder: 0 }],
        }}
        selectedProjectId={PROJECT}
        selectedSessionId="ses-1"
        compactOpen={false}
        onOpenChange={() => undefined}
        wideViewportAtLoad
        onSelectSession={() => undefined}
        onBindingsChanged={async () => undefined}
        registerSessionTabs={(api) => {
          tabs = api
        }}
        announce={(text) => {
          announced.push(text)
          if (text.includes('not listed') || text.includes('could not')) errors.push(text)
        }}
      />
    ),
    container
  )
  for (let tick = 0; tick < 10; tick += 1) await settle()
  return { operations, errors, announced, tabs: () => tabs, dispose }
}

describe('closing a Worktree session (#336 Q32)', () => {
  test('the tab close (and its shortcut) archives the session, never the worktree alone', async () => {
    const view = await mountSidebar()
    expect(view.tabs()?.closeSelected()).toBe(true)
    for (let tick = 0; tick < 20; tick += 1) await settle()
    expect(view.operations).toContain('dev.session.archive')
    expect(view.operations).not.toContain('dev.worktree.archive')
    // The worktree list is read again, so the archived worktree's row goes with its session.
    const lists = view.operations.filter((operation) => operation === 'dev.worktree.list')
    expect(lists.length).toBeGreaterThan(1)
    expect(view.errors).toEqual([])
    expect(view.announced).toContain('adea/feature archived.')
    view.dispose()
  })

  test('a session left on a worktree archived on its own closes too, with no "not listed"', async () => {
    const view = await mountSidebar({ worktreeArchived: true })
    expect(view.tabs()?.closeSelected()).toBe(true)
    for (let tick = 0; tick < 20; tick += 1) await settle()
    expect(view.operations).toContain('dev.session.archive')
    expect(view.errors).toEqual([])
    view.dispose()
  })
})
