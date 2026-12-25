// A repository whose `.worktreeinclude` lists secret-like files: New worktree asks which to copy,
// with none ticked, and sends only the ticked ones. Closing the question makes nothing.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, GitButlerState, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createRoot, flush } = await import('solid-js')
const { DevWorkspaceSidebar } = await import('../src/sidebar/dev-workspace-sidebar')
const { createDevPendingStarts } = await import('../src/sidebar/pending-starts')
const { setDevSessionLayout } = await import('../src/layout/session-layout')
const { forgetGitButlerStates, rememberGitButlerState } =
  await import('../src/gitbutler/worktree-mode')
const { promisesSettled, sidebarChunksLoaded, until } = await import('./until')
await sidebarChunksLoaded()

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

let dispose: (() => void) | undefined
let creates: Record<string, unknown>[] = []
let announced: string[] = []

beforeEach(() => {
  localStorage.clear()
  forgetGitButlerStates()
  creates = []
  announced = []
  setDevSessionLayout('vertical')
  rememberGitButlerState(SCOPE, STATE)
  renderSidebar()
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(() => GlobalRegistrator.unregister())

const execute = async (command: DevCommand): Promise<DevReply> => {
  const base = { schemaVersion: 1 as const, operation: command.operation, requestId: '' }
  const ok = (value: unknown) => ({ ...base, ok: true, value }) as DevReply
  if (command.operation === 'dev.gitbutler.status') return ok(STATE)
  if (command.operation === 'dev.worktree.list')
    return ok({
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
  if (command.operation === 'dev.worktree.create') {
    const body = command.body as Record<string, unknown>
    creates.push(body)
    const approvals = body.includeApprovals as string[] | undefined
    if (!approvals)
      return {
        ...base,
        ok: false,
        error: {
          code: 'invalid_state',
          retryable: false,
          message: 'refused',
          remediation: {
            action: 'choose_secret_files',
            parameters: { '0': '.env.production', '1': 'certs/dev.key' },
          },
        },
      } as DevReply
    return ok({
      worktree: {},
      secretFilesLeftOut: ['.env.production', 'certs/dev.key'].filter(
        (path) => !approvals.includes(path)
      ),
    })
  }
  return ok({ items: [] })
}

function renderSidebar() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const pendingStarts = createRoot(() => createDevPendingStarts())
  dispose = render(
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
        announce={(text) => announced.push(text)}
      />
    ),
    container
  )
  flush()
}

const question = () => document.querySelector('[data-slot="dev-secret-files"]')
const boxes = () => [...question()!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
const button = (label: string) =>
  [...question()!.closest('[role="dialog"]')!.querySelectorAll('button')].find(
    (entry) => entry.textContent?.trim() === label
  )!

async function askForWorktree() {
  await until(
    () => document.querySelector('[data-slot="dev-new-worktree-row"]') !== null,
    'the New worktree row'
  )
  await promisesSettled()
  const row = document.querySelector<HTMLElement>('[data-slot="dev-new-worktree-row"]')!
  ;(row.matches('button') ? row : row.querySelector<HTMLElement>('button')!).click()
  await until(
    () => document.querySelector('[data-slot="dev-new-worktree"]') !== null,
    'the New worktree popover'
  )
  document
    .querySelector('[data-slot="dev-new-worktree"]')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await until(() => question() !== null, 'the question about secret files')
}

test('asks with nothing ticked, and copies only what the person ticks', async () => {
  await askForWorktree()
  expect(question()!.textContent).toContain('.env.production')
  expect(question()!.textContent).toContain('certs/dev.key')
  expect(boxes().map((box) => box.checked)).toEqual([false, false])
  expect(creates).toHaveLength(1)
  expect(creates[0]).not.toHaveProperty('includeApprovals')

  boxes()[1]!.click()
  flush()
  button('Create worktree').click()
  await until(() => creates.length === 2, 'the second create')
  expect(creates[1]).toEqual({ ...creates[0], includeApprovals: ['certs/dev.key'] })
  await until(
    () => announced.includes('Not copied into the worktree: .env.production.'),
    'the left out note'
  )
})

test('closing the question makes no worktree', async () => {
  await askForWorktree()
  button('Cancel').click()
  await until(() => announced.includes('No worktree was created.'), 'the cancelled note')
  expect(question()).toBeNull()
  expect(creates).toHaveLength(1)
})
