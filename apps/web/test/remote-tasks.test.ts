import { describe, expect, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'
import type { TaskSummary } from '@adea-ai/types'
import {
  DEFAULT_TASK_OVERVIEW_QUERY,
  groupTaskOverview,
} from '@adea-ai/workspace-ui/task-overview-model'

import { RemoteSignedOutError } from '../src/lib/remote-machines'
import {
  createRemoteTaskActions,
  createRemoteTasksReader,
  createTaskReplyDrafts,
  inRemoteTaskScope,
  remoteTaskContext,
  remoteTaskPath,
} from '../src/lib/remote-tasks'

const task = (workspaceId: string, id: string, extra: Partial<TaskSummary> = {}) =>
  ({
    artifactRefs: [],
    conversation: { channelId: `chn-${id}` },
    createdAt: '2026-12-24T10:00:00.000Z',
    dependencyIds: [],
    id,
    kind: 'task',
    lifecycleState: 'in_progress',
    priority: 'normal',
    title: `Task ${id}`,
    updatedAt: '2026-12-24T10:00:00.000Z',
    version: 3,
    workspaceId,
    ...extra,
  }) as unknown as TaskSummary

const refusal = (status: number) => new ApiClientError('refused', status)

function account(tasks: Record<string, readonly TaskSummary[] | Error>, waiting: string[] = []) {
  const state = { tasks, directoryReads: 0 }
  const client = {
    listWorkspaces: async () =>
      Object.keys(state.tasks).map((id) => ({
        id,
        name: id.toUpperCase(),
        deletionPending: false,
      })),
    listTasks: async (id: string) => {
      const answer = state.tasks[id]!
      if (answer instanceof Error) throw answer
      return answer
    },
    listAgents: async (id: string) => {
      state.directoryReads++
      return [{ id: `octy-${id}`, name: 'Octy', isWorkspaceLead: true }]
    },
    listProjects: async () => [],
    getAwaitingLeadTurns: async () => ({ leadTurns: waiting.map((channelId) => ({ channelId })) }),
    getActiveLeadTurns: async () => ({ leadTurns: [] }),
    getChannelLeadTurns: async () => ({ leadTurns: [{ state: 'running' }] }),
  }
  return { state, client: () => client as never }
}

describe('the account’s tasks', () => {
  test('every workspace’s tasks, with what each waits on, archived ones left out', async () => {
    const { client } = account(
      { a: [task('a', '1'), task('a', '2', { lifecycleState: 'archived' })], b: [task('b', '3')] },
      ['chn-3']
    )
    const read = await createRemoteTasksReader(client)()
    expect(read.items.map(({ id, status }) => [id, status])).toEqual([
      ['1', 'working'],
      ['3', 'needs_input'],
    ])
    expect(read.failed).toEqual([])
  })

  test('a workspace that fails is named and keeps its last tasks; one the account lost drops them', async () => {
    const { client, state } = account({ a: [task('a', '1')], b: [task('b', '2')] })
    const read = createRemoteTasksReader(client)
    await read()
    state.tasks = { a: refusal(500), b: refusal(403) }
    const next = await read()
    expect(next.items.map(({ id }) => id)).toEqual(['1'])
    expect(next.failed).toEqual([{ id: 'a', name: 'A' }])
    expect(next.workspaces.map(({ id }) => id)).toEqual(['a'])
  })

  test('a queued task says whose computer starts it', async () => {
    const queued = { lifecycleState: 'queued', agentId: 'octy-a' } as const
    const { client } = account({ a: [task('a', '1', queued)] })
    const listWorkspaces = client().listWorkspaces as () => Promise<object[]>
    const update = async (extra: object) => {
      const as = {
        ...(client() as object),
        listWorkspaces: async () =>
          (await listWorkspaces()).map((workspace) => ({ ...workspace, ...extra })),
      }
      return (await createRemoteTasksReader(() => as as never)()).items[0]?.update
    }
    expect(await update({})).toBe('Waiting for ADEA to be open on your computer.')
    expect(await update({ tasksReadOnly: true })).toBe(
      'Waiting for an owner’s or admin’s computer.'
    )
  })

  test('nothing readable is a failure, never an empty list', async () => {
    const { client } = account({ a: refusal(500) })
    await expect(createRemoteTasksReader(client)()).rejects.toThrow('could not be read')
  })

  test('an ended sign-in says so', async () => {
    const { client } = account({ a: [task('a', '1')], b: refusal(401) })
    await expect(createRemoteTasksReader(client)()).rejects.toBeInstanceOf(RemoteSignedOutError)
  })

  test('agents and projects are read again only after a while', async () => {
    const { client, state } = account({ a: [] })
    let now = 0
    const read = createRemoteTasksReader(client, () => now)
    await read()
    now = 60_000
    await read()
    expect(state.directoryReads).toBe(1)
    now = 6 * 60_000
    await read()
    expect(state.directoryReads).toBe(2)
  })
})

function writer(overrides: Record<string, unknown> = {}) {
  const calls: unknown[][] = []
  const settled: string[] = []
  const answer =
    (name: string, lifecycleState: string) =>
    async (workspaceId: string, taskId: unknown, ...rest: unknown[]) => {
      calls.push([name, workspaceId, taskId, ...rest])
      return { task: task(workspaceId, 'new', { lifecycleState } as never) }
    }
  const client = {
    createTask: answer('create', 'created'),
    queueTask: answer('queue', 'queued'),
    cancelTask: answer('cancel', 'cancelled'),
    reviewTask: answer('review', 'in_review'),
    completeTask: answer('complete', 'completed'),
    getChannelLeadTurns: async () => ({ leadTurns: [{ intentId: 'intent', state: 'running' }] }),
    cancelLeadTurn: async (...input: unknown[]) => calls.push(['stop', ...input]),
    ...overrides,
  }
  const actions = createRemoteTaskActions(
    () => client as never,
    ({ lifecycleState }) => settled.push(lifecycleState),
    () => 'id'
  )
  return { actions, calls, settled, names: () => calls.map(([name]) => name) }
}

describe('writes', () => {
  test('a task for the lead is queued for it; one for another agent waits for a start', async () => {
    const lead = writer()
    await lead.actions.create({
      workspaceId: 'a',
      title: 'Do it',
      agent: { id: 'octy', isLead: true },
    })
    expect(lead.names()).toEqual(['create', 'queue'])
    expect(lead.calls[0]![2]).toMatchObject({ title: 'Do it', objective: 'Do it', agentId: 'octy' })
    const other = writer()
    await other.actions.create({
      workspaceId: 'a',
      title: 'Do it',
      agent: { id: 'reviewer', isLead: false },
    })
    expect(other.names()).toEqual(['create'])
  })

  test('a task that was added but not started is said to be so, not failed', async () => {
    const { actions, names } = writer({
      queueTask: async () => {
        throw refusal(503)
      },
    })
    const added = await actions.create({ workspaceId: 'a', title: 'Do it' })
    expect(added.started).toBe(false)
    expect(names()).toEqual(['create'])
  })

  test('adding or replying again after no answer keeps its key; new words get a new one', async () => {
    const keys: string[] = []
    let answers = false
    let ids = 0
    const lost = async (key: string) => {
      keys.push(key)
      if (!answers) throw new Error('no answer')
      return { task: task('a', '1') }
    }
    const actions = createRemoteTaskActions(
      () =>
        ({
          createTask: (_: string, _input: unknown, command: { idempotencyKey: string }) =>
            lost(command.idempotencyKey),
          queueTask: async () => ({ task: task('a', '1') }),
          createMessage: (_: string, _channel: string, body: { idempotencyKey: string }) =>
            lost(body.idempotencyKey),
        }) as never,
      () => undefined,
      () => String(++ids)
    )
    const add = (title: string) => actions.create({ workspaceId: 'a', title })
    await expect(add('Order the cake')).rejects.toThrow('no answer')
    await expect(add('Order a cake')).rejects.toThrow('no answer')
    answers = true
    await add('Order a cake')
    await add('Order a cake')
    expect(keys[0]).not.toBe(keys[1]!)
    expect(keys[2]).toBe(keys[1]!)
    expect(keys[3]).not.toBe(keys[2]!)

    keys.length = 0
    answers = false
    await expect(actions.reply(task('a', '1'), 'Yes')).rejects.toThrow('no answer')
    answers = true
    await actions.reply(task('a', '1'), 'Yes')
    await actions.reply(task('a', '1'), 'Yes')
    expect(keys[1]).toBe(keys[0]!)
    expect(keys[2]).not.toBe(keys[1]!)
  })

  test('a write names the version it read, so a stale one is refused', async () => {
    const { actions, calls } = writer()
    await actions.complete(task('a', '1'))
    expect(calls[0]![3]).toMatchObject({ expectedVersion: 3 })
  })

  test('cancel records first, then stops the live turn', async () => {
    const { actions, calls, names } = writer()
    expect(await actions.cancel(task('a', '1'))).toEqual({ stopped: true })
    expect(names()).toEqual(['cancel', 'stop'])
    expect(calls[1]).toEqual(['stop', 'a', 'intent'])
  })

  test('cancel says when the machine could not be asked to stop', async () => {
    const { actions, settled } = writer({
      cancelLeadTurn: async () => {
        throw new Error('offline')
      },
    })
    expect(await actions.cancel(task('a', '1'))).toEqual({ stopped: false })
    expect(settled).toEqual(['cancelled'])
  })

  test('cancel never stops other work of the same conversation', async () => {
    const leadTurns = [
      { intentId: 'other', state: 'running' },
      { intentId: 'check', state: 'running' },
    ]
    const { actions, names, calls } = writer({ getChannelLeadTurns: async () => ({ leadTurns }) })
    expect(await actions.cancel(task('a', '1'))).toEqual({ stopped: false })
    expect(names()).toEqual(['cancel'])
    const followUps = [{ id: 'f', intentId: 'check' }] as unknown as TaskSummary['followUps']
    expect(await actions.cancel({ ...task('a', '1'), followUps })).toEqual({ stopped: true })
    expect(calls.at(-1)).toEqual(['stop', 'a', 'check'])
  })

  test('a turn that is still stopping when its answer runs out was reached', async () => {
    let state = 'running'
    const { actions } = writer({
      getChannelLeadTurns: async () => ({ leadTurns: [{ intentId: 'intent', state }] }),
      cancelLeadTurn: async () => {
        state = 'cancelling'
        throw new Error('timed out')
      },
    })
    expect(await actions.cancel(task('a', '1'))).toEqual({ stopped: true })
  })

  test('a refused cancel stops nothing', async () => {
    const { actions, names } = writer({
      cancelTask: async () => {
        throw refusal(409)
      },
      getTask: async () => ({ task: task('a', '1') }),
    })
    await expect(actions.cancel(task('a', '1'))).rejects.toBeInstanceOf(ApiClientError)
    expect(names()).toEqual([])
  })
})

test('a list narrows to a workspace, an agent or one conversation', async () => {
  const { client } = account({
    a: [task('a', '1', { agentId: 'octy-a' }), task('a', '2')],
    b: [task('b', '3')],
  })
  const { items, workspaces } = await createRemoteTasksReader(client)()
  const ids = (scope: Parameters<typeof inRemoteTaskScope>[1]) =>
    items.filter((item) => inRemoteTaskScope(item, scope)).map(({ id }) => id)
  expect(ids({})).toEqual(['1', '2', '3'])
  expect(ids({ workspaceId: 'a' })).toEqual(['1', '2'])
  expect(ids({ agentId: 'octy-a' })).toEqual(['1'])
  expect(ids({ workspaceId: 'a', channelId: 'chn-2' })).toEqual(['2'])
  expect(remoteTaskContext(items[0]!, workspaces)).toBe('Octy · A')
  expect(remoteTaskContext(items[0]!, workspaces.slice(0, 1))).toBe('Octy')
  expect(groupTaskOverview(items, DEFAULT_TASK_OVERVIEW_QUERY).important).toHaveLength(3)
  expect(remoteTaskPath(items[0]!.task)).toBe('/tasks/a/1')
})

test('reply drafts leave with their task', () => {
  const drafts = createTaskReplyDrafts()
  drafts.set('1', 'half a thought')
  drafts.set('2', 'another')
  drafts.keepOnly(new Set(['2']))
  expect([drafts.get('1'), drafts.get('2')]).toEqual(['', 'another'])
})
