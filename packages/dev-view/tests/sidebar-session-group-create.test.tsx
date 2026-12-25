// adea#397 device check (Dec 18): Tabs = Vertical, a session row's Add to group › New group…,
// named and created, took the whole app down ("Unable to open ADEA"), and every reload that read
// the group back did too: a memo made before the tree it reads kept a ReferenceError and threw it
// at the first group member drawn. The Groups section now draws the group with its session.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope, SessionGroup } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { DevWorkspaceSidebar } = await import('../src/sidebar/dev-workspace-sidebar')
const { setDevSessionLayout } = await import('../src/layout/session-layout')
const { DEV_NAV_MARKS_STORAGE_KEY } = await import('../src/sidebar/nav-marks')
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

const settle = () => pause(5)

async function mountSidebar(groups: SessionGroup[]) {
  localStorage.removeItem(DEV_NAV_MARKS_STORAGE_KEY)
  setDevSessionLayout('vertical')
  const execute = async (command: DevCommand): Promise<DevReply> => {
    const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
    const ok = (value: unknown) => ({ ...base, ok: true, value }) as DevReply
    const body = command.body as Record<string, unknown>
    switch (command.operation) {
      case 'dev.sessionGroup.list':
        return ok({ items: groups })
      case 'dev.sessionGroup.put': {
        const group = {
          id: 'grp-1',
          name: body.name,
          pinned: false,
          order: 0,
          version: 1,
          members: body.members,
          createdAt: '2026-12-18T00:00:00.000Z',
          updatedAt: '2026-12-18T00:00:00.000Z',
        } as unknown as SessionGroup
        groups.push(group)
        return ok(group)
      }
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
          ],
        })
      default:
        return ok({ items: [] })
    }
  }
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <DevWorkspaceSidebar
        runtime={{ execute } as never}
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
                state: 'active',
                generation: 1,
                worktreeId: 'wt-main',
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
        announce={() => undefined}
      />
    ),
    container
  )
  for (let tick = 0; tick < 30; tick += 1) await settle()
  return {
    container,
    dispose: () => {
      dispose()
      container.remove()
    },
  }
}

describe('session groups in the Dev sidebar', () => {
  test('a group holding a listed session renders', async () => {
    const view = await mountSidebar([
      {
        id: 'grp-1',
        name: 'Release',
        pinned: false,
        order: 0,
        version: 1,
        members: [{ runtimeSessionId: 'ses-1' }],
      } as unknown as SessionGroup,
    ])
    const group = view.container.querySelector('[data-dev-session-group="grp-1"]')
    expect(group?.textContent).toContain('Release')
    expect(group?.querySelector('[data-dev-session-group-member="wt-main"]')).not.toBeNull()
    view.dispose()
  })
})
