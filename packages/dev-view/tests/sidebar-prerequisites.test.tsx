// The New session menu reads what each mode still lacks on this computer. Git installed from
// Settings › Machines › Execution was not seen by the sidebar behind it: New session went on
// saying it needs Git until the app restarted.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createRoot, flush } = await import('solid-js')
const { DevWorkspaceSidebar } = await import('../src/sidebar/dev-workspace-sidebar')
const { createDevPendingStarts } = await import('../src/sidebar/pending-starts')
const { runtimePrerequisitePort } = await import('../src/prerequisites')
const { pause, sidebarChunksLoaded } = await import('./until')
await sidebarChunksLoaded()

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

const settle = async () => {
  flush()
  for (let tick = 0; tick < 20; tick += 1) await pause(5)
}

test('Git installed from Settings lets New session start without a restart', async () => {
  let git: 'missing' | 'ready' = 'missing'
  const operations: string[] = []
  const execute = async (command: DevCommand): Promise<DevReply> => {
    operations.push(command.operation)
    const values: Partial<Record<string, unknown>> = {
      'dev.prerequisites.status': {
        host: { platform: 'linux', arch: 'x64' },
        observedAt: '2026-12-25T00:00:00.000Z',
        prerequisites: [
          {
            id: 'git',
            state: git,
            minimumVersion: '2.38.0',
            install: { available: true },
            job: { state: 'idle' },
            deferred: false,
          },
        ],
        modes: [],
      },
      'dev.worktree.list': {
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
      },
      'dev.worktree.create': { worktree: { id: 'wt-new' } },
      'dev.session.create': { id: 'ses-new', generation: 1 },
    }
    return {
      schemaVersion: 1,
      operation: command.operation,
      requestId: '',
      ok: true,
      value: values[command.operation] ?? { items: [] },
    } as DevReply
  }
  const container = document.createElement('div')
  document.body.append(container)
  const pendingStarts = createRoot(() => createDevPendingStarts())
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
        onSelectSession={() => undefined}
        onBindingsChanged={() => Promise.resolve()}
        announce={() => undefined}
      />
    ),
    container
  )
  const start = async () => {
    document.querySelector<HTMLElement>('[aria-label="New session in App"]')!.click()
    await settle()
  }
  await settle()
  await start()
  expect(pendingStarts.failures().get(PROJECT)).toContain('Needs Git')
  expect(operations).not.toContain('dev.session.create')

  // Another computer's report says nothing about this one.
  const read = (runtimeNodeId: string) =>
    runtimePrerequisitePort({ execute, scope: () => ({ ...SCOPE, runtimeNodeId }) }).status()
  git = 'ready'
  await read('00000000-0000-4000-8000-00000000000f')
  await settle()
  await start()
  expect(operations).not.toContain('dev.session.create')

  // Settings reads this computer after the install.
  await read(SCOPE.runtimeNodeId)
  await settle()
  await start()
  expect(operations).toContain('dev.session.create')
  dispose()
})
