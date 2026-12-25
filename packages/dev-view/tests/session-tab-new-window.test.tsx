// adea#404 P2 (omarchy device run, Dec 18): one session could not be popped out. In the default
// horizontal layout the sidebar lists projects only and a project's sessions are its tabs, so a
// session has no sidebar row to right-click, and the tab's menu offered only Rename and Close. The
// tab's menu now offers "Open in new window" wherever the host can make windows.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { DevSessionTabs } = await import('../src/sidebar/session-tabs')
const { DevWorkspaceSidebar } = await import('../src/sidebar/dev-workspace-sidebar')
const { DEFAULT_DEV_SESSION_LAYOUT } = await import('../src/layout/session-layout')
const { pause, sidebarChunksLoaded } = await import('./until')
await sidebarChunksLoaded()

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

afterAll(() => GlobalRegistrator.unregister())

const wait = (ms: number) => pause(ms)
const newWindowItem = () =>
  document.querySelector<HTMLElement>('[data-dev-session-tab-new-window-item]')
const rightClick = async (trigger: HTMLElement) => {
  trigger.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 4, clientY: 4 })
  )
  flush()
  await wait(20)
  flush()
}
const closeMenus = async () => {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  flush()
  await wait(20)
}

const mountTabs = (view: () => unknown) => {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(view as never, host)
  flush()
  return {
    host,
    done: () => {
      dispose()
      host.remove()
    },
  }
}

test("a live tab's menu opens its session in a new window; a closed tab's does not", async () => {
  const opened: string[] = []
  const { host, done } = mountTabs(() => (
    <DevSessionTabs
      projectName="adea"
      tabs={[
        { id: 'leaf-a', label: 'Pi', status: 'idle' },
        { id: 'wt-b', label: 'adea/feature', status: 'idle', closed: true },
      ]}
      activeId="leaf-a"
      onSelect={() => undefined}
      onClose={() => undefined}
      onRename={() => undefined}
      onDeleteWorktree={() => undefined}
      onOpenInNewWindow={(id) => opened.push(id)}
    />
  ))
  await rightClick(host.querySelector<HTMLElement>('[data-dev-session-tab="leaf-a"]')!)
  expect(newWindowItem()?.textContent).toContain('Open in new window')
  newWindowItem()!.click()
  flush()
  expect(opened).toEqual(['leaf-a'])
  await closeMenus()
  // A closed tab has no session to show: a click there starts one first.
  await rightClick(host.querySelector<HTMLElement>('[data-dev-session-tab="wt-b"]')!)
  expect(document.querySelector('[data-dev-session-tab-delete-worktree-item]')).not.toBeNull()
  expect(newWindowItem()).toBeNull()
  await closeMenus()
  done()
})

test('without a host that makes windows the tab menu does not offer it', async () => {
  const { host, done } = mountTabs(() => (
    <DevSessionTabs
      projectName="adea"
      tabs={[{ id: 'leaf-a', label: 'Pi', status: 'idle' }]}
      activeId="leaf-a"
      onSelect={() => undefined}
      onClose={() => undefined}
      onRename={() => undefined}
    />
  ))
  await rightClick(host.querySelector<HTMLElement>('[data-dev-session-tab="leaf-a"]')!)
  expect(document.body.textContent).toContain('Rename')
  expect(newWindowItem()).toBeNull()
  await closeMenus()
  done()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const PROJECT = '00000000-0000-4000-8000-0000000000a1'

/** The device run's project: three live sessions, each in a worktree of its own. */
const fakeRuntime = { execute }
async function execute(command: DevCommand): Promise<DevReply> {
  const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
  const ok = (value: unknown) => ({ ...base, ok: true, value }) as DevReply
  if (command.operation === 'dev.worktree.list')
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
        ...[1, 2, 3].map((n) => ({
          id: `wt-${n}`,
          projectId: PROJECT,
          kind: 'managed',
          provenance: 'adea',
          repoId: 'repo-1',
          branchRef: `refs/heads/adea/task-${n}`,
          generation: 1,
          version: 1,
        })),
      ],
    })
  return ok({ items: [] })
}

test('with the default layout a session pops out from its tab, as its row does vertically', async () => {
  // The default: projects in the sidebar, a project's sessions as tabs over the panes.
  expect(DEFAULT_DEV_SESSION_LAYOUT).toBe('horizontal')
  localStorage.clear()
  const opened: unknown[] = []
  const container = document.createElement('div')
  const tabsMount = document.createElement('div')
  document.body.append(container, tabsMount)
  const dispose = render(
    () => (
      <DevWorkspaceSidebar
        runtime={fakeRuntime as never}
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
            sessions: [1, 2, 3].map((n) => ({
              id: `ses-${n}`,
              title: `Task ${n}`,
              worktreeId: `wt-${n}`,
              state: 'active' as const,
              generation: 1,
              executionMode: 'worktree' as const,
            })),
          },
        ]}
        bindingsLoaded
        host={{
          activeWorkspaceId: SCOPE.workspaceId,
          projects: [{ id: PROJECT, name: 'App', sortOrder: 0 }],
        }}
        selectedProjectId={PROJECT}
        selectedSessionId="ses-2"
        compactOpen={false}
        onOpenChange={() => undefined}
        wideViewportAtLoad
        sessionTabsMount={tabsMount}
        onSelectSession={() => undefined}
        onBindingsChanged={async () => undefined}
        announce={() => undefined}
        openInNewWindow={(target) => opened.push(target)}
      />
    ),
    container
  )
  try {
    let trigger: HTMLElement | null = null
    for (let tick = 0; tick < 60 && !trigger; tick += 1) {
      await wait(5)
      trigger = tabsMount.querySelector<HTMLElement>('[data-dev-session-tab="wt-2"]')
    }
    // Every live session is a tab of its project.
    expect(tabsMount.querySelectorAll('[data-dev-session-tab]').length).toBe(3)
    await rightClick(trigger!)
    expect(newWindowItem()?.textContent).toContain('Open in new window')
    newWindowItem()!.click()
    flush()
    await wait(5)
    expect(opened).toEqual([
      { kind: 'session', projectId: PROJECT, sessionId: 'ses-2', title: 'adea/task-2' },
    ])
    await closeMenus()
  } finally {
    dispose()
    container.remove()
    tabsMount.remove()
  }
})
