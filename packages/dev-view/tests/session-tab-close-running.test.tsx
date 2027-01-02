// Closing a session's tab ends every agent and command in it. Closing a terminal pane asked first
// when something ran there; the tab closed without a word. Both now ask with the same card.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { DevWorkspaceSidebar } = await import('../src/sidebar/dev-workspace-sidebar')
const { setDevSessionLayout } = await import('../src/layout/session-layout')
const { pendingDevOpen, settleDevOpen } = await import('../src/layout/open-request')
const { reportSessionPanes } = await import('../src/layout/session-panes')
const { reportTerminalAgent, reportTerminalCommand, runningInSession, setRememberedAgentStore } =
  await import('../src/terminal/running-agents')
const { pause, sidebarChunksLoaded } = await import('./until')
await sidebarChunksLoaded()

const CLAUDE = { id: 'claude-code', name: 'Claude Code' }
const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const PROJECT = '00000000-0000-4000-8000-0000000000a1'

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
  setRememberedAgentStore(undefined)
})
afterEach(() => {
  for (const terminalId of ['term-1', 'term-2']) {
    reportTerminalAgent(terminalId, undefined)
    reportTerminalCommand(terminalId, undefined)
  }
  settleDevOpen()
  jest.useRealTimers()
})
afterAll(() => GlobalRegistrator.unregister())

type Run = Readonly<{ state: string; displayName?: string }>
type Options = { layout?: 'horizontal' | 'vertical'; run?: Run; asleep?: boolean }

const settle = async () => {
  flush()
  for (let tick = 0; tick < 30; tick += 1) await pause(5)
}
const card = () => document.querySelector<HTMLElement>('[data-dev-close-confirm]')

async function mount(options: Options = {}) {
  localStorage.clear()
  const layout = options.layout ?? 'horizontal'
  setDevSessionLayout(layout)
  const operations: string[] = []
  let archived = false
  const execute = async (command: DevCommand): Promise<DevReply> => {
    operations.push(command.operation)
    const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
    const ok = (value: unknown) => ({ ...base, ok: true, value }) as DevReply
    if (command.operation === 'dev.session.get')
      return ok({ id: 'ses-1', generation: 1, hasActivity: true })
    if (command.operation === 'dev.session.archive') {
      archived = true
      return ok({ id: 'ses-1' })
    }
    if (command.operation === 'dev.harness.runs' && options.run)
      return ok({
        items: [
          {
            id: 'run-1',
            runtimeSessionId: 'ses-1',
            state: options.run.state,
            version: 1,
            startedAt: '2027-01-02T10:00:00.000Z',
            ...(options.run.displayName
              ? { agentProfile: { id: 'p', version: 1, displayName: options.run.displayName } }
              : {}),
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
        ],
      })
    return ok({ items: [] })
  }
  const session = {
    id: 'ses-1',
    title: 'Fix login',
    worktreeId: 'wt-main',
    state: 'active' as const,
    generation: 1,
    hasActivity: true,
    ...(options.asleep ? { sleep: { since: '2027-01-02T10:00:00.000Z' } } : {}),
  }
  const [sessions, setSessions] = createSignal([session])
  let tabs: { closeSelected(): boolean } | undefined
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
            sessions: sessions(),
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
        {...(layout === 'horizontal' ? { sessionTabsMount: tabsMount } : {})}
        onSelectSession={() => undefined}
        onBindingsChanged={async () => {
          if (archived) setSessions([])
        }}
        registerSessionTabs={(api) => {
          tabs = api
        }}
        announce={() => undefined}
      />
    ),
    container
  )
  await settle()
  return {
    card,
    closed: () => operations.includes('dev.session.archive'),
    closeByButton: async () => {
      tabsMount.querySelector<HTMLElement>('[data-dev-session-tab-close]')!.click()
      await settle()
    },
    closeByShortcut: async () => {
      tabs!.closeSelected()
      await settle()
    },
    press: async (label: string) => {
      const buttons = [...(card()?.querySelectorAll('button') ?? [])]
      buttons
        .find((button) => (button.getAttribute('aria-label') ?? button.textContent) === label)!
        .click()
      await settle()
    },
    dispose: () => {
      dispose()
      container.remove()
      tabsMount.remove()
    },
  }
}

test('a tab with a running agent asks first; Cancel keeps the session, Close Session ends it', async () => {
  reportSessionPanes('ses-1', [{ leafId: 'leaf-1', terminalId: 'term-1' }], 'leaf-1')
  reportTerminalAgent('term-1', CLAUDE, 'ses-1')
  const view = await mount()
  await view.closeByButton()
  expect(view.card()?.textContent).toContain('Did you mean to close this session?')
  expect(view.card()?.textContent).toContain('Claude Code is still running')
  expect(view.closed()).toBe(false)
  await view.press('Cancel')
  expect(view.card()).toBeNull()
  expect(view.closed()).toBe(false)
  await view.closeByButton()
  await view.press('Close Session')
  expect(view.card()).toBeNull()
  expect(view.closed()).toBe(true)
  view.dispose()
})

test('the shortcut asks too, also in the vertical layout', async () => {
  reportSessionPanes('ses-1', [{ leafId: 'leaf-1', terminalId: 'term-1' }], 'leaf-1')
  reportTerminalAgent('term-1', CLAUDE, 'ses-1')
  for (const layout of ['horizontal', 'vertical'] as const) {
    const view = await mount({ layout })
    await view.closeByShortcut()
    expect(view.card()?.textContent).toContain('Claude Code is still running')
    expect(view.closed()).toBe(false)
    view.dispose()
  }
})

test('the card lists every pane that runs something, and Show pane goes to it', async () => {
  reportSessionPanes(
    'ses-1',
    [
      { leafId: 'leaf-1', terminalId: 'term-1' },
      { leafId: 'leaf-2', terminalId: 'term-2' },
    ],
    'leaf-1'
  )
  reportTerminalAgent('term-1', CLAUDE, 'ses-1')
  reportTerminalCommand('term-2', 'bun run dev')
  const view = await mount()
  await view.closeByButton()
  expect(view.card()?.querySelectorAll('li').length).toBe(2)
  await view.press('Show bun run dev')
  expect(view.card()).toBeNull()
  expect(view.closed()).toBe(false)
  expect(pendingDevOpen()).toMatchObject({ runtimeSessionId: 'ses-1', terminalId: 'term-2' })
  view.dispose()
})

test('an idle session closes at once, and so does a sleeping one', async () => {
  reportSessionPanes('ses-1', [{ leafId: 'leaf-1', terminalId: 'term-1' }], 'leaf-1')
  const idle = await mount()
  await idle.closeByButton()
  expect(idle.card()).toBeNull()
  expect(idle.closed()).toBe(true)
  idle.dispose()

  // Its agent ended when it went to sleep; the name remembered for its terminal stays.
  reportTerminalAgent('term-1', CLAUDE, 'ses-1')
  const asleep = await mount({ asleep: true })
  await asleep.closeByButton()
  expect(asleep.card()).toBeNull()
  expect(asleep.closed()).toBe(true)
  asleep.dispose()
})

test('an agent the host runs in no terminal counts, named or not', async () => {
  reportSessionPanes('ses-1', [{ leafId: 'leaf-1', terminalId: 'term-1' }], 'leaf-1')
  const named = await mount({ run: { state: 'awaiting_input', displayName: 'Claude Code' } })
  await named.closeByButton()
  expect(named.card()?.textContent).toContain('Claude Code is still running')
  named.dispose()

  const unnamed = await mount({ run: { state: 'working' } })
  await unnamed.closeByButton()
  expect(unnamed.card()?.textContent).toContain('An agent is still running')
  unnamed.dispose()
})

test('a session not shown since the app started counts the agent its tab is marked with', () => {
  reportTerminalAgent('term-2', CLAUDE, 'ses-never-shown')
  expect(runningInSession('ses-never-shown', [])).toEqual([
    { runtimeSessionId: 'ses-never-shown', running: 'Claude Code', agent: CLAUDE },
  ])
  // With its panes known, only what they show counts: a closed pane's agent is not listed.
  expect(runningInSession('ses-never-shown', ['term-1'])).toEqual([])
})
