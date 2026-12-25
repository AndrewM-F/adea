import { describe, expect, jest, test } from 'bun:test'
import { MutationObserver, onlineManager, QueryClient } from '@tanstack/solid-query'

import { taskMutationOptions, taskQueryKeys, taskQueryOptions, watchTaskListRoute } from '../../src'

const taskMoveInput = (taskId: string) => ({
  command: { expectedVersion: 1, idempotencyKey: taskId, requestId: taskId },
  taskId,
})

describe('Task query contracts', () => {
  test('keeps list and detail caches workspace scoped', () => {
    const client = {} as never
    expect(taskQueryOptions.list(client, 'workspace-1').queryKey).toEqual(
      taskQueryKeys.list('workspace-1')
    )
    expect(taskQueryOptions.detail(client, 'workspace-1', 'task-1').queryKey).toEqual(
      taskQueryKeys.detail('workspace-1', 'task-1')
    )
  })

  test('invalidates Task caches after lifecycle mutations', async () => {
    const calls: unknown[] = []
    const client = {
      queueTask: async (...args: unknown[]) => {
        calls.push(args)
        return { task: { id: 'task-1', version: 2 } }
      },
    } as never
    const queryClient = new QueryClient()
    const options = taskMutationOptions.queue(client, queryClient, 'workspace-1')
    const result = await options.mutationFn({
      command: { expectedVersion: 1, idempotencyKey: 'queue', requestId: 'request' },
      taskId: 'task-1',
    })
    await options.onSuccess(result)
    expect(calls).toHaveLength(1)
    expect(queryClient.getQueryData(taskQueryKeys.detail('workspace-1', 'task-1'))).toEqual(result)
  })

  test('moves a Task to its new lane before the server answers', async () => {
    const settle: { resolve?: (value: unknown) => void } = {}
    const client = {
      queueTask: () => new Promise((resolve) => (settle.resolve = resolve)),
    } as never
    const queryClient = new QueryClient()
    const listKey = taskQueryKeys.list('workspace-1')
    queryClient.setQueryData(listKey, [
      { id: 'task-1', lifecycleState: 'created', version: 1 },
      { id: 'task-2', lifecycleState: 'created', version: 1 },
    ])
    const options = taskMutationOptions.queue(client, queryClient, 'workspace-1')
    const input = {
      command: { expectedVersion: 1, idempotencyKey: 'queue', requestId: 'request' },
      taskId: 'task-1',
    }
    const snapshot = await options.onMutate(input)
    expect(queryClient.getQueryData(listKey)).toEqual([
      { id: 'task-1', lifecycleState: 'queued', version: 1 },
      { id: 'task-2', lifecycleState: 'created', version: 1 },
    ])

    const pending = options.mutationFn(input)
    settle.resolve?.({ task: { id: 'task-1', lifecycleState: 'queued', version: 2 } })
    await options.onSuccess((await pending) as never, input, snapshot)
    // The server's copy replaces the optimistic row without waiting for a refetch.
    expect(queryClient.getQueryData(listKey)).toEqual([
      { id: 'task-1', lifecycleState: 'queued', version: 2 },
      { id: 'task-2', lifecycleState: 'created', version: 1 },
    ])
  })

  test('puts a refused move back where it was', async () => {
    const queryClient = new QueryClient()
    const listKey = taskQueryKeys.list('workspace-1')
    const before = [{ id: 'task-1', lifecycleState: 'in_progress', priority: 'normal', version: 3 }]
    queryClient.setQueryData(listKey, before)
    const options = taskMutationOptions.complete({} as never, queryClient, 'workspace-1')
    const input = {
      command: { expectedVersion: 3, idempotencyKey: 'complete', requestId: 'request' },
      taskId: 'task-1',
    }
    const snapshot = await options.onMutate(input)
    expect(
      queryClient.getQueryData<{ lifecycleState: string }[]>(listKey)?.[0]?.lifecycleState
    ).toBe('completed')
    options.onError(new Error('conflict'), input, snapshot)
    expect(queryClient.getQueryData(listKey)).toEqual(before)
  })

  test('shows a priority change on the card immediately', async () => {
    const queryClient = new QueryClient()
    const listKey = taskQueryKeys.list('workspace-1')
    queryClient.setQueryData(listKey, [
      { id: 'task-1', kind: 'feature', priority: 'normal', title: 'Plan', version: 1 },
    ])
    const options = taskMutationOptions.update({} as never, queryClient, 'workspace-1')
    await options.onMutate({
      command: { expectedVersion: 1, idempotencyKey: 'update', requestId: 'request' },
      taskId: 'task-1',
      update: { priority: 'urgent' },
    })
    expect(queryClient.getQueryData(listKey)).toEqual([
      { id: 'task-1', kind: 'feature', priority: 'urgent', title: 'Plan', version: 1 },
    ])
  })

  test('a refused move preserves another card pending in the same workspace', async () => {
    const queryClient = new QueryClient()
    const listKey = taskQueryKeys.list('workspace-1')
    queryClient.setQueryData(listKey, [
      { id: 'task-1', lifecycleState: 'created', version: 1 },
      { id: 'task-2', lifecycleState: 'created', version: 1 },
    ])
    const options = taskMutationOptions.queue({} as never, queryClient, 'workspace-1')
    const first = await options.onMutate(taskMoveInput('task-1'))
    const second = await options.onMutate(taskMoveInput('task-2'))
    options.onError(new Error('refused'), taskMoveInput('task-1'), first)
    expect(queryClient.getQueryData(listKey)).toEqual([
      { id: 'task-1', lifecycleState: 'created', version: 1 },
      { id: 'task-2', lifecycleState: 'queued', version: 1 },
    ])
    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(false)
    await options.onSuccess(
      { task: { id: 'task-2', lifecycleState: 'queued', version: 2 } } as never,
      taskMoveInput('task-2'),
      second
    )
    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true)
    expect(queryClient.getQueryData(listKey)).toEqual([
      { id: 'task-1', lifecycleState: 'created', version: 1 },
      { id: 'task-2', lifecycleState: 'queued', version: 2 },
    ])
  })

  test('a refused move takes back only its own change', async () => {
    const queryClient = new QueryClient()
    const listKey = taskQueryKeys.list('workspace-1')
    const original = [
      { id: 'task-1', lifecycleState: 'created', priority: 'normal', title: 'Plan', version: 1 },
    ]
    queryClient.setQueryData(listKey, original)
    const move = taskMutationOptions.queue({} as never, queryClient, 'workspace-1')
    const edit = taskMutationOptions.update({} as never, queryClient, 'workspace-1')
    const editInput = { ...taskMoveInput('task-1'), update: { priority: 'urgent' as const } }
    const moving = await move.onMutate(taskMoveInput('task-1'))
    const editing = await edit.onMutate(editInput)
    expect(queryClient.getQueryData(listKey)).toEqual([
      { ...original[0]!, lifecycleState: 'queued', priority: 'urgent' },
    ])
    move.onError(new Error('refused'), taskMoveInput('task-1'), moving)
    expect(queryClient.getQueryData(listKey)).toEqual([{ ...original[0]!, priority: 'urgent' }])
    edit.onError(new Error('refused'), editInput, editing)
    expect(queryClient.getQueryData(listKey)).toEqual(original)
    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true)
  })

  test('a failed write never restores over a newer authoritative row', async () => {
    const queryClient = new QueryClient()
    const listKey = taskQueryKeys.list('workspace-1')
    queryClient.setQueryData(listKey, [{ id: 'task-1', lifecycleState: 'created', version: 1 }])
    const options = taskMutationOptions.queue({} as never, queryClient, 'workspace-1')
    const input = {
      command: { expectedVersion: 1, idempotencyKey: 'move', requestId: 'move' },
      taskId: 'task-1',
    }
    const snapshot = await options.onMutate(input)
    const authoritative = [{ id: 'task-1', lifecycleState: 'completed', version: 3 }]
    queryClient.setQueryData(listKey, authoritative)
    options.onError(new Error('conflict'), input, snapshot)
    expect(queryClient.getQueryData(listKey)).toEqual(authoritative)
  })

  test('out-of-order successful responses cannot overwrite a newer task version', async () => {
    const queryClient = new QueryClient()
    const newer = { task: { id: 'task-1', lifecycleState: 'completed', version: 3 } }
    queryClient.setQueryData(taskQueryKeys.list('workspace-1'), [newer.task])
    queryClient.setQueryData(taskQueryKeys.detail('workspace-1', 'task-1'), newer)
    const options = taskMutationOptions.queue({} as never, queryClient, 'workspace-1')
    await options.onSuccess({
      task: { id: 'task-1', lifecycleState: 'queued', version: 2 },
    } as never)
    expect(queryClient.getQueryData(taskQueryKeys.list('workspace-1'))).toEqual([newer.task])
    expect(queryClient.getQueryData(taskQueryKeys.detail('workspace-1', 'task-1'))).toEqual(newer)
  })

  test('an edit and a move made straight after it both reach the server, in order', async () => {
    const queryClient = new QueryClient()
    const listKey = taskQueryKeys.list('workspace-1')
    const row = { id: 'task-1', lifecycleState: 'created', priority: 'normal', version: 1 }
    queryClient.setQueryData(listKey, [row])
    const sent: string[] = []
    const answers: (() => void)[] = []
    // As the server does: a write against any version but the current one is refused.
    let server = row
    const answer =
      (name: string, change: object) =>
      (...args: unknown[]) => {
        const { expectedVersion } = args.at(-1) as { expectedVersion: number }
        sent.push(`${name}@${expectedVersion}`)
        return new Promise((resolve, reject) =>
          answers.push(() => {
            if (expectedVersion !== server.version) return reject(new Error('version conflict'))
            server = { ...server, ...change, version: server.version + 1 }
            resolve({ task: server })
          })
        )
      }
    const client = {
      queueTask: answer('queue', { lifecycleState: 'queued' }),
      updateTask: answer('update', { priority: 'urgent' }),
    } as never
    const cache = queryClient.getMutationCache()
    const edit = cache
      .build(queryClient, taskMutationOptions.update(client, queryClient, 'workspace-1'))
      .execute({ ...taskMoveInput('task-1'), update: { priority: 'urgent' } })
    const move = cache
      .build(queryClient, taskMutationOptions.queue(client, queryClient, 'workspace-1'))
      .execute(taskMoveInput('task-1'))
    await Bun.sleep(0)
    expect(queryClient.getQueryData(listKey)).toEqual([
      { ...row, lifecycleState: 'queued', priority: 'urgent' },
    ])
    expect(sent).toEqual(['update@1'])
    answers.shift()!()
    await edit
    await Bun.sleep(0)
    // The answer to the edit does not know about the move, which stays on the card.
    expect(queryClient.getQueryData(listKey)).toEqual([
      { ...row, lifecycleState: 'queued', priority: 'urgent', version: 2 },
    ])
    expect(sent).toEqual(['update@1', 'queue@2'])
    answers.shift()!()
    await move
    expect(queryClient.getQueryData(listKey)).toEqual([
      { ...row, lifecycleState: 'queued', priority: 'urgent', version: 3 },
    ])
    // The panel's next write counts from its own last one, not from the move in between.
    const next = cache
      .build(queryClient, taskMutationOptions.update(client, queryClient, 'workspace-1'))
      .execute({
        ...taskMoveInput('task-1'),
        command: { expectedVersion: 2, idempotencyKey: 'next', requestId: 'next' },
        update: { priority: 'urgent' },
      })
    await Bun.sleep(0)
    expect(sent.at(-1)).toBe('update@3')
    answers.shift()!()
    await next
  })

  test('a list read during a move does not put the card back', async () => {
    const queryClient = new QueryClient()
    const listKey = taskQueryKeys.list('workspace-1')
    const created = { id: 'task-1', lifecycleState: 'created', version: 1 }
    const other = { id: 'task-2', lifecycleState: 'created', version: 1 }
    queryClient.setQueryData(listKey, [created, other])
    const options = taskMutationOptions.queue({} as never, queryClient, 'workspace-1')
    const input = taskMoveInput('task-1')
    const moving = await options.onMutate(input)
    // Another task's event refreshes the list before the server has handled the move.
    const changed = { ...other, lifecycleState: 'completed', version: 2 }
    await queryClient.fetchQuery(
      taskQueryOptions.list(
        { listTasks: async () => [created, changed] } as never,
        'workspace-1'
      ) as never
    )
    expect(queryClient.getQueryData(listKey)).toEqual([
      { ...created, lifecycleState: 'queued' },
      changed,
    ])
    options.onError(new Error('refused'), input, moving)
    expect(queryClient.getQueryData(listKey)).toEqual([created, changed])
  })

  test('a move that cancelled a list read still goes back when it is refused', async () => {
    const queryClient = new QueryClient()
    const listKey = taskQueryKeys.list('workspace-1')
    const created = { id: 'task-1', lifecycleState: 'created', version: 1 }
    queryClient.setQueryData(listKey, [created])
    let answer: ((tasks: unknown) => void) | undefined
    const client = { listTasks: () => new Promise((resolve) => (answer = resolve)) } as never
    const read = queryClient
      .fetchQuery(taskQueryOptions.list(client, 'workspace-1') as never)
      .catch(() => undefined)
    const options = taskMutationOptions.queue({} as never, queryClient, 'workspace-1')
    const input = taskMoveInput('task-1')
    const moving = await options.onMutate(input)
    // The cancelled read's request still answers; its result is never cached.
    answer?.([{ ...created }])
    await read
    await Bun.sleep(0)
    options.onError(new Error('refused'), input, moving)
    expect(queryClient.getQueryData(listKey)).toEqual([created])
  })

  test('a write behind one that never answers is refused, not held for good', async () => {
    jest.useFakeTimers()
    try {
      const queryClient = new QueryClient()
      const listKey = taskQueryKeys.list('workspace-1')
      const row = { id: 'task-1', lifecycleState: 'created', priority: 'normal', version: 1 }
      queryClient.setQueryData(listKey, [row])
      let moves = 0
      const client = {
        queueTask: () => {
          moves += 1
          return Promise.resolve({ task: row })
        },
        updateTask: () => new Promise(() => {}),
      } as never
      const cache = queryClient.getMutationCache()
      void cache
        .build(queryClient, taskMutationOptions.update(client, queryClient, 'workspace-1'))
        .execute({ ...taskMoveInput('task-1'), update: { priority: 'urgent' } })
      const move = () =>
        cache
          .build(queryClient, taskMutationOptions.queue(client, queryClient, 'workspace-1'))
          .execute(taskMoveInput('task-1'))
          .then(
            () => 'sent',
            () => 'refused'
          )
      const outcomes = [move(), move()]
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
      jest.advanceTimersByTime(15_000)
      expect(await Promise.all(outcomes)).toEqual(['refused', 'refused'])
      expect(moves).toBe(0)
      expect(queryClient.getQueryData(listKey)).toEqual([{ ...row, priority: 'urgent' }])
    } finally {
      jest.useRealTimers()
    }
  })

  test('a write paused offline is sent to the workspace it was made in', async () => {
    const queryClient = new QueryClient()
    const sent: unknown[] = []
    const client = {
      createTask: async (workspaceId: string) => {
        sent.push(`create ${workspaceId}`)
        return { task: { id: 'task-2', lifecycleState: 'created', version: 1 } }
      },
      queueTask: async (workspaceId: string) => {
        sent.push(`queue ${workspaceId}`)
        return { task: { id: 'task-1', lifecycleState: 'queued', version: 2 } }
      },
    } as never
    const move = new MutationObserver(
      queryClient,
      taskMutationOptions.queue(client, queryClient, 'workspace-1')
    )
    const create = new MutationObserver(
      queryClient,
      taskMutationOptions.create(client, queryClient, 'workspace-1')
    )
    onlineManager.setOnline(false)
    try {
      const { command } = taskMoveInput('task-2')
      const writes = [
        move.mutate(taskMoveInput('task-1')),
        create.mutate({ command, task: { title: 'New card' } } as never),
      ]
      await Bun.sleep(0)
      move.setOptions(taskMutationOptions.queue(client, queryClient, 'workspace-2'))
      create.setOptions(taskMutationOptions.create(client, queryClient, 'workspace-2'))
      expect(sent).toEqual([])
      onlineManager.setOnline(true)
      await queryClient.resumePausedMutations()
      await Promise.all(writes)
      expect(sent.toSorted()).toEqual(['create workspace-1', 'queue workspace-1'])
    } finally {
      onlineManager.setOnline(true)
    }
  })

  test('a list read that began before a write landed does not undo it', async () => {
    const queryClient = new QueryClient()
    const listKey = taskQueryKeys.list('workspace-1')
    const created = { id: 'task-1', lifecycleState: 'created', version: 1 }
    const gone = { id: 'task-2', lifecycleState: 'created', version: 1 }
    queryClient.setQueryData(listKey, [created, gone])
    let answer: ((tasks: unknown) => void) | undefined
    const client = { listTasks: () => new Promise((resolve) => (answer = resolve)) } as never
    const read = queryClient.fetchQuery(taskQueryOptions.list(client, 'workspace-1') as never)
    const queued = { ...created, lifecycleState: 'queued', version: 2 }
    const added = { id: 'task-3', lifecycleState: 'created', version: 1 }
    queryClient.setQueryData(listKey, [queued, gone, added])
    answer?.([created])
    await read
    expect(queryClient.getQueryData(listKey)).toEqual([queued, added])
  })

  test('a write that lands after a workspace switch stays in the workspace it was made in', async () => {
    const queryClient = new QueryClient()
    const here = taskQueryKeys.list('workspace-1')
    const there = taskQueryKeys.list('workspace-2')
    queryClient.setQueryData(here, [{ id: 'task-1', lifecycleState: 'created', version: 1 }])
    queryClient.setQueryData(there, [])
    let answer: ((result: unknown) => void) | undefined
    const client = { queueTask: () => new Promise((resolve) => (answer = resolve)) } as never
    const observer = new MutationObserver(
      queryClient,
      taskMutationOptions.queue(client, queryClient, 'workspace-1')
    )
    const moving = observer.mutate(taskMoveInput('task-1'))
    await Bun.sleep(0)
    // The hook's options follow the active workspace, and Query gives them to the write in flight.
    observer.setOptions(taskMutationOptions.queue(client, queryClient, 'workspace-2'))
    const queued = { id: 'task-1', lifecycleState: 'queued', version: 2 }
    answer?.({ task: queued })
    await moving
    expect(queryClient.getQueryData(there)).toEqual([])
    expect(queryClient.getQueryData(here)).toEqual([queued])
    expect(queryClient.getQueryState(here)?.isInvalidated).toBe(true)
  })

  test('an archive answered after the list dropped the task does not bring it back', async () => {
    const queryClient = new QueryClient()
    const listKey = taskQueryKeys.list('workspace-1')
    queryClient.setQueryData(listKey, [{ id: 'task-1', lifecycleState: 'created', version: 1 }])
    const options = taskMutationOptions.archive({} as never, queryClient, 'workspace-1')
    const input = taskMoveInput('task-1')
    const archiving = await options.onMutate(input)
    queryClient.setQueryData(listKey, [])
    const archived = { id: 'task-1', lifecycleState: 'archived', version: 2 }
    await options.onSuccess({ task: archived } as never, input, archiving)
    expect(queryClient.getQueryData(listKey)).toEqual([])
  })

  test('create success inserts its server card before returning and never duplicates it', async () => {
    const queryClient = new QueryClient()
    const listKey = taskQueryKeys.list('workspace-1')
    queryClient.setQueryData(listKey, [{ id: 'task-1', version: 1 }])
    const options = taskMutationOptions.create({} as never, queryClient, 'workspace-1')
    const result = { task: { id: 'task-2', title: 'New card', version: 1 } } as never
    await options.onSuccess(result)
    await options.onSuccess(result)
    expect(queryClient.getQueryData(listKey)).toEqual([
      { id: 'task-1', version: 1 },
      { id: 'task-2', title: 'New card', version: 1 },
    ])
  })
})

describe('Task list route (Dec 21 walk: "No tasks yet" after a reload)', () => {
  test('reads the workspace’s Tasks again when the client changes where it serves them', async () => {
    let listener: ((workspaceId: string) => void) | undefined
    let stopped = false
    const client = {
      onLocalAgentChange: (next: (workspaceId: string) => void) => {
        listener = next
        return () => {
          stopped = true
        }
      },
    }
    const queryClient = new QueryClient()
    const listKey = taskQueryKeys.list('workspace-1')
    const otherKey = taskQueryKeys.list('workspace-2')
    // An empty list read on the old route (this machine's store, which never had these Tasks).
    queryClient.setQueryData(listKey, [])
    queryClient.setQueryData(otherKey, [])
    const stop = watchTaskListRoute(client as never, queryClient, () => 'workspace-1')
    listener?.('workspace-2')
    expect(queryClient.getQueryState(otherKey)?.isInvalidated).toBe(false)
    listener?.('workspace-1')
    await Promise.resolve()
    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true)
    stop?.()
    expect(stopped).toBe(true)
  })

  test('a client without routes is left alone', () => {
    expect(watchTaskListRoute({} as never, new QueryClient(), () => 'workspace-1')).toBeUndefined()
  })
})
