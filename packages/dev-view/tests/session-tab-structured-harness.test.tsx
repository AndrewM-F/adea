// Omarchy device re-run (Dec 18, main at 7757fe9c): a session switched from Pi to Claude Code and
// a Compare candidate on Claude Code both run Claude over its stream-json lane, so their terminal
// runs a plain shell and its foreground names nothing; their tab and pane header read "Terminal".
// A session whose harness the host launched is named for that harness whatever the foreground says.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { DevWorkspaceSidebar, sessionHarnessesOf } =
  await import('../src/sidebar/dev-workspace-sidebar')
const { reportSessionPanes } = await import('../src/layout/session-panes')
const { sessionHarnessAgent } = await import('../src/terminal/running-agents')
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

test('each live run names its session by its harness; an ended or alongside run does not', () => {
  const named = sessionHarnessesOf([
    { runtimeSessionId: 'structured', state: 'awaiting_input', harnessName: 'Claude Code' },
    { runtimeSessionId: 'ended', state: 'completed', harnessName: 'Pi' },
    { runtimeSessionId: 'beside', state: 'running', harnessName: 'Codex', alongside: true },
    { runtimeSessionId: 'unknown', state: 'running', harnessName: 'Some Agent' },
  ])
  expect(named.get('structured')).toEqual({ id: 'claude-code', name: 'Claude Code' })
  expect(named.has('ended')).toBe(false)
  expect(named.has('beside')).toBe(false)
  expect(named.get('unknown')).toEqual({ id: 'some-agent', name: 'Some Agent' })
})

/** The host: one live run on the stream-json lane, which no terminal is bound to. */
const execute = async (command: DevCommand): Promise<DevReply> => {
  const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
  const ok = (value: unknown) => ({ ...base, ok: true, value }) as DevReply
  if (command.operation === 'dev.harness.runs')
    return ok({
      items: [
        {
          id: 'run-1',
          runtimeSessionId: 'ses-1',
          // The stream-json lane: no terminal is bound to the run.
          state: 'awaiting_input',
          version: 3,
          startedAt: '2026-12-18T10:00:00.000Z',
          agentProfile: { id: 'device-lead', version: 1, displayName: 'Claude Code' },
        },
      ],
    })
  if (command.operation === 'dev.worktree.list')
    return ok({
      items: [
        {
          id: 'wt-1',
          projectId: PROJECT,
          kind: 'managed',
          provenance: 'adea',
          repoId: 'repo-1',
          branchRef: 'refs/heads/adea/compare-1',
          generation: 1,
          version: 1,
        },
      ],
    })
  return ok({ items: [] })
}

test("a structured Claude Code session's tab is named Claude Code, not Terminal", async () => {
  localStorage.clear()
  // The session is on show: its pane's terminal runs a shell that names nothing.
  reportSessionPanes('ses-1', [{ leafId: 'leaf-1', terminalId: 'term-1' }], 'leaf-1')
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
                title: 'Write answer.txt',
                worktreeId: 'wt-1',
                state: 'active',
                generation: 1,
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
        announce={() => undefined}
      />
    ),
    container
  )
  try {
    let label: string | undefined
    for (let tick = 0; tick < 100; tick += 1) {
      await wait(5)
      label = tabsMount
        .querySelector('[data-dev-session-tab="wt-1"] [data-dev-session-tab-label]')
        ?.textContent?.trim()
      if (label === 'Claude Code') break
    }
    expect(label).toBe('Claude Code')
    // The pane header reads the same store.
    expect(sessionHarnessAgent('ses-1')?.name).toBe('Claude Code')
  } finally {
    dispose()
    container.remove()
    tabsMount.remove()
  }
})
