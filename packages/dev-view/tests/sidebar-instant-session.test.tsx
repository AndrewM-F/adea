// Feedback (Nov 28): "When I click New session I expect it to launch a terminal session with my
// default harness. No placeholder screens or anything preloading", and "most of the times when I
// click create new session it fails". New session used to wait for a projection reload (and, with
// worktrees, a worktree list read) before it selected the session, and a reload a newer one
// superseded answered early, so the session was selected before it was listed and recovered as
// "That session link is no longer available". Now the session is shown, with what its first
// terminal needs, as soon as the runtime creates it; the reads catch up behind it.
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

function fakeRuntime(options: { worktreeRefusal?: { code: string; message: string } } = {}) {
  const operations: string[] = []
  const bodies: Record<string, unknown>[] = []
  const execute = async (command: DevCommand): Promise<DevReply> => {
    operations.push(command.operation)
    bodies.push({ operation: command.operation, body: command.body })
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
          ],
        })
      case 'dev.worktree.create':
        if (options.worktreeRefusal)
          return {
            ...base,
            ok: false,
            error: { ...options.worktreeRefusal, retryable: false },
          } as DevReply
        return ok({ worktree: { id: 'wt-new' } })
      case 'dev.session.create':
        return ok({ id: 'ses-new', generation: 1 })
      case 'dev.worktree.prepare':
        return ok({ repoId: 'repo-1', scheduled: true })
      default:
        return ok({ items: [] })
    }
  }
  return { operations, bodies, runtime: { execute } }
}

describe('Dev sidebar New session', () => {
  test('the created session is shown with its worktree before the projection reload answers', async () => {
    const { operations, runtime } = fakeRuntime()
    const selections: { sessionId: string | null; session?: unknown; created?: boolean }[] = []
    // The projection reload never answers: a start that waited on it would never show anything.
    const reloads = { count: 0 }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const pendingStarts = createRoot(() => createDevPendingStarts())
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
          onSelectSession={(_projectId, sessionId, options) =>
            selections.push({ sessionId, ...options })
          }
          onBindingsChanged={() => {
            reloads.count += 1
            return new Promise<void>(() => undefined)
          }}
          announce={() => undefined}
        />
      ),
      container
    )
    for (let tick = 0; tick < 10; tick += 1) await settle()
    const create = document.querySelector<HTMLElement>('[aria-label="New session in App"]')
    expect(create).not.toBeNull()
    create!.click()
    flush()
    for (let tick = 0; tick < 20; tick += 1) await settle()
    expect(operations).toContain('dev.session.create')
    const created = selections.find((selection) => selection.sessionId === 'ses-new')
    expect(created).toMatchObject({ created: true, session: { generation: 1, repoId: 'repo-1' } })
    expect(pendingStarts.starting().has(PROJECT)).toBe(false)
    dispose()
  })

  test('opening a project that has sessions asks the runtime to prepare a worktree once', async () => {
    const { operations, bodies, runtime } = fakeRuntime()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const pendingStarts = createRoot(() => createDevPendingStarts())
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
                  title: 'One',
                  worktreeId: 'wt-main',
                  state: 'active',
                  generation: 1,
                },
              ],
            },
          ]}
          bindingsLoaded
          host={{
            activeWorkspaceId: SCOPE.workspaceId,
            projects: [{ id: PROJECT, name: 'App', sortOrder: 0 }],
          }}
          selectedProjectId=""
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
    for (let tick = 0; tick < 10; tick += 1) await settle()
    expect(operations).not.toContain('dev.worktree.prepare')
    const row = document.querySelector<HTMLElement>(`[data-project-id="${PROJECT}"]`)
    expect(row).not.toBeNull()
    row!.click()
    flush()
    for (let tick = 0; tick < 10; tick += 1) await settle()
    row!.click()
    flush()
    for (let tick = 0; tick < 10; tick += 1) await settle()
    const asks = bodies.filter((entry) => entry.operation === 'dev.worktree.prepare')
    expect(asks).toEqual([{ operation: 'dev.worktree.prepare', body: { repoId: 'repo-1' } }])
    expect(operations).not.toContain('dev.worktree.create')
    dispose()
  })

  // adea#336 (windows11): git was not found, the worktree create failed, and the session quietly
  // started in the project's checkout as Local though Worktree was the machine default.
  for (const refusal of [
    { code: 'invalid_state', message: 'Executable not found in $PATH: "git"' },
    { code: 'unauthorized_root', message: 'repository path is not covered by the authorized root' },
    { code: 'not_git_repo', message: 'not a git repository' },
  ])
    test(`a failed Worktree start (${refusal.code}) never falls back to Local and says why`, async () => {
      const { operations, runtime } = fakeRuntime({ worktreeRefusal: refusal })
      const selections: (string | null)[] = []
      const container = document.createElement('div')
      document.body.appendChild(container)
      const pendingStarts = createRoot(() => createDevPendingStarts())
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
            onSelectSession={(_projectId, sessionId) => selections.push(sessionId)}
            onBindingsChanged={() => Promise.resolve()}
            announce={() => undefined}
          />
        ),
        container
      )
      for (let tick = 0; tick < 10; tick += 1) await settle()
      document.querySelector<HTMLElement>('[aria-label="New session in App"]')!.click()
      flush()
      for (let tick = 0; tick < 20; tick += 1) await settle()
      expect(operations).toContain('dev.worktree.create')
      expect(operations).not.toContain('dev.session.create')
      expect(selections.filter((id) => id !== null && id !== '')).toEqual([])
      expect(pendingStarts.starting().has(PROJECT)).toBe(false)
      const reason = pendingStarts.failures().get(PROJECT)
      expect(reason).toStartWith('A session could not start in App:')
      if (refusal.code === 'invalid_state') expect(reason).toContain(refusal.message)
      dispose()
    })

  // A folder that was no Git repository when it was added: New session said "main checkout is not
  // listed by the runtime yet. Try again in a moment", for good, also after `git init`.
  for (const { mode, becomesGit, insideGitRoot } of [
    { mode: 'worktree', becomesGit: false },
    { mode: 'worktree', becomesGit: false, insideGitRoot: '/work/mono' },
    { mode: 'worktree', becomesGit: true },
    { mode: 'local', becomesGit: false },
    { mode: 'local', becomesGit: false, insideGitRoot: '/work/mono' },
    { mode: 'local', becomesGit: true },
  ] as readonly { mode: 'worktree' | 'local'; becomesGit: boolean; insideGitRoot?: string }[])
    test(`New session (${mode}) in a plain folder ${becomesGit ? 'works once it is a Git repository' : insideGitRoot ? 'inside a Git repository names that repository' : 'says it is not a Git repository'}`, async () => {
      const operations: string[] = []
      let created = 0
      let git = false
      const repo = () => ({
        id: 'repo-1',
        kind: git ? 'git' : 'folder',
        lifecycle: 'ready',
        projectIds: [PROJECT],
        version: 1,
      })
      const execute = async (command: DevCommand): Promise<DevReply> => {
        operations.push(command.operation)
        const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
        const ok = (value: unknown) => ({ ...base, ok: true, value }) as DevReply
        switch (command.operation) {
          case 'dev.worktree.list':
            return ok({
              items: git
                ? [
                    {
                      id: 'wt-main',
                      projectId: PROJECT,
                      kind: 'primary',
                      repoId: 'repo-1',
                      generation: 1,
                      version: 1,
                    },
                  ]
                : [],
            })
          case 'dev.repo.list':
            return ok({ items: [repo()] })
          case 'dev.repo.inspect':
            git = becomesGit
            return ok({ repo: repo(), ...(insideGitRoot ? { insideGitRoot } : {}) })
          case 'dev.worktree.create':
            created += 1
            return git
              ? ok({ worktree: { id: 'wt-new' } })
              : ({
                  ...base,
                  ok: false,
                  error: {
                    code: 'invalid_state',
                    message: 'folder repositories do not create git worktrees',
                    retryable: false,
                  },
                } as DevReply)
          case 'dev.session.create':
            return ok({ id: 'ses-new', generation: 1 })
          default:
            return ok({ items: [] })
        }
      }
      const container = document.createElement('div')
      document.body.appendChild(container)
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
                executionMode: mode,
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
      for (let tick = 0; tick < 10; tick += 1) await settle()
      document.querySelector<HTMLElement>('[aria-label="New session in App"]')!.click()
      flush()
      for (let tick = 0; tick < 20; tick += 1) await pause(100)
      if (!becomesGit && !insideGitRoot) {
        ;[...document.querySelectorAll<HTMLElement>('[role="alertdialog"] button')]
          .find((button) => button.textContent?.trim() === 'Cancel')!
          .click()
        flush()
        await pause(100)
      }
      expect(created).toBe(mode === 'local' ? 0 : becomesGit ? 2 : 1)
      expect(operations.includes('dev.session.create')).toBe(becomesGit)
      expect(pendingStarts.failures().get(PROJECT)).toBe(
        becomesGit
          ? undefined
          : insideGitRoot
            ? 'App is a folder inside the Git repository /work/mono. Add that folder as a project to start sessions.'
            : 'App is not a Git repository, so no session can start in it.'
      )
      dispose()
    })
})

describe('Dev sidebar Add project', () => {
  // Adding a folder that already is a project jumped to the first project in the list and said
  // "That project link is no longer available" beside the real reason.
  test('a refused add gives back the session that was on show', async () => {
    const { runtime } = fakeRuntime()
    const execute = async (command: DevCommand): Promise<DevReply> =>
      command.operation === 'dev.project.authorizeRoot'
        ? ({
            schemaVersion: 1,
            operation: command.operation,
            requestId: '',
            ok: false,
            error: { code: 'not_found', message: 'gone', retryable: false },
          } as DevReply)
        : await runtime.execute(command)
    const [selected, setSelected] = createSignal({ projectId: PROJECT, sessionId: 'ses-1' })
    const seen: string[] = []
    const container = document.createElement('div')
    document.body.appendChild(container)
    const pendingStarts = createRoot(() => createDevPendingStarts())
    const dispose = render(
      () => (
        <DevWorkspaceSidebar
          runtime={{ execute } as never}
          scope={SCOPE}
          bindings={[]}
          bindingsLoaded
          host={{
            activeWorkspaceId: SCOPE.workspaceId,
            projects: [{ id: PROJECT, name: 'App', sortOrder: 0 }],
          }}
          selectedProjectId={selected().projectId}
          selectedSessionId={selected().sessionId}
          compactOpen={false}
          onOpenChange={() => undefined}
          wideViewportAtLoad
          pickFolder={async () => '/code/site'}
          pendingStarts={pendingStarts}
          onSelectSession={(projectId, sessionId) => {
            seen.push(projectId)
            setSelected({ projectId, sessionId: sessionId ?? '' })
          }}
          onBindingsChanged={() => Promise.resolve()}
          announce={() => undefined}
        />
      ),
      container
    )
    for (let tick = 0; tick < 10; tick += 1) await settle()
    document.querySelector<HTMLElement>('[aria-label="Add project"]')!.click()
    for (let tick = 0; tick < 10; tick += 1) await settle()
    const open = [...document.querySelectorAll('button')].find((button) =>
      /Open in Finder|Open folder…/.test(button.textContent ?? '')
    )!
    open.click()
    for (let tick = 0; tick < 20; tick += 1) await settle()
    // The new project was on show at once, then the refusal gave the old session back.
    expect(seen).toHaveLength(2)
    expect(seen[0]).not.toBe(PROJECT)
    expect(selected()).toEqual({ projectId: PROJECT, sessionId: 'ses-1' })
    expect(pendingStarts.projects()).toEqual([])
    dispose()
  })
})
