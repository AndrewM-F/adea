// The Compare dialog (adea#402) on a device run: the table stayed on its skeleton until Refresh
// (Solid 2 refused the first read's signal write in the component's owned scope), a finished
// candidate read "Waiting for input", a new untracked file counted as no change, a chosen model
// read "Harness default", and Clean up archived the session but left its worktree behind.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DevCommand, HarnessRun } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ComparisonDialog } = await import('../src/chat/comparison-dialog')
const { createSessionLineageStore } = await import('../src/chat/model/session-lineage')
const { pause } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
  // A dialog is drawn outside its test's own host.
  document.body.innerHTML = ''
})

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
  for (let index = 0; index < times; index += 1) await pause(0)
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
    expect(document.querySelector('[data-comparison-row="1"]')!.textContent).toContain('Pi Model')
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
    const stop = host.ownerDocument.querySelector<HTMLElement>('[data-comparison-stop="0"]')!
    stop.focus()
    // Longer than the time between two reads: the button under the finger stays.
    for (let tick = 0; tick < 40; tick += 1) await pause(100)
    expect(stop.isConnected).toBe(true)
    expect(document.activeElement === stop).toBe(true)
    state = 'awaiting_input'
    for (let tick = 0; tick < 50 && !firstRow().includes('Finished'); tick += 1) await pause(100)
    expect(firstRow()).toContain('Finished')
    // Also for someone who cannot see the row change.
    expect(
      document.querySelector('[data-comparison-view] > [role="status"]')?.textContent
    ).toContain('Candidate 1, Claude Code: Finished')
  } finally {
    dispose()
    host.remove()
  }
}, 10_000)

// Omarchy device re-run (Dec 18, main at 7757fe9c): Candidate 1's picker showed "Haiku", and the
// candidate's Claude started with no --model and its row read "Harness default". The dialog is
// driven as a person drives it: the themed list opens on mousedown and a row is clicked.
/** Pi (no model to pick) and Claude Code (two). */
const compareChoices = async () => ({
  agentProfile: { id: 'profile-1', version: 1 },
  harnesses: [
    { installationId: 'pi-1', family: 'pi', name: 'Pi', acp: false, models: [] },
    {
      installationId: 'claude-1',
      family: 'claude-code',
      name: 'Claude Code',
      acp: true,
      models: [
        { id: 'sonnet', displayName: 'Sonnet' },
        { id: 'haiku', displayName: 'Haiku' },
      ],
    },
  ],
})

function newComparison() {
  const storage = new Map<string, string>()
  const journal = createSessionLineageStore({
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => void storage.set(key, value),
  })
  let made = 0
  const runtime = {
    execute: async (command: DevCommand) => {
      switch (command.operation) {
        case 'dev.worktree.list':
          return {
            ok: true,
            value: { items: [{ id: 'worktree-src', generation: 1, projectId: 'project-a' }] },
          }
        case 'dev.git.status':
          return { ok: true, value: { headSha: 'feedface0123456789', entries: [] } }
        case 'dev.worktree.create':
          return { ok: true, value: { worktree: { id: `wt-new-${made++}` } } }
        default:
          return { ok: true, value: {} }
      }
    },
  }
  const created: Array<Record<string, unknown>> = []
  const model = {
    create: async (input: Record<string, unknown>) => {
      created.push(input)
      return conversation(`candidate-${created.length}`)
    },
    runs: async () => [],
    cancel: async () => conversation('x'),
    attach: async (id: string) => conversation(id),
    archive: async (id: string) => conversation(id, true),
  }
  document.body.innerHTML = ''
  const root = document.createElement('div')
  document.body.append(root)
  render(
    () => (
      <ComparisonDialog
        conversation={conversation('session-src') as never}
        initialBrief="Write answer.txt"
        model={model as never}
        runtime={runtime as never}
        choices={compareChoices}
        journal={journal}
        onOpen={() => {}}
        onClose={() => {}}
      />
    ),
    root
  )
  return { created }
}

const picker = (label: string) =>
  document.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement

/** Opens the select's themed list and clicks the row for `value`, as a person does. */
async function pick(select: HTMLSelectElement, value: string) {
  // happy-dom leaves `size` unset; a browser's single-line select has 0.
  Object.defineProperty(select, 'size', { value: 0, configurable: true })
  select.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
  await flush()
  const row = document.querySelector<HTMLElement>(
    `[data-slot="native-select-item"][data-value="${value}"]`
  )
  if (!row) throw new Error(`no ${value} row`)
  row.click()
  await flush()
}

test('a model picked from the list reaches the candidate’s launch', async () => {
  const { created } = newComparison()
  await flush()
  await pick(picker('Candidate 1 agent'), 'claude-1')
  await pick(picker('Candidate 1 model'), 'haiku')
  expect(picker('Candidate 1 model').value).toBe('haiku')
  ;(document.querySelector('[data-comparison-launch]') as HTMLButtonElement).click()
  await flush(40)
  expect(created).toHaveLength(2)
  expect(created[0]).toMatchObject({
    harnessInstallationId: 'claude-1',
    modelId: 'haiku',
    attachTerminal: false,
  })
  expect(created[0]).not.toHaveProperty('harnessDefaultModel')
  expect(created[1]).toMatchObject({ harnessInstallationId: 'claude-1', harnessDefaultModel: true })
})

test('a picker that shows a model its row never took starts that model', async () => {
  const { created } = newComparison()
  await flush()
  // Pi, then Claude Code. Candidate 2's picker shows Haiku, but no change event reached its row.
  picker('Candidate 2 model').value = 'haiku'
  ;(document.querySelector('[data-comparison-launch]') as HTMLButtonElement).click()
  await flush(40)
  expect(created).toHaveLength(2)
  expect(created[0]).toMatchObject({ harnessInstallationId: 'pi-1', harnessDefaultModel: true })
  expect(created[1]).toMatchObject({ harnessInstallationId: 'claude-1', modelId: 'haiku' })
})

const stopButton = () => document.querySelector<HTMLButtonElement>('[data-comparison-stop="0"]')

test('the table read again keeps the focus, and Stop hands it to its candidate', async () => {
  const { journal, runtime, model } = setup()
  let state: HarnessRun['state'] = 'running'
  let reads = 0
  const running = {
    ...model,
    runs: async (id: string) => {
      reads += 1
      const [run] = await model.runs(id)
      return [{ ...run!, state }]
    },
    cancel: async () => {
      state = 'cancelled'
      return conversation('session-0')
    },
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ComparisonDialog
        conversation={conversation('session-src') as never}
        initialBrief=""
        model={running as never}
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
    const pressed = stopButton()!
    pressed.focus()
    const before = reads
    // The table reads a working candidate again every three seconds.
    await pause(3_000)
    await flush(20)
    expect(reads).toBeGreaterThan(before)
    expect(document.activeElement === pressed).toBe(true)

    pressed.click()
    await flush(20)
    expect(stopButton()).toBeNull()
    expect(document.activeElement?.closest('[data-comparison-row="0"]')).not.toBeNull()
  } finally {
    dispose()
    host.remove()
  }
})
