// Switching into the Dev view must draw the person's own layout from the first frame. The
// sidebar used to guess before its reads answered: worktree mode "on" until GitButler's status
// came back (flashing the New worktree row and buttons for people with worktrees off), and the
// vertical layout's session rows until the horizontal layout's tab mount ref was set.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, GitButlerState, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createRoot, flush } = await import('solid-js')
const { DevWorkspaceSidebar } = await import('../src/sidebar/dev-workspace-sidebar')
const { createDevPendingStarts } = await import('../src/sidebar/pending-starts')
const { setDevSessionLayout } = await import('../src/layout/session-layout')
const { forgetGitButlerStates, knownWorktreeMode, rememberGitButlerState } =
  await import('../src/gitbutler/worktree-mode')
const { markNeedsYouSeen, needsYouSeen, reportNeedsYou, resetNeedsYou } =
  await import('../src/layout/needs-you')
const { pause, sidebarChunksLoaded } = await import('./until')
const { workspaceStore } = await import('@adea-ai/state')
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
const STATE: GitButlerState = {
  gitbutler: { state: 'missing' },
  testedVersion: '0.23.2',
  downloadMb: 60,
  install: { state: 'idle' },
  worktrees: true,
  worktreesLocked: false,
  consent: 'accepted',
  sessionBranches: [],
}

const settle = async (ticks = 10) => {
  for (let tick = 0; tick < ticks; tick += 1) await pause(5)
}

let dispose: (() => void) | undefined
beforeEach(() => {
  localStorage.clear()
  forgetGitButlerStates()
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})

/** A runtime whose GitButler status answers only when the test says so. */
function fakeRuntime() {
  let answer: ((state: GitButlerState) => void) | undefined
  const execute = (command: DevCommand): Promise<DevReply> => {
    const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
    const ok = (value: unknown) => ({ ...base, ok: true, value }) as DevReply
    if (command.operation === 'dev.gitbutler.status')
      return new Promise((resolve) => {
        answer = (state) => resolve(ok(state))
      })
    if (command.operation === 'dev.worktree.list')
      return Promise.resolve(
        ok({
          items: [
            {
              id: 'wt-main',
              projectId: PROJECT,
              kind: 'primary',
              repoId: 'repo-1',
              canonicalRoot: '/work/repo-1',
              headRef: 'refs/heads/main',
              generation: 1,
              version: 1,
            },
          ],
        })
      )
    return Promise.resolve(ok({ items: [] }))
  }
  return { runtime: { execute }, answer: (state: GitButlerState) => answer?.(state) }
}

function renderSidebar(
  runtime: { execute(command: DevCommand): Promise<DevReply> },
  options: { sessionTabs?: boolean; sessions?: readonly Record<string, unknown>[] } = {}
) {
  const container = document.createElement('div')
  document.body.appendChild(container)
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
            repoIds: ['repo-1'],
            branch: 'main',
            source: 'local_repo',
            version: 1,
            sessions: (options.sessions ?? []) as never,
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
        sessionTabs={options.sessionTabs}
        onSelectSession={() => undefined}
        onBindingsChanged={() => Promise.resolve()}
        announce={() => undefined}
      />
    ),
    container
  )
  flush()
}

const newWorktreeRow = () => document.querySelector('[data-slot="dev-new-worktree-row"]')
const groupBy = () => document.querySelector('[data-slot="workspace-nav-group-by"]')

describe('the Dev sidebar before its reads answer', () => {
  // Opening Dev view again reported "nobody waits" until the runs were read, which forgot every
  // wait the person had seen: its dot and its Needs you item came back.
  test('keeps the waits the person has seen', async () => {
    resetNeedsYou()
    reportNeedsYou(['ses-1', 'ses-2'])
    markNeedsYouSeen('ses-1')
    markNeedsYouSeen('ses-2')
    const { runtime } = fakeRuntime()
    const execute = async (command: DevCommand): Promise<DevReply> =>
      command.operation === 'dev.harness.runs'
        ? ({
            schemaVersion: 1,
            operation: command.operation,
            requestId: '',
            ok: true,
            value: {
              items: [
                { id: 'run-1', runtimeSessionId: 'ses-1', state: 'awaiting_input', version: 1 },
                { id: 'run-2', runtimeSessionId: 'ses-2', state: 'working', version: 1 },
              ],
            },
          } as unknown as DevReply)
        : runtime.execute(command)
    renderSidebar(
      { execute },
      {
        sessions: ['ses-1', 'ses-2'].map((id) => ({
          id,
          title: id,
          state: 'active',
          generation: 1,
          hasActivity: true,
          worktreeId: 'wt-main',
        })),
      }
    )
    expect(needsYouSeen('ses-1')).toBe(true)
    await settle()
    expect(needsYouSeen('ses-1')).toBe(true)
    resetNeedsYou()
  })

  test('draws no New worktree controls while the worktree mode is unknown', async () => {
    setDevSessionLayout('vertical')
    const { runtime, answer } = fakeRuntime()
    renderSidebar(runtime)
    expect(newWorktreeRow()).toBeNull()
    await settle()
    // Still unanswered: nothing worktree-mode is guessed.
    expect(newWorktreeRow()).toBeNull()
    expect(document.querySelector('[aria-label="New worktree in App"]')).toBeNull()

    answer(STATE)
    await settle()
    expect(newWorktreeRow()).not.toBeNull()
    // The answer is kept for the next mount.
    expect(knownWorktreeMode(SCOPE)).toBe('on')
  })

  // GitButler mode keeps the project's own New worktree (Andrew Dec 10: GitButler never blocks
  // worktrees); the top New worktree row stays a worktrees-on control.
  test('with worktrees off saved, the top New worktree row never shows', async () => {
    setDevSessionLayout('vertical')
    rememberGitButlerState(SCOPE, { ...STATE, worktrees: false })
    forgetGitButlerStates() // a fresh page: only the device's saved mode is left
    expect(knownWorktreeMode(SCOPE)).toBe('off')
    const { runtime, answer } = fakeRuntime()
    renderSidebar(runtime)
    expect(newWorktreeRow()).toBeNull()
    await settle()
    expect(newWorktreeRow()).toBeNull()
    answer({ ...STATE, worktrees: false })
    await settle()
    expect(newWorktreeRow()).toBeNull()
  })

  test('with worktrees on saved, New worktree is there on the first render', () => {
    setDevSessionLayout('vertical')
    rememberGitButlerState(SCOPE, STATE)
    const { runtime } = fakeRuntime()
    renderSidebar(runtime)
    expect(newWorktreeRow()).not.toBeNull()
  })

  test('the horizontal layout lists only projects before the tabs mount exists', () => {
    setDevSessionLayout('horizontal')
    const { runtime } = fakeRuntime()
    renderSidebar(runtime, { sessionTabs: true })
    // The vertical layout's Group by control (and session rows) never draw.
    expect(document.querySelector('[data-slot="workspace-nav-actions"]')).not.toBeNull()
    expect(groupBy()).toBeNull()
  })

  test('the vertical layout keeps its Group by control', () => {
    setDevSessionLayout('vertical')
    const { runtime } = fakeRuntime()
    renderSidebar(runtime, { sessionTabs: false })
    expect(groupBy()).not.toBeNull()
  })
})

const ok = (command: DevCommand, value: unknown) =>
  ({
    schemaVersion: 1,
    operation: command.operation,
    requestId: '',
    ok: true,
    value,
  }) as DevReply

describe("a project's collapsed running count", () => {
  test('counts two working terminal agents in one session, not just the session row', async () => {
    setDevSessionLayout('vertical')
    rememberGitButlerState(SCOPE, { ...STATE, worktrees: false })
    const { runtime } = fakeRuntime()
    const execute = (command: DevCommand): Promise<DevReply> => {
      if (command.operation === 'dev.harness.runs')
        return Promise.resolve(
          ok(command, {
            items: [
              {
                id: 'run-1',
                runtimeSessionId: 'session-1',
                terminalId: 'term-own',
                state: 'working',
                version: 1,
              },
            ],
          })
        )
      if (command.operation === 'dev.terminal.list')
        return Promise.resolve(
          ok(command, {
            items: [
              {
                id: 'term-own',
                runtimeSessionId: 'session-1',
                worktreeId: 'wt-main',
                state: 'running',
                agentStatus: { state: 'working', app: 'pi' },
              },
              {
                id: 'term-manual',
                runtimeSessionId: 'session-1',
                worktreeId: 'wt-main',
                state: 'running',
                agentStatus: { state: 'working', app: 'pi' },
              },
            ],
          })
        )
      return runtime.execute(command)
    }
    workspaceStore.getState().toggleProjectCollapsed(PROJECT)
    renderSidebar(
      { execute },
      {
        sessionTabs: false,
        sessions: [
          {
            id: 'session-1',
            title: 'Pi',
            worktreeId: 'wt-main',
            state: 'active',
            generation: 1,
            hasActivity: true,
          },
        ],
      }
    )
    await settle()
    const summary = document.querySelector('[data-meta="summary"]')
    expect(summary?.textContent).toContain('2 running')
    workspaceStore.getState().toggleProjectCollapsed(PROJECT)
  })
})

describe('the vertical layout session rows', () => {
  test('lead the name with the session execution mode mark, as the horizontal tab does', async () => {
    setDevSessionLayout('vertical')
    rememberGitButlerState(SCOPE, STATE)
    const { runtime } = fakeRuntime()
    renderSidebar(runtime, {
      sessionTabs: false,
      sessions: [
        {
          id: 'session-1',
          title: 'Fix login',
          worktreeId: 'wt-main',
          state: 'ready',
          executionMode: 'worktree',
        },
      ],
    })
    await settle()
    const marks = [...document.querySelectorAll('[data-leaf-id] [data-execution-mode]')]
    expect(marks.length).toBeGreaterThan(0)
    const mark = marks[0]!
    expect(mark.getAttribute('data-execution-mode')).toBe('worktree')
    // The same icon as the tab's mark, named for screen readers, before the row's name.
    expect(mark.querySelector('[data-execution-mode-icon="worktree"]')).not.toBeNull()
    expect(mark.textContent).toContain('Worktree on This computer · main')
    const row = mark.closest('[data-leaf-id]')!
    expect(row.querySelector('[data-slot="workspace-nav-name"]')).not.toBeNull()
    expect(row.querySelector('svg.lucide-circle')).toBeNull()
  })
})
