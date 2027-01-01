// Correctness, operation bounds and cache semantics for the remote task store, projection and
// selection hot paths. Unchanged polls must reuse rows, changed inputs must invalidate exactly the
// affected rows, waiting notes must match the shared task-waiting rules, and scans stay bounded.
import { describe, expect, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'
import type { TaskFollowUp, TaskSummary } from '@adea-ai/types'
import { taskOverviewItem, type TaskOverviewItem } from '@adea-ai/workspace-ui/task-overview-model'
import { taskWaitingNotes } from '@adea-ai/workspace-ui/task-waiting'

import { RemoteSignedOutError } from '../src/lib/remote-machines'
import { summarizeTaskItems } from '../src/lib/remote-task-summary'
import {
  createRemoteTaskActions,
  createRemoteTasksReader,
  inRemoteTaskScope,
  remoteTaskContext,
} from '../src/lib/remote-tasks'

const ISO = '2030-01-01T00:00:00.000Z'
const NOW = Date.parse(ISO)
const FUTURE = new Date(NOW + 3_600_000).toISOString()
const refusal = (status: number) => new ApiClientError('refused', status)

const task = (workspaceId: string, id: string, extra: Partial<TaskSummary> = {}): TaskSummary =>
  ({
    artifactRefs: [],
    conversation: { channelId: `chn-${workspaceId}-${id}` },
    createdAt: ISO,
    creator: { kind: 'user', userId: 'user-1' },
    dependencyIds: [],
    id,
    kind: 'chore',
    lifecycleState: 'in_progress',
    objective: `Objective ${workspaceId}-${id}`,
    priority: 'normal',
    title: `Task ${workspaceId}-${id}`,
    updatedAt: ISO,
    version: 1,
    workspaceId,
    ...extra,
  }) as TaskSummary

const followUp = (id = 'follow-1'): TaskFollowUp => ({
  id,
  title: 'Check the deploy',
  dueAt: FUTURE,
  state: 'scheduled',
  author: 'agent',
  createdAt: ISO,
})

type WorkspaceState = {
  id: string
  name?: string
  tasks: TaskSummary[]
  fail?: unknown
  clone?: boolean
  tasksReadOnly?: boolean
  deletionPending?: boolean
  isPersonal?: boolean
  canDelete?: boolean
}

function account(states: WorkspaceState[], options: { clone?: boolean } = {}) {
  const calls = { listTasks: 0, directory: 0 }
  const client = {
    listWorkspaces: async () =>
      states.map((workspace) => ({
        id: workspace.id,
        name: workspace.name ?? workspace.id.toUpperCase(),
        deletionPending: workspace.deletionPending ?? false,
        ...(workspace.isPersonal === undefined ? {} : { isPersonal: workspace.isPersonal }),
        ...(workspace.canDelete === undefined ? {} : { canDelete: workspace.canDelete }),
        ...(workspace.tasksReadOnly === undefined
          ? {}
          : { tasksReadOnly: workspace.tasksReadOnly }),
      })),
    listTasks: async (id: string) => {
      calls.listTasks += 1
      const workspace = states.find((entry) => entry.id === id)
      if (!workspace) throw new Error('Unknown workspace')
      if (workspace.fail) throw workspace.fail
      return (workspace.clone ?? options.clone) ? structuredClone(workspace.tasks) : workspace.tasks
    },
    listAgents: async (id: string) => {
      calls.directory += 1
      return [{ id: `octy-${id}`, name: 'Octy', isWorkspaceLead: true }]
    },
    listProjects: async (id: string) => {
      calls.directory += 1
      return [{ id: `proj-${id}`, name: `Project ${id}` }]
    },
    getAwaitingLeadTurns: async () => ({ leadTurns: [] }),
    getActiveLeadTurns: async () => ({ leadTurns: [] }),
    getChannelLeadTurns: async () => ({ leadTurns: [{ state: 'completed' }] }),
  }
  return { states, calls, client: () => client as never }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const nested of Object.values(value)) deepFreeze(nested)
    Object.freeze(value)
  }
  return value
}

async function withoutJsonStringify(run: () => Promise<unknown>) {
  const original = JSON.stringify
  let calls = 0
  ;(JSON as { stringify: typeof JSON.stringify }).stringify = (...args: unknown[]) => {
    calls += 1
    return original(...(args as [unknown, unknown?]))
  }
  try {
    return await run().catch((error: unknown) => error)
  } finally {
    ;(JSON as { stringify: typeof JSON.stringify }).stringify = original
    expect(calls).toBe(0)
  }
}

describe('unchanged and changed refreshes', () => {
  test('an unchanged poll reuses every row, the item list and the workspace list', async () => {
    const states: WorkspaceState[] = [
      {
        id: 'a',
        tasks: [
          task('a', 'running'),
          task('a', 'review', { lifecycleState: 'in_review' }),
          task('a', 'waiting', {
            lifecycleState: 'in_review',
            followUps: [followUp()],
          }),
          task('a', 'queued', { lifecycleState: 'queued', dependencyIds: ['a-done'] }),
          task('a', 'done', { lifecycleState: 'completed' }),
          task('a', 'archived', { lifecycleState: 'archived' }),
          task('a', 'a-done', { lifecycleState: 'completed' }),
        ],
      },
      {
        id: 'b',
        tasks: [
          task('b', 'job', {
            lifecycleState: 'in_progress',
            job: {
              intentId: 'intent-1',
              delegationId: 'dlg_00000000-0000-4000-8000-000000000001',
              role: 'builder',
              state: 'running',
            },
          }),
          task('b', 'done', { lifecycleState: 'cancelled' }),
        ],
      },
    ]
    const { client, calls } = account(states, { clone: true })
    const reader = createRemoteTasksReader(client, () => NOW)
    const first = await reader()
    expect(first.items.map(({ id }) => id)).toEqual([
      'running',
      'review',
      'waiting',
      'queued',
      'done',
      'a-done',
      'job',
      'done',
    ])
    const reads = calls.listTasks
    const second = await reader()
    expect(second.items).toBe(first.items)
    expect(second.workspaces).toBe(first.workspaces)
    for (let index = 0; index < first.items.length; index += 1)
      expect(second.items[index]).toBe(first.items[index])
    expect(calls.listTasks).toBe(reads + 2)
    expect(second.failed).toEqual([])
  })

  test('every changed task field invalidates its row and leaves other rows reused', async () => {
    const states: WorkspaceState[] = [
      {
        id: 'w',
        tasks: [task('w', 'one'), task('w', 'two', { conversation: {} })],
      },
    ]
    const { client } = account(states, { clone: true })
    const reader = createRemoteTasksReader(client, () => NOW)
    const first = await reader()
    let previousItems = first.items
    let previousItem = previousItems[0]!
    let current = task('w', 'one')

    const variants: Array<[string, (value: TaskSummary) => TaskSummary]> = [
      ['title', (value) => ({ ...value, title: 'Renamed task' })],
      ['objective', (value) => ({ ...value, objective: 'Another objective' })],
      ['version', (value) => ({ ...value, version: value.version + 1 })],
      ['updatedAt', (value) => ({ ...value, updatedAt: FUTURE })],
      ['priority', (value) => ({ ...value, priority: 'urgent' })],
      ['projectId', (value) => ({ ...value, projectId: 'project-2' })],
      ['conversation', (value) => ({ ...value, conversation: { channelId: 'chn-moved' } })],
      ['dependencyIds', (value) => ({ ...value, dependencyIds: ['task-two'] })],
      ['artifactRefs', (value) => ({ ...value, artifactRefs: ['artifact-1'] })],
      ['readOnly', (value) => ({ ...value, readOnly: true })],
      ['agentId', (value) => ({ ...value, agentId: 'agent-2' })],
      ['lifecycleState', (value) => ({ ...value, lifecycleState: 'in_review' })],
      [
        'followUps',
        (value) => ({ ...value, lifecycleState: 'in_review', followUps: [followUp()] }),
      ],
      [
        'job',
        (value) => ({
          ...value,
          job: {
            intentId: 'intent-2',
            delegationId: 'dlg_00000000-0000-4000-8000-000000000002',
            role: 'reviewer',
            state: 'awaiting_input',
          },
        }),
      ],
    ]

    for (const [field, change] of variants) {
      current = change(current)
      states[0]!.tasks = [current, states[0]!.tasks[1]!]
      const next = await reader()
      const item = next.items[0]!
      expect(item).not.toBe(previousItem)
      expect(next.items).not.toBe(previousItems)
      expect(item.task).toEqual(current)
      expect(next.items[1]).toBe(previousItems[1])
      const turn =
        current.job || !current.conversation.channelId ? undefined : ('completed' as const)
      const expected = taskOverviewItem(current, {
        ...(turn ? { turn } : {}),
        now: NOW,
      })
      expect(item).toEqual(expected)
      // A poll after the change reuses the newly built row.
      const settled = await reader()
      expect(settled.items).toBe(next.items)
      expect(settled.items[0]).toBe(item)
      previousItems = next.items
      previousItem = item
      if (field === 'version') expect(item.task.version).toBe(2)
    }
  })

  test('follow-up rows follow the clock while ordinary rows stay reused', async () => {
    const followTask = task('w', 'follow', {
      lifecycleState: 'in_review',
      followUps: [followUp()],
    })
    const plainTask = task('w', 'plain', { conversation: {} })
    const states: WorkspaceState[] = [{ id: 'w', tasks: [followTask, plainTask] }]
    const { client } = account(states, { clone: true })
    let now = NOW
    const reader = createRemoteTasksReader(client, () => now)

    const first = await reader()
    const plain = first.items[1]!
    expect(first.items[0]!.status).toBe('on_hold')
    expect(first.items[0]!.update).toMatch(/^Next check /)
    const sameClock = await reader()
    expect(sameClock.items).toBe(first.items)

    now = NOW + 30_000
    const ticking = await reader()
    expect(ticking.items).not.toBe(first.items)
    expect(ticking.items[0]).not.toBe(first.items[0])
    expect(ticking.items[1]).toBe(plain)

    now = NOW + 3_600_000 + 120_000
    const late = await reader()
    expect(late.items[0]!.update).toContain('late')
    expect(late.items[0]).not.toBe(ticking.items[0])
    expect(late.items[1]).toBe(plain)
  })

  test('archived, removed, reordered and added tasks keep the input order and drop stale rows', async () => {
    const states: WorkspaceState[] = [
      {
        id: 'w',
        tasks: [task('w', '1'), task('w', '2'), task('w', '3')],
      },
    ]
    const { client } = account(states, { clone: true })
    const reader = createRemoteTasksReader(client, () => NOW)
    const first = await reader()
    expect(first.items.map(({ id }) => id)).toEqual(['1', '2', '3'])

    // Archived rows are left out, and the remaining rows keep their order and identity.
    states[0]!.tasks = [task('w', '3'), task('w', '2', { lifecycleState: 'archived' })]
    const removed = await reader()
    expect(removed.items.map(({ id }) => id)).toEqual(['3'])
    expect(removed.items[0]).toBe(first.items[2])

    // Reordering fresh rows keeps the new order, without inventing extra rows.
    states[0]!.tasks = [task('w', '4'), task('w', '3')]
    const reordered = await reader()
    expect(reordered.items.map(({ id }) => id)).toEqual(['4', '3'])
    expect(reordered.items[1]).toBe(first.items[2])
    expect(reordered.items[0]!.id).toBe('4')

    states[0]!.tasks = []
    const empty = await reader()
    expect(empty.items).toEqual([])
  })

  test('the same task id in two workspaces never shares a projected row', async () => {
    const states: WorkspaceState[] = [
      { id: 'a', tasks: [task('a', 'same', { title: 'Task in A' })] },
      { id: 'b', tasks: [task('b', 'same', { title: 'Task in B' })] },
    ]
    const { client } = account(states, { clone: true })
    const reader = createRemoteTasksReader(client, () => NOW)
    const first = await reader()
    expect(first.items.map(({ title }) => title)).toEqual(['Task in A', 'Task in B'])
    expect(first.items[0]).not.toBe(first.items[1])

    states[0]!.tasks = [task('a', 'same', { title: 'Task in A v2', version: 2 })]
    const second = await reader()
    expect(second.items[0]!.title).toBe('Task in A v2')
    expect(second.items[0]).not.toBe(first.items[0])
    expect(second.items[1]).toBe(first.items[1])
    expect(second.items[1]!.title).toBe('Task in B')
  })
})

describe('waiting notes and reader fallbacks', () => {
  test('queued notes match the shared task-waiting rules for every dependency shape', async () => {
    const tasks: TaskSummary[] = [
      task('w', 'own', { lifecycleState: 'queued' }),
      task('w', 'assigned-lead', { lifecycleState: 'queued', agentId: 'octy-w' }),
      task('w', 'other-agent', { lifecycleState: 'queued', agentId: 'other' }),
      task('w', 'job', {
        lifecycleState: 'queued',
        job: {
          intentId: 'intent-job',
          delegationId: 'dlg_00000000-0000-4000-8000-000000000003',
          role: 'builder',
          state: 'requested',
        },
      }),
      task('w', 'done-dep', { lifecycleState: 'queued', dependencyIds: ['done'] }),
      task('w', 'archived-dep', { lifecycleState: 'queued', dependencyIds: ['archived'] }),
      task('w', 'cancelled-dep', { lifecycleState: 'queued', dependencyIds: ['cancelled'] }),
      task('w', 'live-dep', { lifecycleState: 'queued', dependencyIds: ['live'] }),
      task('w', 'mixed-dep', {
        lifecycleState: 'queued',
        dependencyIds: ['done', 'cancelled', 'live'],
      }),
      task('w', 'missing-dep', { lifecycleState: 'queued', dependencyIds: ['missing'] }),
      task('w', 'done', { lifecycleState: 'completed' }),
      task('w', 'archived', { lifecycleState: 'archived' }),
      task('w', 'cancelled', { lifecycleState: 'cancelled', title: 'Cancelled work' }),
      task('w', 'live', { lifecycleState: 'in_progress', title: 'Live work' }),
      task('w', 'plain', { lifecycleState: 'in_progress' }),
    ]
    const states: WorkspaceState[] = [
      { id: 'w', tasks, clone: true },
      {
        id: 'readonly',
        tasks: [task('readonly', 'queued', { lifecycleState: 'queued' })],
        clone: true,
        tasksReadOnly: true,
      },
    ]
    const { client } = account(states)
    const reader = createRemoteTasksReader(client, () => NOW)
    const first = await reader()
    const own = taskWaitingNotes(tasks, 'octy-w', 'own_computer')
    const read = taskWaitingNotes(states[1]!.tasks, 'octy-readonly', 'owner_or_admin')
    for (const item of first.items) {
      const expected = item.task.workspaceId === 'w' ? own : read
      expect(item.note).toEqual(expected.get(item.id))
    }
    expect(first.items.find(({ id }) => id === 'other-agent')!.note).toBeUndefined()
    expect(first.items.find(({ id }) => id === 'job')!.note).toBeUndefined()
    expect(first.items.find(({ id }) => id === 'cancelled-dep')!.note?.text).toBe(
      '“Cancelled work” was cancelled. Reopen it or remove the dependency.'
    )
    expect(first.items.find(({ id }) => id === 'mixed-dep')!.note?.text).toBe(
      '“Cancelled work” was cancelled. Reopen it or remove the dependency.'
    )
    expect(first.items.find(({ id }) => id === 'live-dep')!.note?.text).toBe(
      'Waiting on “Live work”.'
    )
    expect(
      first.items.find(({ task: record }) => record.workspaceId === 'readonly')!.note?.text
    ).toBe('Waiting for an owner’s or admin’s computer.')

    const previous = new Map(first.items.map((item) => [item.id, item]))
    // A dependency turning cancelled updates the queued rows that name it, and nothing else.
    states[0]!.tasks = tasks.map((entry) =>
      entry.id === 'live'
        ? { ...entry, lifecycleState: 'cancelled' as const, title: 'Live work', version: 2 }
        : entry
    )
    const next = await reader()
    const byId = new Map(next.items.map((item) => [item.id, item]))
    expect(byId.get('live-dep')!.note?.text).toBe(
      '“Live work” was cancelled. Reopen it or remove the dependency.'
    )
    expect(byId.get('live-dep')).not.toBe(previous.get('live-dep'))
    expect(byId.get('own')).toBe(previous.get('own'))
    expect(byId.get('plain')).toBe(previous.get('plain'))
  })

  test('a failed workspace keeps its cached rows; a refused workspace drops them and their cache', async () => {
    const states: WorkspaceState[] = [
      { id: 'a', name: 'A', tasks: [task('a', '1')], clone: true },
      { id: 'b', name: 'B', tasks: [task('b', '2')], clone: true },
    ]
    const { client } = account(states)
    const reader = createRemoteTasksReader(client, () => NOW)
    const first = await reader()
    const itemA = first.items.find(({ task: record }) => record.workspaceId === 'a')!

    states[0]!.fail = refusal(500)
    const failed = await reader()
    expect(failed.failed).toEqual([{ id: 'a', name: 'A' }])
    expect(failed.items.find(({ task: record }) => record.workspaceId === 'a')).toBe(itemA)
    expect(failed.items.find(({ task: record }) => record.workspaceId === 'b')).toBe(
      first.items.find(({ task: record }) => record.workspaceId === 'b')
    )

    states[0]!.fail = refusal(403)
    const refused = await reader()
    expect(refused.workspaces.map(({ id }) => id)).toEqual(['b'])
    expect(refused.items.map(({ task: record }) => record.workspaceId)).toEqual(['b'])
    expect(refused.failed).toEqual([])

    // Allowed again with the same payload: the refused workspace's old cache was dropped.
    states[0]!.fail = undefined
    const restored = await reader()
    const restoredA = restored.items.find(({ task: record }) => record.workspaceId === 'a')!
    expect(restoredA).not.toBe(itemA)
    expect(restoredA).toEqual(itemA)
  })

  test('a signed-out read still rejects and does not return cached rows as fresh', async () => {
    const states: WorkspaceState[] = [
      { id: 'a', tasks: [task('a', '1')], clone: true },
      { id: 'b', tasks: [task('b', '2')], clone: true },
    ]
    const { client } = account(states)
    const reader = createRemoteTasksReader(client, () => NOW)
    await reader()
    states[1]!.fail = refusal(401)
    await expect(reader()).rejects.toBeInstanceOf(RemoteSignedOutError)
  })

  test('reading sealed inputs never mutates them', async () => {
    const tasks = deepFreeze([
      task('w', '1', { lifecycleState: 'queued', dependencyIds: [] }),
      task('w', '2', { lifecycleState: 'in_review', followUps: [followUp()] }),
    ])
    const states: WorkspaceState[] = [{ id: 'w', tasks }]
    const { client } = account(states)
    const reader = createRemoteTasksReader(client, () => NOW)
    const first = await reader()
    const second = await reader()
    expect(second.items).toBe(first.items)
    expect(tasks).toHaveLength(2)
  })
})

describe('actions and selection', () => {
  test('create idempotency compares every input field without JSON serialization', async () => {
    const keys: string[] = []
    let fail = true
    let ids = 0
    const client = {
      createTask: async (
        _workspaceId: string,
        _input: unknown,
        command: { idempotencyKey: string }
      ) => {
        keys.push(command.idempotencyKey)
        if (fail) throw new Error('no answer')
        return { task: task('w2', 'new') }
      },
    }
    const actions = createRemoteTaskActions(
      () => client as never,
      () => undefined,
      () => String(++ids)
    )
    const attempt = (draft: Parameters<typeof actions.create>[0]) =>
      withoutJsonStringify(() => actions.create(draft))

    expect(await attempt({ workspaceId: 'w', title: 'A' })).toBeInstanceOf(Error)
    expect(await attempt({ workspaceId: 'w', title: 'A', objective: 'A' })).toBeInstanceOf(Error)
    expect(keys[1]).toBe(keys[0])

    expect(
      await attempt({ workspaceId: 'w', title: 'A', objective: 'A', projectId: 'p1' })
    ).toBeInstanceOf(Error)
    expect(keys[2]).not.toBe(keys[1])
    expect(
      await attempt({
        workspaceId: 'w',
        title: 'A',
        objective: 'A',
        projectId: 'p1',
        agent: { id: 'agent-1', isLead: false },
      })
    ).toBeInstanceOf(Error)
    expect(keys[3]).not.toBe(keys[2])
    expect(
      await attempt({
        workspaceId: 'w2',
        title: 'A',
        objective: 'A',
        projectId: 'p1',
        agent: { id: 'agent-1', isLead: false },
      })
    ).toBeInstanceOf(Error)
    expect(keys[4]).not.toBe(keys[3])
    // The same draft after no answer keeps its key and id.
    expect(
      await attempt({
        workspaceId: 'w2',
        title: 'A',
        objective: 'A',
        projectId: 'p1',
        agent: { id: 'agent-1', isLead: false },
      })
    ).toBeInstanceOf(Error)
    expect(keys[5]).toBe(keys[4])

    fail = false
    await withoutJsonStringify(() =>
      actions.create({
        workspaceId: 'w2',
        title: 'A',
        objective: 'A',
        projectId: 'p1',
        agent: { id: 'agent-1', isLead: false },
      })
    )
    expect(keys[6]).toBe(keys[4])
    // Once answered, the next create is a new write.
    await withoutJsonStringify(() =>
      actions.create({
        workspaceId: 'w2',
        title: 'A',
        objective: 'A',
        projectId: 'p1',
        agent: { id: 'agent-1', isLead: false },
      })
    )
    expect(keys[7]).not.toBe(keys[6])
  })

  test('cancel chooses the first running turn that belongs to the task and skips ended turns', async () => {
    const stopped: string[] = []
    const base = task('w', '1', {
      followUps: [
        {
          id: 'follow',
          title: 'Check',
          dueAt: FUTURE,
          state: 'scheduled',
          author: 'agent',
          createdAt: ISO,
          intentId: 'intent-b',
        },
      ],
    })
    let turns = [
      { intentId: 'ended', state: 'completed' },
      { intentId: 'other', state: 'running' },
      { intentId: 'intent-b', state: 'running' },
    ]
    const client = {
      cancelTask: async () => ({ task: { ...base, lifecycleState: 'cancelled' } }),
      getChannelLeadTurns: async () => ({ leadTurns: turns }),
      cancelLeadTurn: async (_workspaceId: string, intentId: string) => {
        stopped.push(intentId)
      },
    }
    const actions = createRemoteTaskActions(
      () => client as never,
      () => undefined,
      () => 'id'
    )
    expect(await actions.cancel(base)).toEqual({ stopped: true })
    expect(stopped).toEqual(['intent-b'])

    // A first failure where the turn appears ended before the fresh state is still stopped.
    turns = [{ intentId: 'intent-b', state: 'cancelling' }]
    const flaky = createRemoteTaskActions(
      () =>
        ({
          ...client,
          cancelLeadTurn: async () => {
            turns = [
              { intentId: 'intent-b', state: 'completed' },
              { intentId: 'intent-b', state: 'cancelling' },
            ]
            throw new Error('timed out')
          },
        }) as never,
      () => undefined,
      () => 'id'
    )
    expect(await flaky.cancel(base)).toEqual({ stopped: true })
  })

  test('scheduled follow-ups without an intent never select an unrelated running turn', async () => {
    const stopped: string[] = []
    const pending = followUp('pending')
    const record = task('w', '1', { followUps: [pending] })
    const client = {
      cancelTask: async () => ({ task: { ...record, lifecycleState: 'cancelled' } }),
      getChannelLeadTurns: async () => ({
        leadTurns: [
          { intentId: 'other', state: 'running' },
          { intentId: 'own-check', state: 'running' },
        ],
      }),
      cancelLeadTurn: async (_workspaceId: string, intentId: string) => {
        stopped.push(intentId)
      },
    }
    const actions = createRemoteTaskActions(
      () => client as never,
      () => undefined,
      () => 'id'
    )
    expect(await actions.cancel(record)).toEqual({ stopped: false })
    expect(stopped).toEqual([])
    expect(
      await actions.cancel({
        ...record,
        followUps: [pending, { ...followUp('fired'), state: 'fired', intentId: 'own-check' }],
      })
    ).toEqual({ stopped: true })
    expect(stopped).toEqual(['own-check'])
  })

  test('scope filters preserve every workspace, agent and channel rule', () => {
    const items = [
      taskOverviewItem(task('a', '1', { agentId: 'agent-a', conversation: { channelId: 'c1' } })),
      taskOverviewItem(task('a', '2', { agentId: 'agent-b', conversation: { channelId: 'c2' } })),
      taskOverviewItem(task('b', '3', { conversation: { channelId: 'c1' } })),
    ]
    const ids = (scope: Parameters<typeof inRemoteTaskScope>[1]) =>
      items.filter((item) => inRemoteTaskScope(item, scope)).map(({ id }) => id)
    expect(ids({})).toEqual(['1', '2', '3'])
    expect(ids({ workspaceId: 'a' })).toEqual(['1', '2'])
    expect(ids({ agentId: 'agent-a' })).toEqual(['1'])
    expect(ids({ channelId: 'c1' })).toEqual(['1', '3'])
    expect(ids({ workspaceId: 'b', channelId: 'c1' })).toEqual(['3'])
    expect(ids({ workspaceId: 'a', agentId: 'agent-b', channelId: 'c2' })).toEqual(['2'])
  })

  test('context labels index workspaces and agents, keep first duplicates and match linear lookup', () => {
    const workspaces = Array.from({ length: 200 }, (_unused, workspaceIndex) => ({
      id: `w${workspaceIndex}`,
      name: `Workspace ${workspaceIndex}`,
      agents: Array.from({ length: 30 }, (_, agentIndex) => ({
        id: `a${agentIndex}`,
        name: `Agent ${agentIndex}`,
        isLead: agentIndex === 0,
      })),
      projects: [],
    }))
    // Target the last 20 workspaces: a linear find scans ~190 entries for every row.
    const items = Array.from({ length: 400 }, (_, index) => ({
      id: String(index),
      task: {
        id: String(index),
        workspaceId: `w${180 + (index % 20)}`,
        agentId: `a${index % 30}`,
      },
    })) as unknown as TaskOverviewItem[]
    const reference = (item: TaskOverviewItem) => {
      const workspace = workspaces.find(({ id }) => id === item.task.workspaceId)
      const agent = workspace?.agents.find(({ id }) => id === item.task.agentId)
      return (
        [agent?.name, workspaces.length > 1 ? workspace?.name : undefined]
          .filter(Boolean)
          .join(' · ') || undefined
      )
    }
    const reads = { reads: 0, numeric: 0 }
    const seen = new WeakMap<object, unknown>()
    const counted = <T>(value: T): T => {
      if (value === null || typeof value !== 'object') return value
      const known = seen.get(value as object)
      if (known) return known as T
      const proxy = new Proxy(value as object, {
        get(target, property, receiver) {
          if (typeof property === 'string') {
            reads.reads += 1
            if (/^\d+$/.test(property)) reads.numeric += 1
          }
          const result = Reflect.get(target, property, receiver)
          return result !== null && typeof result === 'object' ? counted(result) : result
        },
      })
      seen.set(value as object, proxy)
      return proxy as T
    }
    const countedWorkspaces = counted(workspaces)
    const countedItems = counted(items)
    for (let index = 0; index < countedItems.length; index += 1) {
      expect(remoteTaskContext(countedItems[index]!, countedWorkspaces)).toBe(
        reference(items[index]!)
      )
    }
    // A linear `.find` per row would read roughly 400 * (190 + 15) ids; the index stays bounded.
    expect(reads.reads).toBeLessThan(12_000)
    expect(reads.reads).toBeGreaterThan(1_000)

    const duplicate = [
      { id: 'w', name: 'First', agents: [], projects: [] },
      { id: 'w', name: 'Second', agents: [], projects: [] },
    ]
    const item = { id: 't', task: { id: 't', workspaceId: 'w' } } as TaskOverviewItem
    expect(remoteTaskContext(item, duplicate)).toBe('First')
    expect(remoteTaskContext(item, duplicate.slice(0, 1))).toBeUndefined()
    const empty = { id: 'e', task: { id: 'e', workspaceId: 'w', agentId: 'a' } } as TaskOverviewItem
    expect(remoteTaskContext(empty, [])).toBeUndefined()
  })
})

describe('operation bounds', () => {
  test('an unchanged refresh keeps task formatting off and reads each task once', async () => {
    const count = 800
    const base = Array.from({ length: count }, (_, index) =>
      task('w', String(index), { lifecycleState: 'in_progress', conversation: {} })
    )
    const states: WorkspaceState[] = [{ id: 'w', tasks: base }]
    const { client } = account(states)
    const reader = createRemoteTasksReader(client, () => NOW)
    const first = await reader()

    const reads = { title: 0, objective: 0, total: 0 }
    const proxied = structuredClone(base).map(
      (entry) =>
        new Proxy(entry, {
          get(target, property, receiver) {
            if (property === 'title') reads.title += 1
            else if (property === 'objective') reads.objective += 1
            if (typeof property === 'string') reads.total += 1
            return Reflect.get(target, property, receiver)
          },
        })
    )
    states[0]!.tasks = proxied
    const second = await reader()
    expect(second.items).toBe(first.items)
    expect(second.items[0]).toBe(first.items[0])
    // The old path rebuilt every row (reading title twice and objective once per task).
    expect(reads.title).toBe(count)
    expect(reads.objective).toBe(count)
    expect(reads.total).toBeLessThan(count * 30)
  })

  test('list summaries scan statuses once per array and reuse cached counts', () => {
    const reads = { status: 0 }
    const statuses = Array.from({ length: 800 }, (_, index) =>
      index % 100 === 0 ? 'needs_input' : index % 3 === 0 ? 'working' : 'on_hold'
    )
    const items = statuses.map((status) => {
      const item = {}
      Object.defineProperty(item, 'status', {
        enumerable: true,
        get() {
          reads.status += 1
          return status
        },
      })
      return item as TaskOverviewItem
    })
    const working = statuses.filter((status) => status === 'working').length
    const waiting = statuses.filter((status) => status === 'needs_input').length
    const first = summarizeTaskItems(items)
    expect(first).toEqual({ counts: `${working} ${waiting}`, waiting: true })
    expect(reads.status).toBe(items.length)
    const second = summarizeTaskItems(items)
    expect(second).toBe(first)
    expect(reads.status).toBe(items.length)
    const different = items.slice()
    expect(summarizeTaskItems(different)).toEqual(first)
    expect(reads.status).toBe(items.length * 2)
    expect(summarizeTaskItems([])).toEqual({ counts: '0 0', waiting: false })
    expect(summarizeTaskItems([])).toEqual({ counts: '0 0', waiting: false })
    expect(reads.status).toBe(items.length * 2)
  })
})
