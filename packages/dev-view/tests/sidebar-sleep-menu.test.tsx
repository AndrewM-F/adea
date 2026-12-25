// adea#394 device re-run (omarchy, Dec 18): "Sleep" was missing from every session menu while
// three Pi agents sat idle in their terminals, though Wake showed on the sessions idle sleep had
// put to sleep. The sidebar planned Sleep on the run list it read when the session list last
// changed: each agent was still starting then, its conversation not yet one it could reopen, and
// the list was not read again while the window was not shown. Opening a session's menu now reads
// the runs again, so Sleep follows the agent as it is.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { DevWorkspaceSidebar } = await import('../src/sidebar/dev-workspace-sidebar')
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
const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const PROJECT = '00000000-0000-4000-8000-0000000000a1'

const sleepItem = () => document.querySelector<HTMLElement>('[data-dev-session-tab-sleep-item]')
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

test("a session's menu offers Sleep once its agent waits, though the runs were read while it started", async () => {
  localStorage.clear()
  let agentIdle = false
  const reads = { runs: 0 }
  const execute = async (command: DevCommand): Promise<DevReply> => {
    const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
    const ok = (value: unknown) => ({ ...base, ok: true, value }) as DevReply
    if (command.operation === 'dev.harness.runs') {
      reads.runs += 1
      return ok({
        items: [
          {
            id: 'run-1',
            runtimeSessionId: 'ses-1',
            terminalId: 'term-1',
            version: agentIdle ? 4 : 1,
            startedAt: '2026-12-18T10:00:00.000Z',
            // The host's rule: the conversation reopens once the agent named it.
            ...(agentIdle
              ? { state: 'awaiting_input', reopensInTerminal: true }
              : { state: 'starting' }),
          },
        ],
      })
    }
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
          {
            id: 'wt-1',
            projectId: PROJECT,
            kind: 'managed',
            provenance: 'adea',
            repoId: 'repo-1',
            branchRef: 'refs/heads/adea/task-1',
            generation: 1,
            version: 1,
          },
        ],
      })
    return ok({ items: [] })
  }
  const container = document.createElement('div')
  const tabsMount = document.createElement('div')
  document.body.append(container, tabsMount)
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
                title: 'Pi',
                worktreeId: 'wt-1',
                state: 'active',
                generation: 2,
                hasActivity: true,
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
        sessionTabsMount={tabsMount}
        onSelectSession={() => undefined}
        onBindingsChanged={async () => undefined}
        onWakeSession={() => undefined}
        announce={() => undefined}
      />
    ),
    container
  )
  try {
    let tab: HTMLElement | null = null
    for (let tick = 0; tick < 60; tick += 1) {
      await wait(5)
      tab = tabsMount.querySelector<HTMLElement>('[data-dev-session-tab="wt-1"]')
      if (tab && reads.runs > 0) break
    }
    expect(tab).not.toBeNull()
    // Read while the agent started, before it named a conversation to reopen: no Sleep, the
    // menu the device run saw.
    await rightClick(tab!)
    expect(document.body.textContent).toContain('Rename')
    expect(sleepItem()).toBeNull()
    await closeMenus()
    // The agent answered and waits; nothing else changed in the session list.
    agentIdle = true
    await wait(1_100)
    const readsBefore = reads.runs
    await rightClick(tab!)
    for (let tick = 0; tick < 40; tick += 1) {
      await wait(5)
      if (reads.runs > readsBefore) break
    }
    expect(reads.runs).toBeGreaterThan(readsBefore)
    let enabled = false
    for (let tick = 0; tick < 40 && !enabled; tick += 1) {
      await wait(5)
      flush()
      const item = sleepItem()
      enabled =
        item !== null &&
        !item.hasAttribute('data-disabled') &&
        item.getAttribute('aria-disabled') !== 'true'
    }
    expect(enabled).toBe(true)
    expect(sleepItem()?.textContent).toContain('Sleep')
    await closeMenus()
  } finally {
    dispose()
    container.remove()
    tabsMount.remove()
  }
})

const promptedBinding = (hasActivity: boolean) => ({
  id: PROJECT,
  name: 'App',
  repository: 'repo-1',
  repoIds: ['repo-1'],
  branch: 'main',
  source: 'local_repo' as const,
  version: 1,
  sessions: [
    {
      id: 'ses-1',
      title: 'Claude Code',
      worktreeId: 'wt-1',
      state: 'active',
      generation: 2,
      hasActivity,
      executionMode: 'worktree' as const,
    },
  ],
})
const idleRunExecute = async (command: DevCommand): Promise<DevReply> => {
  const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
  const ok = (value: unknown) => ({ ...base, ok: true, value }) as DevReply
  if (command.operation === 'dev.harness.runs')
    return ok({
      items: [
        {
          id: 'run-1',
          runtimeSessionId: 'ses-1',
          terminalId: 'term-1',
          version: 4,
          startedAt: '2026-12-18T10:00:00.000Z',
          state: 'awaiting_input',
          reopensInTerminal: true,
        },
      ],
    })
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
        {
          id: 'wt-1',
          projectId: PROJECT,
          kind: 'managed',
          provenance: 'adea',
          repoId: 'repo-1',
          branchRef: 'refs/heads/adea/task-1',
          generation: 1,
          version: 1,
        },
      ],
    })
  return ok({ items: [] })
}

// Omarchy device re-run (Dec 18, after !1821): Sleep was still missing from the session menus
// until a reload, while the runtime listed the run as idle and resumable. Re-reading the runs was
// not enough: whether anything was asked in the session (`hasActivity`) comes with the session
// list, which the host changes on the first prompt without telling the page, and the sidebar's copy
// still said nothing was asked. Opening the menu now reads the session list again as well.
test("a session's menu offers Sleep once it was prompted, though the session list was read before", async () => {
  localStorage.clear()
  // Listed before the first prompt; the host has recorded the prompt since.
  const [bindings, setBindings] = createSignal([promptedBinding(false)])
  let projectionReads = 0
  const container = document.createElement('div')
  const tabsMount = document.createElement('div')
  document.body.append(container, tabsMount)
  const dispose = render(
    () => (
      <DevWorkspaceSidebar
        runtime={{ execute: idleRunExecute } as never}
        scope={SCOPE}
        bindings={bindings() as never}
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
        sessionTabsMount={tabsMount}
        onSelectSession={() => undefined}
        onBindingsChanged={async () => {
          projectionReads += 1
          setBindings([promptedBinding(true)])
        }}
        onWakeSession={() => undefined}
        announce={() => undefined}
      />
    ),
    container
  )
  try {
    let tab: HTMLElement | null = null
    for (let tick = 0; tick < 60; tick += 1) {
      await wait(5)
      tab = tabsMount.querySelector<HTMLElement>('[data-dev-session-tab="wt-1"]')
      if (tab) break
    }
    expect(tab).not.toBeNull()
    await wait(50)
    await rightClick(tab!)
    let enabled = false
    for (let tick = 0; tick < 40 && !enabled; tick += 1) {
      await wait(5)
      flush()
      const item = sleepItem()
      enabled =
        item !== null &&
        !item.hasAttribute('data-disabled') &&
        item.getAttribute('aria-disabled') !== 'true'
    }
    expect(projectionReads).toBeGreaterThan(0)
    expect(enabled).toBe(true)
    await closeMenus()
  } finally {
    dispose()
    container.remove()
    tabsMount.remove()
  }
})
