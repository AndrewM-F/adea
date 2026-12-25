// A git change to a worktree on screen re-reads that worktree's diff count alone (the sidebar used
// to re-read every visible worktree's count on any change).
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createRoot, flush } = await import('solid-js')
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
})

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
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
const settle = (ms: number) => pause(ms)

type Handler = (event: { worktreeId: string; generation: number; revision: number }) => void

const worktree = (id: string, branch: string) => ({
  id,
  projectId: PROJECT,
  kind: 'managed',
  repoId: 'repo-1',
  canonicalRoot: `/work/${id}`,
  branchRef: `refs/heads/${branch}`,
  generation: 1,
  version: 1,
})

function fakeRuntime() {
  const diffReads: string[][] = []
  // While `held` is a list, a diff read answers when the test calls its entry.
  const reads: { held?: (() => void)[] } = {}
  const handlers: { event: string; handler: Handler }[] = []
  const execute = (command: DevCommand): Promise<DevReply> => {
    const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
    const ok = (value: unknown) => ({ ...base, ok: true, value }) as DevReply
    if (command.operation === 'dev.worktree.list')
      return Promise.resolve(
        ok({ items: [worktree('wt-a', 'feature-a'), worktree('wt-b', 'feature-b')] })
      )
    if (command.operation === 'dev.worktree.diffSummary') {
      const ids = (command as unknown as { body: { worktreeIds: string[] } }).body.worktreeIds
      diffReads.push([...ids])
      const reply = ok(ids.map((worktreeId) => ({ worktreeId, added: 1, removed: 0 })))
      const { held } = reads
      if (held) return new Promise((resolve) => held.push(() => resolve(reply)))
      return Promise.resolve(reply)
    }
    if (command.operation === 'dev.gitbutler.status') return new Promise(() => undefined)
    return Promise.resolve(ok({ items: [] }))
  }
  const events = () => ({
    on(event: string, _scope: Scope, handler: Handler) {
      handlers.push({ event, handler })
      return () => undefined
    },
  })
  return { runtime: { execute, events }, diffReads, handlers, reads }
}

function mount(runtime: unknown) {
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
            sessions: [] as never,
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
}

describe('the sidebar diff counts on a git change', () => {
  test('a git change re-reads only the worktree it names', async () => {
    const { runtime, diffReads, handlers } = fakeRuntime()
    mount(runtime)
    flush()
    // The mount reads the whole batch; let it land before the git change is sent.
    await settle(150)
    expect(diffReads.length).toBeGreaterThan(0)
    expect(diffReads[0]!.toSorted()).toEqual(['wt-a', 'wt-b'])
    const subscribed = handlers.filter((entry) => entry.event === 'git.statusInvalidated')
    expect(subscribed.length).toBeGreaterThan(0)

    const before = diffReads.length
    for (const { handler } of subscribed)
      handler({ worktreeId: 'wt-b', generation: 1, revision: 2 })
    await settle(700)
    expect(diffReads.slice(before)).toEqual([['wt-b']])
  })

  test('a slow diff read is never joined by another, and what it missed is one more read', async () => {
    const { runtime, diffReads, handlers, reads } = fakeRuntime()
    mount(runtime)
    flush()
    await settle(150)
    const subscribed = handlers.filter((entry) => entry.event === 'git.statusInvalidated')
    reads.held = []
    const before = diffReads.length
    // A tree being written without pause, whose diff takes longer than the gap between pushes.
    for (let revision = 2; revision < 7; revision += 1) {
      for (const { handler } of subscribed) handler({ worktreeId: 'wt-b', generation: 1, revision })
      await settle(700)
    }
    expect(diffReads.length - before).toBe(1)
    reads.held[0]!()
    await settle(700)
    expect(diffReads.length - before).toBe(2)
  })
})
