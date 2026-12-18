// The Compare dialog (adea#402) on a device run: the table stayed on its skeleton until Refresh
// (Solid 2 refused the first read's signal write in the component's owned scope), a finished
// candidate read "Waiting for input", a new untracked file counted as no change, a chosen model
// read "Harness default", and Clean up archived the session but left its worktree behind.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DevCommand, HarnessRun } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ComparisonDialog } = await import('../src/chat/comparison-dialog')
const { createSessionLineageStore } = await import('../src/chat/model/session-lineage')

afterAll(() => GlobalRegistrator.unregister())

const scope = { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' }

const conversation = (id: string, archived = false) => ({
  runtimeSessionId: id,
  scope,
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-src',
  title: 'Source',
  status: 'ready',
  archived,
  projection: 'structured',
  generation: archived ? 2 : 1,
  version: 1,
  draft: '',
  draftBlocks: [],
  events: [],
  retention: { maxEvents: 1000, complete: true },
})

const flush = async (times = 10) => {
  for (let index = 0; index < times; index += 1)
    await new Promise((resolve) => setTimeout(resolve, 0))
}

function setup() {
  const storage = new Map<string, string>()
  const journal = createSessionLineageStore({
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => void storage.set(key, value),
  })
  journal.putComparison({
    id: 'cmp',
    scope,
    projectId: 'project-a',
    repoId: 'repo-a',
    sourceSessionId: 'session-src',
    title: 'Write answer.txt',
    briefChars: 16,
    baseSha: 'feedface0123456789',
    candidates: [
      {
        index: 0,
        agent: {
          installationId: 'claude-1',
          harness: 'Claude Code',
          modelId: 'haiku',
          modelName: 'Haiku',
        },
        state: 'launched',
        worktreeId: 'wt-0',
        branchName: 'adea/compare-cmp-1',
        runtimeSessionId: 'session-0',
      },
      {
        index: 1,
        agent: { installationId: 'pi-1', harness: 'Pi' },
        state: 'launched',
        worktreeId: 'wt-1',
        branchName: 'adea/compare-cmp-2',
        runtimeSessionId: 'session-1',
      },
    ],
    createdAt: '2026-12-18T10:00:00Z',
    updatedAt: '2026-12-18T10:00:00Z',
  })
  const commands: DevCommand[] = []
  const worktrees = new Set(['wt-0', 'wt-1'])
  const archived = new Set<string>()
  const runtime = {
    execute: async (command: DevCommand) => {
      commands.push(command)
      switch (command.operation) {
        case 'dev.worktree.diffSummary':
          return {
            ok: true,
            value: (command.body.worktreeIds as string[])
              .filter((id) => worktrees.has(id))
              .map((worktreeId) => ({ worktreeId, added: 0, removed: 0, filesChanged: 0 })),
          }
        case 'dev.worktree.list':
          return {
            ok: true,
            value: {
              items: [...worktrees].map((id) => ({ id, generation: 1, projectId: 'project-a' })),
            },
          }
        case 'dev.git.status':
          return {
            ok: true,
            value: {
              worktreeId: command.body.worktreeId,
              headSha: 'h',
              indexSha: 'i',
              observedAt: 'now',
              entries:
                command.body.worktreeId === 'wt-0'
                  ? [
                      {
                        path: { relativePath: 'answer.txt' },
                        staged: ' ',
                        unstaged: ' ',
                        untracked: true,
                      },
                    ]
                  : [],
            },
          }
        case 'dev.session.history':
          return { ok: true, value: undefined }
        case 'dev.session.list':
          return {
            ok: true,
            value: {
              items: [...archived].map((id) => ({ id, generation: 2, worktreeId: 'wt-0' })),
            },
          }
        case 'dev.session.delete':
          archived.delete(command.body.runtimeSessionId as string)
          worktrees.delete('wt-0')
          return { ok: true, value: {} }
        default:
          throw new Error(`unexpected ${command.operation}`)
      }
    },
  }
  const run = (id: string, state: HarnessRun['state'], modelId?: string) =>
    ({
      id: `run-${id}`,
      scope,
      runtimeSessionId: id,
      installationId: 'x',
      agentProfile: { id: 'profile-1', version: 1 },
      state,
      generation: 1,
      startedAt: '2026-12-18T10:00:00Z',
      version: 1,
      ...(modelId ? { modelId } : {}),
    }) as HarnessRun
  const model = {
    create: async () => conversation('new'),
    runs: async (id: string) => [
      run(id, 'awaiting_input', id === 'session-1' ? 'pi-model' : undefined),
    ],
    cancel: async () => conversation('x'),
    attach: async (id: string) => conversation(id, archived.has(id)),
    archive: async (id: string) => {
      archived.add(id)
      return conversation(id, true)
    },
  }
  return { journal, runtime, model, commands, worktrees }
}

const button = (label: string) =>
  [...document.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === label
  ) as HTMLButtonElement | undefined

test('a comparison draws its table at once, with finished status, the chosen model and untracked files', async () => {
  const { journal, runtime, model } = setup()
  const rejections: unknown[] = []
  const onRejection = (reason: unknown) => rejections.push(reason)
  process.on('unhandledRejection', onRejection)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ComparisonDialog
        conversation={conversation('session-src') as never}
        initialBrief=""
        model={model as never}
        runtime={runtime as never}
        choices={async () => ({ agentProfile: { id: 'profile-1', version: 1 }, harnesses: [] })}
        journal={journal}
        onOpen={() => {}}
        onClose={() => {}}
      />
    ),
    host
  )
  try {
    await flush()
    button('Open')!.click()
    await flush(20)
    const table = document.querySelector('[data-comparison-table]')
    expect(table).not.toBeNull()
    expect(rejections).toEqual([])
    const first = document.querySelector('[data-comparison-row="0"]')!.textContent!
    expect(first).toContain('Haiku')
    expect(first).not.toContain('Harness default')
    expect(first).toContain('Finished')
    expect(first).not.toContain('Waiting for input')
    expect(first).toContain('1 file · +0 −0 (1 untracked)')
    // A model the run reports stands in when none was chosen.
    expect(document.querySelector('[data-comparison-row="1"]')!.textContent).toContain('pi-model')
  } finally {
    process.off('unhandledRejection', onRejection)
    dispose()
    host.remove()
  }
})

test('Clean up lists the uncommitted files first, then removes the session and its worktree', async () => {
  const { journal, runtime, model, commands, worktrees } = setup()
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ComparisonDialog
        conversation={conversation('session-src') as never}
        initialBrief=""
        model={model as never}
        runtime={runtime as never}
        choices={async () => ({ agentProfile: { id: 'profile-1', version: 1 }, harnesses: [] })}
        journal={journal}
        onOpen={() => {}}
        onClose={() => {}}
      />
    ),
    host
  )
  try {
    await flush()
    button('Open')!.click()
    await flush(20)
    document.querySelector<HTMLButtonElement>('[data-comparison-cleanup="0"]')!.click()
    await flush()
    const preview = document.querySelector('[data-comparison-cleanup-preview]')!
    expect(preview.querySelector('[data-comparison-cleanup-changes]')?.textContent).toContain(
      'answer.txt'
    )
    expect(preview.textContent).toContain('adea/compare-cmp-1 stays')
    const confirm = document.querySelector<HTMLButtonElement>('[data-comparison-cleanup-confirm]')!
    expect(confirm.disabled).toBe(true)
    ;(
      document
        .querySelector('[data-comparison-discard]')!
        .querySelector('input[type=checkbox]') as HTMLInputElement
    ).click()
    await flush()
    confirm.click()
    await flush(30)
    const operations = commands.map((command) => command.operation)
    // Its changes were read while the worktree was there, before anything was removed.
    const read = operations.lastIndexOf('dev.git.status', operations.indexOf('dev.session.delete'))
    expect(read).toBeGreaterThan(-1)
    expect(operations).toContain('dev.session.delete')
    expect(worktrees.has('wt-0')).toBe(false)
    expect(journal.comparison('cmp')!.candidates[0]!.cleanedAt).toBeDefined()
    const row = document.querySelector('[data-comparison-row="0"]')!.textContent!
    expect(row).toContain('Cleaned up')
    expect(document.body.textContent).not.toContain('Its changes could not be read')
    expect(document.querySelector('[data-comparison-cleanup="0"]')).toBeNull()
  } finally {
    dispose()
    host.remove()
  }
})

const firstRow = () => document.querySelector('[data-comparison-row="0"]')?.textContent ?? ''

// Omarchy device re-run (Dec 18): the table's rows stayed at "Starting · 0s" until Refresh. While
// a candidate is still on its way the table now reads its candidates again on its own.
test('the table follows candidates on their way without Refresh', async () => {
  const { journal, runtime, model } = setup()
  let state: HarnessRun['state'] = 'starting'
  const live = {
    ...model,
    runs: async (id: string) => [
      {
        id: `run-${id}`,
        scope,
        runtimeSessionId: id,
        installationId: 'x',
        agentProfile: { id: 'profile-1', version: 1 },
        state,
        generation: 1,
        startedAt: '2026-12-18T10:00:00Z',
        version: 1,
      } as HarnessRun,
    ],
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ComparisonDialog
        conversation={conversation('session-src') as never}
        initialBrief=""
        model={live as never}
        runtime={runtime as never}
        choices={async () => ({ agentProfile: { id: 'profile-1', version: 1 }, harnesses: [] })}
        journal={journal}
        onOpen={() => {}}
        onClose={() => {}}
      />
    ),
    host
  )
  try {
    await flush()
    button('Open')!.click()
    await flush(20)
    expect(firstRow()).toContain('Starting')
    state = 'awaiting_input'
    for (let tick = 0; tick < 50 && !firstRow().includes('Finished'); tick += 1)
      await new Promise((resolve) => setTimeout(resolve, 100))
    expect(firstRow()).toContain('Finished')
  } finally {
    dispose()
    host.remove()
  }
}, 10_000)
