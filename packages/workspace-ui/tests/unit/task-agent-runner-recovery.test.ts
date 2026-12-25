import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'
import type { AgentSummary, TaskSummary } from '@adea-ai/types'
import { createRoot, createSignal, flush } from 'solid-js'

import type { BackgroundWorkHold } from '../../src/platform'
import {
  createTaskAgentRunner,
  followUpPrompt,
  nextRunnableTask,
} from '../../src/task-agent-runner'
import type { TaskRunNote } from '../../src/task-run-notes'

// The runner against one Adea that keeps versioned tasks, one message per key and one turn per
// message, whose preparations and intents run out as the real ones do.

const LEAD = 'lead-1'
const START = Date.parse('2026-12-20T09:00:00.000Z')
const MINUTE = 60_000
const INTENT_LIFE = 15 * MINUTE
const PREPARATION_LIFE = 5 * MINUTE

const makeTask = (overrides: Partial<TaskSummary> & Pick<TaskSummary, 'id'>): TaskSummary => ({
  artifactRefs: [],
  conversation: { channelId: `c-${overrides.id}` },
  createdAt: '2026-12-19T00:00:00.000Z',
  creator: { kind: 'user', userId: 'u' },
  dependencyIds: [],
  kind: 'feature',
  lifecycleState: 'queued',
  objective: 'Do it',
  priority: 'normal',
  title: overrides.id,
  updatedAt: '2026-12-19T00:00:00.000Z',
  version: 1,
  workspaceId: 'w',
  ...overrides,
})

type Turn = {
  intentId: string
  channelId: string
  createdAt: string
  body: string
  state: string
  observedAt?: string
  dispatchId?: string
  preparationExpiresAt?: string
}
const iso = (at: number) => new Date(at).toISOString()
const conflict = () => new ApiClientError('conflict', 409, 'version_conflict')

/** `hosted`: every seal names a new message, so Adea answers a repeated key with a conflict. */
function adea(seed: readonly TaskSummary[], { hosted = true } = {}) {
  let time = START
  const tasks = new Map(seed.map((task) => [task.id, task]))
  const turns = new Map<string, Turn>()
  const keys = new Map<string, string>()
  const starts: string[] = []
  const calls: string[] = []
  const receipts = new Map<string, { task: TaskSummary }>()
  const find = (id: string) => {
    const task = tasks.get(id)
    if (!task || task.lifecycleState === 'archived')
      throw new ApiClientError('Task unavailable', 404, 'not_found')
    return task
  }
  const write = (id: string, expected: number, next: Partial<TaskSummary>) => {
    const task = find(id)
    if (task.version !== expected) throw conflict()
    const saved = { ...task, ...next, updatedAt: iso(time), version: task.version + 1 }
    tasks.set(id, saved)
    return { task: saved }
  }
  const move =
    (lifecycleState: TaskSummary['lifecycleState']) =>
    async (_w: string, id: string, command: { expectedVersion: number }) =>
      write(id, command.expectedVersion, { lifecycleState })
  const status = (intentId: string) => {
    const turn = turns.get(intentId)
    if (!turn) throw new ApiClientError('Lead turn unavailable', 404, 'not_found')
    return {
      leadTurn: {
        attemptId: 'a',
        executionId: 'e',
        selectionRef: 's',
        selectionRevision: 1,
        messageId: turn.intentId,
        ...turn,
      },
    }
  }
  const message = (turn: Turn) => ({
    id: turn.intentId,
    createdAt: turn.createdAt,
    bodyText: turn.body,
  })
  const client = {
    getTask: async (_w: string, id: string) => {
      calls.push(`get:${id}`)
      return { task: find(id) }
    },
    createDirectAgentTopic: async (_w: string, input: { idempotencyKey: string }) => ({
      channel: { id: `topic:${input.idempotencyKey}` },
    }),
    setTaskConversationReferences: async (
      _w: string,
      id: string,
      conversation: { channelId: string },
      command: { expectedVersion: number }
    ) => write(id, command.expectedVersion, { conversation }),
    createMessage: async (
      _w: string,
      channelId: string,
      input: { idempotencyKey: string; bodyText: string }
    ) => {
      const kept = keys.get(input.idempotencyKey)
      if (kept && hosted) throw new ApiClientError('conflict', 409, 'conversation_conflict')
      if (kept) return { message: message(turns.get(kept)!), leadTurn: { intentId: kept } }
      const turn: Turn = {
        intentId: `i${turns.size + 1}`,
        channelId,
        createdAt: iso(time),
        body: input.bodyText,
        state: 'blocked',
      }
      turns.set(turn.intentId, turn)
      keys.set(input.idempotencyKey, turn.intentId)
      return { message: message(turn), leadTurn: { intentId: turn.intentId } }
    },
    getLeadTurnStatus: async (_w: string, intentId: string) => {
      calls.push(`status:${intentId}`)
      return status(intentId)
    },
    getChannelLeadTurns: async (_w: string, channelId: string) => ({
      leadTurns: [...turns.values()]
        .filter((turn) => turn.channelId === channelId)
        .map((turn) => status(turn.intentId).leadTurn)
        .toReversed(),
    }),
    listMessages: async (_w: string, channelId: string) => ({
      messages: [...turns.values()].filter((turn) => turn.channelId === channelId).map(message),
    }),
    prepareLeadTurn: async (_w: string, intentId: string) => {
      const turn = turns.get(intentId)!
      if (time - Date.parse(turn.createdAt) >= INTENT_LIFE)
        throw new ApiClientError('Workspace unavailable', 404, 'workspace_unavailable')
      turn.state = 'prepared'
      turn.preparationExpiresAt = iso(time + PREPARATION_LIFE)
      return status(intentId)
    },
    getModelSelectionFunding: async () => ({ funding: { state: 'ready' } }),
    assignTask: async (
      _w: string,
      id: string,
      agentId: string,
      command: { expectedVersion: number }
    ) => write(id, command.expectedVersion, { agentId }),
    // As the store keeps receipts: a replayed key answers as it did then.
    startTask: async (
      _w: string,
      id: string,
      command: { expectedVersion: number; idempotencyKey: string }
    ) => {
      const saved =
        receipts.get(command.idempotencyKey) ??
        write(id, command.expectedVersion, { lifecycleState: 'in_progress' })
      receipts.set(command.idempotencyKey, saved)
      return saved
    },
    reviewTask: move('in_review'),
    completeTask: move('completed'),
    // A start past its preparation is refused in the answer: Adea's record stays prepared.
    dispatchLeadTurn: async (_w: string, intentId: string) => {
      calls.push(`dispatch:${intentId}`)
      const turn = turns.get(intentId)!
      if (!turn.dispatchId && time < Date.parse(turn.preparationExpiresAt ?? '')) {
        starts.push(intentId)
        turn.state = 'running'
        turn.dispatchId = `d-${intentId}`
      }
      return status(intentId)
    },
    cancelLeadTurn: async (_w: string, intentId: string) => {
      calls.push(`stop:${intentId}`)
      turns.get(intentId)!.state = 'cancelled'
      return status(intentId)
    },
  }
  return {
    calls,
    client,
    keys,
    starts,
    turns,
    now: () => time,
    pass: (ms: number) => void (time += ms),
    task: (id: string) => tasks.get(id)!,
    edit: (id: string, next: Partial<TaskSummary>) => write(id, tasks.get(id)!.version, next).task,
    list: () => [...tasks.values()].filter((task) => task.lifecycleState !== 'archived'),
    /** The person's own message in a conversation, answered. */
    chat: (channelId: string) =>
      void turns.set('person', {
        intentId: 'person',
        channelId,
        createdAt: iso(time),
        body: 'What is this?',
        state: 'completed',
        dispatchId: 'd-person',
      }),
    /** "Send again" in the conversation: the same words under a key of the chat's own. */
    resend: (intentId: string) =>
      void turns.set('resent', {
        ...turns.get(intentId)!,
        intentId: 'resent',
        createdAt: iso(time),
        state: 'running',
        dispatchId: 'd-resent',
      }),
    finish: (intentId: string, state = 'completed') =>
      void Object.assign(turns.get(intentId)!, { state, observedAt: iso(time) }),
  }
}
type Adea = ReturnType<typeof adea>
type Options = Parameters<typeof createTaskAgentRunner>[0]

let storage = new Map<string, string>()
const storageBefore = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
const open = new Set<() => void>()
beforeEach(() => {
  storage = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
    },
  })
})
afterEach(() => {
  for (const close of open) close()
  open.clear()
  if (storageBefore) Object.defineProperty(globalThis, 'localStorage', storageBefore)
  else Reflect.deleteProperty(globalThis, 'localStorage')
})

const breathe = async (rounds = 40) => {
  for (let index = 0; index < rounds; index += 1) await new Promise((done) => setTimeout(done, 0))
}

/** One window: `look` re-reads the board and lets the runner work until it waits. */
function openWindow(
  service: Adea,
  overrides: Partial<Omit<Options, 'client'>> & { client?: Record<string, unknown> } = {}
) {
  const [tasks, setTasks] = createSignal<readonly TaskSummary[]>(service.list())
  const [workspace, setWorkspace] = createSignal('w')
  let notes: ReadonlyMap<string, TaskRunNote> = new Map()
  // A poll waits until the next look, as a real one waits seconds.
  let polls: (() => void)[] = []
  const close = createRoot((stop) => {
    createTaskAgentRunner({
      confirmPayer: async () => true,
      enabled: () => true,
      workspaceId: workspace,
      tasks,
      lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
      refresh: () => {},
      sleep: () => new Promise((done) => void polls.push(done)),
      now: service.now,
      onNotes: (next) => (notes = next),
      ...overrides,
      client: { ...service.client, ...overrides.client } as never,
    })
    return stop
  })
  open.add(close)
  flush()
  return {
    close: () => {
      open.delete(close)
      close()
    },
    note: (id: string) => notes.get(id)?.text,
    switchTo: (workspaceId: string) => {
      setWorkspace(workspaceId)
      flush()
    },
    poll: async () => {
      const due = polls
      polls = []
      for (const wake of due) wake()
      await breathe()
    },
    look: async () => {
      setTasks([...service.list()])
      flush()
      await breathe()
    },
  }
}

describe('which queued tasks the runner may take', () => {
  test('a job Octy spun off is never run again as a task, until it has ended and is queued anew', () => {
    const job = (state: 'requested' | 'dispatched' | 'failed') =>
      makeTask({
        id: state,
        agentId: LEAD,
        job: { intentId: 'i', delegationId: 'd', role: 'reviewer', state },
      })
    expect(nextRunnableTask([job('requested'), job('dispatched')], LEAD)).toBeUndefined()
    expect(nextRunnableTask([job('failed')], LEAD)?.id).toBe('failed')
  })

  test('a task whose dependency was archived starts; one that waits on open work does not', async () => {
    const service = adea([
      makeTask({ id: 'done', lifecycleState: 'archived' }),
      makeTask({ id: 'old', lifecycleState: 'in_progress' }),
      makeTask({ id: 'waits', dependencyIds: ['old'], priority: 'urgent' }),
      makeTask({ id: 'next', dependencyIds: ['done'], archivedDependencyIds: ['done'] }),
    ])
    // The board's page ends before the oldest task.
    const list = service.list
    service.list = () => list().filter((task) => task.id !== 'old')
    const window = openWindow(service)
    await window.look()
    expect(service.task('next').lifecycleState).toBe('in_progress')
    expect(service.task('waits').lifecycleState).toBe('queued')
    expect(window.note('waits')).toBe('Waiting on “old”.')
  })

  test('a dependency the person cannot see holds the task, and its card says so', async () => {
    const service = adea([makeTask({ id: 't1', dependencyIds: ['hidden'] })])
    const window = openWindow(service)
    await window.look()
    service.pass(MINUTE)
    await window.look()
    expect(service.turns.size).toBe(0)
    expect(service.task('t1').lifecycleState).toBe('queued')
    expect(window.note('t1')).toBe('Waiting on a task you can’t see. Check its dependencies.')
    expect(service.calls).toEqual(['get:hidden'])
    service.edit('t1', { dependencyIds: [] })
    await window.look()
    expect(service.task('t1').lifecycleState).toBe('in_progress')
  })

  test('a task linked to its project’s chat runs in a conversation of its own', async () => {
    const service = adea([makeTask({ id: 't1', conversation: { channelId: 'project-chat' } })])
    const window = openWindow(service, {
      takesLeadTurns: (channelId) => channelId !== 'project-chat',
    })
    await window.look()
    expect(service.task('t1')).toMatchObject({
      conversation: { channelId: 'topic:task-run:t1' },
      lifecycleState: 'in_progress',
    })
    expect(service.turns.get('i1')?.channelId).toBe('topic:task-run:t1')
  })

  test('a task whose conversation was deleted starts in a new one', async () => {
    const service = adea([makeTask({ id: 't1', conversation: { channelId: 'deleted' } })])
    const send = service.client.createMessage
    const window = openWindow(service, {
      // The channel list never holds a deleted conversation.
      takesLeadTurns: () => undefined,
      client: {
        getChannel: async (_w: string, id: string) => ({
          channel: { id, lifecycleState: id === 'deleted' ? 'archived' : 'active' },
        }),
        createMessage: async (...args: Parameters<typeof send>) => {
          if (args[1] === 'deleted') throw new ApiClientError('gone', 404, 'not_found')
          return send(...args)
        },
      },
    })
    await window.look()
    expect(service.task('t1')).toMatchObject({
      conversation: { channelId: 'topic:task-run:t1:deleted' },
      lifecycleState: 'in_progress',
    })
  })

  test('a task whose conversation cannot be read stays with it', async () => {
    const service = adea([makeTask({ id: 't1', conversation: { channelId: 'someone-elses' } })])
    const window = openWindow(service, {
      takesLeadTurns: () => undefined,
      client: {
        getChannel: async () => {
          throw new ApiClientError('Channel unavailable', 404, 'channel_unavailable')
        },
      },
    })
    await window.look()
    expect(service.task('t1').conversation.channelId).toBe('someone-elses')
  })
})

describe('one task at a time', () => {
  test('a pass left over from another workspace does not let a second one start beside it', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const asked: ((confirmed: boolean) => void)[] = []
    const window = openWindow(service, {
      confirmPayer: () => new Promise((answer) => void asked.push(answer)),
    })
    await breathe()
    window.switchTo('w2')
    await breathe()
    expect(asked).toHaveLength(2)
    // The shell answers the first workspace's dialog as it closes it.
    asked[0]!(false)
    await breathe()
    service.pass(MINUTE)
    await window.look()
    expect(asked).toHaveLength(2)
  })

  test('a payer dialog closed by a workspace switch asks again on the way back', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const asked: ((confirmed: boolean) => void)[] = []
    const window = openWindow(service, {
      confirmPayer: () => new Promise((answer) => void asked.push(answer)),
    })
    await breathe()
    window.switchTo('w2')
    asked[0]!(false)
    await breathe()
    window.switchTo('w')
    asked[1]!(false)
    await breathe()
    expect(asked).toHaveLength(3)
    asked[2]!(true)
    await breathe()
    expect(service.starts).toEqual(['i1'])
  })
})

describe('a run that is in progress', () => {
  test('a refused start is retried later, not in a loop', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const window = openWindow(service, {
      client: {
        // The preparation is current, but the machine refuses the start for now.
        dispatchLeadTurn: async (_w: string, intentId: string) => {
          service.calls.push(`dispatch:${intentId}`)
          return { leadTurn: { ...service.turns.get(intentId)!, state: 'prepared' } }
        },
      },
    })
    await window.look()
    expect(service.task('t1').lifecycleState).toBe('in_progress')
    expect(service.calls.filter((call) => call === 'dispatch:i1').length).toBeLessThan(6)
    expect(window.note('t1')).toBe('Octy couldn’t start. Retrying shortly.')
  })

  test('one whose conversation is gone does not hold the other queued tasks', async () => {
    const service = adea([
      makeTask({ id: 't1', priority: 'urgent' }),
      makeTask({ id: 't2', priority: 'low' }),
    ])
    const window = openWindow(service)
    await window.look()
    expect(service.starts).toEqual(['i1'])
    service.turns.delete('i1')
    await window.poll()
    await window.look()
    expect(service.task('t2').lifecycleState).toBe('in_progress')
  })

  test('a start whose answer was lost is followed, though the board still shows it queued', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const stale = service.list()
    service.list = () => stale
    let lost = false
    const window = openWindow(service, {
      client: {
        startTask: async (...args: Parameters<typeof service.client.startTask>) => {
          const saved = await service.client.startTask(...args)
          if (lost) return saved
          lost = true
          throw new TypeError('Failed to fetch')
        },
      },
    })
    await window.look()
    expect(service.starts).toEqual([])
    service.pass(MINUTE)
    await window.look()
    expect(service.starts).toEqual(['i1'])
    expect(window.note('t1')).toBe('Octy is working.')
  })

  test('two windows follow one run to review, and neither card says it couldn’t start', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const first = openWindow(service)
    await first.look()
    const second = openWindow(service)
    await second.look()
    expect(service.starts).toEqual(['i1'])
    service.finish('i1')
    await Promise.all([first.poll(), second.poll()])
    expect(service.task('t1').lifecycleState).toBe('in_review')
    expect([first.note('t1'), second.note('t1')]).toEqual([undefined, undefined])
  })
})

describe('a turn that did not start in time', () => {
  test('a payer confirmed after the preparation ran out is asked for again, then the task runs', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const asked: { intentId: string; answer: (confirmed: boolean) => void }[] = []
    const window = openWindow(service, {
      confirmPayer: ({ intentId }) =>
        new Promise((answer) => void asked.push({ intentId, answer })),
    })
    await window.look()
    // The dialog stood open over lunch.
    service.pass(60 * MINUTE)
    asked[0]!.answer(true)
    await breathe()
    expect(service.task('t1').lifecycleState).toBe('queued')
    expect(asked.map(({ intentId }) => intentId)).toEqual(['i1', 'i2'])
    asked[1]!.answer(true)
    await breathe()
    expect(service.starts).toEqual(['i2'])
    expect(service.task('t1').lifecycleState).toBe('in_progress')
  })

  test('a task queued before a model was set up starts once there is one', async () => {
    const service = adea([makeTask({ id: 't1' })])
    let ready = false
    const window = openWindow(service, {
      modelSelections: async () =>
        ready ? { lead: { selectionRef: 'msel', selectionRevision: 1 } } : undefined,
      client: {
        prepareLeadTurn: async (w: string, intentId: string) =>
          ready
            ? service.client.prepareLeadTurn(w, intentId)
            : { leadTurn: { ...service.turns.get(intentId)!, state: 'blocked' } },
      },
    })
    for (let spent = 0; spent < 24 * 60; spent += 10) {
      await window.look()
      service.pass(10 * MINUTE)
    }
    // Asked again now and then, never once per look.
    expect(service.turns.size).toBeLessThan(10)
    expect(service.task('t1').lifecycleState).toBe('queued')
    ready = true
    // Within one wait between attempts, and the life of the last message.
    for (let spent = 0; spent <= 40; spent += 10) {
      await window.look()
      service.pass(10 * MINUTE)
    }
    expect(service.task('t1').lifecycleState).toBe('in_progress')
  })

  test('a claimed run whose preparation ran out while the app was closed starts anew', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const first = openWindow(service, {
      client: { dispatchLeadTurn: () => new Promise(() => {}) },
    })
    await first.look()
    expect(service.task('t1').lifecycleState).toBe('in_progress')
    first.close()
    service.pass(8 * 60 * MINUTE)
    const again = openWindow(service)
    await again.look()
    expect(service.starts).toEqual(['i2'])
    service.finish('i2')
    await again.poll()
    expect(service.task('t1').lifecycleState).toBe('in_review')
  })

  test('declined there, it waits on the person while the next task runs', async () => {
    const service = adea([
      makeTask({ id: 't1', priority: 'urgent' }),
      makeTask({ id: 't2', priority: 'low' }),
    ])
    const first = openWindow(service, {
      client: { dispatchLeadTurn: () => new Promise(() => {}) },
    })
    await first.look()
    first.close()
    service.pass(60 * MINUTE)
    const again = openWindow(service, { confirmPayer: async ({ task }) => task.id !== 't1' })
    await again.look()
    expect(service.task('t2').lifecycleState).toBe('in_progress')
    expect(service.starts).toEqual(['i3'])
    expect(again.note('t1')).toBe('Confirm the payer to start. Open its conversation.')
  })

  test('a task reworded after Not now is asked for with its new words', async () => {
    const service = adea([makeTask({ id: 't1', objective: 'Delete the old backups' })])
    let confirm = false
    const window = openWindow(service, { confirmPayer: async () => confirm })
    await window.look()
    expect(service.turns.size).toBe(1)
    service.edit('t1', { objective: 'Keep the old backups' })
    confirm = true
    service.pass(MINUTE)
    await window.look()
    expect(service.starts).toEqual(['i2'])
    expect(service.turns.get('i2')?.body).toContain('Keep the old backups')
  })
})

describe('why a task waits, on its card', () => {
  for (const [label, change] of [
    ['started by the person', { lifecycleState: 'in_progress' }],
    ['given to another agent', { agentId: 'someone-else' }],
  ] as const)
    test(`goes once the task is ${label}`, async () => {
      const service = adea([makeTask({ id: 't1' })])
      const window = openWindow(service, { confirmPayer: async () => false })
      await window.look()
      expect(window.note('t1')).toBe('Confirm the payer to start. Open its conversation.')
      service.edit('t1', change)
      await window.look()
      expect(window.note('t1')).toBeUndefined()
    })

  test('stays while the runner’s own claim moves the task', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const window = openWindow(service)
    await window.look()
    service.finish('i1', 'failed')
    await window.poll()
    await window.look()
    expect(window.note('t1')).toBe('Octy stopped. Open its conversation.')
  })
})

describe('no run without the person, and no message twice', () => {
  test('a new message Adea refuses is not sent again and again', async () => {
    const service = adea([makeTask({ id: 't1' })])
    let refuse = false
    let posts = 0
    openWindow(service, {
      confirmPayer: async () => {
        service.pass(10 * MINUTE)
        refuse = true
        return true
      },
      client: {
        createMessage: async (...args: Parameters<typeof service.client.createMessage>) => {
          posts += 1
          if (posts > 100) return new Promise(() => {})
          if (refuse) throw new ApiClientError('x', 409, 'agent_target_unavailable')
          return service.client.createMessage(...args)
        },
      },
    })
    await breathe()
    expect(posts).toBe(2)
  })

  test('keys that all hold other words end the pass', async () => {
    const service = adea([makeTask({ id: 't1' })])
    let posts = 0
    openWindow(service, {
      client: {
        createMessage: async () => {
          posts += 1
          if (posts > 100) return new Promise(() => {})
          throw new ApiClientError('x', 409, 'conversation_conflict')
        },
      },
    })
    await breathe()
    expect(posts).toBe(8)
  })

  test('a finished turn of the person’s own chat never stands in for the task’s', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const window = openWindow(service, { confirmPayer: async () => false })
    await window.look()
    service.chat('c-t1')
    service.pass(MINUTE)
    await window.look()
    expect(service.task('t1').lifecycleState).toBe('queued')
    window.close()
    // Another machine, which has no record of the message.
    storage.clear()
    const other = openWindow(service, { confirmPayer: async () => false })
    await other.look()
    expect(service.task('t1').lifecycleState).toBe('queued')
    expect([...service.turns.keys()]).toEqual(['i1', 'person'])
  })

  test('a claimed run is started anew, not finished by the person’s own chat', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const first = openWindow(service, {
      client: { dispatchLeadTurn: () => new Promise(() => {}) },
    })
    await first.look()
    first.close()
    service.chat('c-t1')
    service.pass(60 * MINUTE)
    const again = openWindow(service)
    await again.look()
    expect(service.starts).toEqual(['i3'])
    expect(service.task('t1').lifecycleState).toBe('in_progress')
  })

  for (const hosted of [true, false])
    test(`reopening with the dialog unanswered adds few messages (${hosted ? 'signed in' : 'signed out'})`, async () => {
      const service = adea([makeTask({ id: 't1' })], { hosted })
      const reopen = async () => {
        const window = openWindow(service, { confirmPayer: () => new Promise(() => {}) })
        await window.look()
        window.close()
      }
      await reopen()
      for (const messages of [2, 2, 2]) {
        service.pass(10 * MINUTE)
        await reopen()
        expect(service.turns.size).toBe(messages)
      }
      for (let spent = 0; spent < 24 * 60; spent += 10) {
        await reopen()
        service.pass(10 * MINUTE)
      }
      // Once sooner after a quit, then at most hourly.
      expect(service.turns.size).toBeLessThanOrEqual(26)
    })

  test('a check left by another machine is not asked about again after Not now', async () => {
    const service = adea([makeTask({ id: 't1', agentId: LEAD, lifecycleState: 'in_progress' })])
    const followUp = {
      id: 'f1',
      title: 'x',
      dueAt: iso(START),
      state: 'fired' as const,
      author: 'person' as const,
      createdAt: iso(START),
      firedAt: iso(START),
      intentId: 'i1',
    }
    await service.client.createMessage('w', 'c-t1', {
      idempotencyKey: 'task-follow-up:f1',
      bodyText: followUpPrompt(service.task('t1'), followUp),
    })
    service.edit('t1', { followUps: [followUp] })
    service.pass(2 * MINUTE)
    const asked: string[] = []
    const window = openWindow(service, {
      confirmPayer: async ({ intentId }) => {
        asked.push(intentId)
        return false
      },
    })
    for (let look = 0; look < 6; look += 1) {
      await window.look()
      service.pass(10 * MINUTE)
    }
    expect(asked).toEqual(['i1'])
    expect(service.turns.size).toBe(1)
  })

  test('a start refused because another window made it keeps that window’s run', async () => {
    const service = adea([makeTask({ id: 't1', agentId: LEAD })])
    const gate = Promise.withResolvers<void>()
    const late = openWindow(service, {
      client: {
        startTask: async (...args: Parameters<typeof service.client.startTask>) => {
          await gate.promise
          return service.client.startTask(...args)
        },
      },
    })
    await late.look()
    const first = openWindow(service)
    await first.look()
    gate.resolve()
    await breathe()
    expect(service.task('t1').lifecycleState).toBe('in_progress')
    expect(JSON.parse(storage.get('adea.task-runs.v1')!).w).toHaveLength(1)
  })

  for (const reopened of [false, true])
    test(`a turn the person sent again is taken, not run twice${reopened ? ', after a reopen' : ''}`, async () => {
      const service = adea([makeTask({ id: 't1' })])
      const asked: string[] = []
      let window = openWindow(service, { confirmPayer: async () => false })
      await window.look()
      service.pass(20 * MINUTE)
      service.resend('i1')
      if (reopened) {
        window.close()
        window = openWindow(service, {
          confirmPayer: async ({ intentId }) => {
            asked.push(intentId)
            return true
          },
        })
      }
      await window.look()
      expect(service.task('t1').lifecycleState).toBe('in_progress')
      service.finish('resent')
      await window.poll()
      expect(service.task('t1').lifecycleState).toBe('in_review')
      expect([asked, service.starts]).toEqual([[], []])
    })

  test('a task reopened over and over waits an hour at most', async () => {
    const service = adea([makeTask({ id: 't1' })])
    for (let opens = 0; opens < 40; opens += 1) {
      const window = openWindow(service, { confirmPayer: () => new Promise(() => {}) })
      await window.look()
      window.close()
      service.pass(60 * MINUTE)
    }
    const window = openWindow(service)
    await window.look()
    expect(service.task('t1').lifecycleState).toBe('in_progress')
  })

  test('a machine with no record gets past every key already used', async () => {
    const service = adea([makeTask({ id: 't1' })])
    for (let round = 1; round <= 10; round += 1)
      await service.client.createMessage('w', 'c-t1', {
        idempotencyKey: round === 1 ? 'task-run:t1' : `task-run:t1:${round}`,
        bodyText: `Task: older words ${round}`,
      })
    const window = openWindow(service)
    await window.look()
    service.pass(MINUTE)
    await window.look()
    expect(service.starts).toEqual(['i11'])
  })

  test('a task cancelled, reworded and queued again runs its new words', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const window = openWindow(service)
    await window.look()
    service.finish('i1')
    service.edit('t1', { lifecycleState: 'cancelled' })
    await window.poll()
    await window.look()
    service.edit('t1', { lifecycleState: 'queued', objective: 'Something new' })
    await window.look()
    expect(service.starts).toEqual(['i1', 'i2'])
    expect(service.task('t1').lifecycleState).toBe('in_progress')
  })

  test('a recorded turn that is gone is asked for again', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const first = openWindow(service, { confirmPayer: () => new Promise(() => {}) })
    await first.look()
    first.close()
    const gone = service.turns.get('i1')!
    service.turns.delete('i1')
    service.turns.set('other', { ...gone, intentId: 'other', body: 'Something else' })
    const window = openWindow(service)
    await window.look()
    expect(service.starts).toEqual(['i2'])
  })
})

/** Runs the task to its end in a window, cancels it meanwhile, and queues it again. */
const queueAgain = async (service: Adea, window: ReturnType<typeof openWindow>) => {
  await window.look()
  service.finish('i1')
  service.edit('t1', { lifecycleState: 'cancelled' })
  await window.poll()
  await window.look()
  service.pass(MINUTE)
  service.edit('t1', { lifecycleState: 'queued' })
}

describe('a task queued again after its turn ended', () => {
  test('runs again, with the payer asked again', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const asked: string[] = []
    const window = openWindow(service, {
      confirmPayer: async ({ intentId }) => Boolean(asked.push(intentId)),
    })
    await queueAgain(service, window)
    await window.look()
    expect([asked, service.starts]).toEqual([
      ['i1', 'i2'],
      ['i1', 'i2'],
    ])
    expect(service.task('t1').lifecycleState).toBe('in_progress')
    service.finish('i2')
    await window.poll()
    expect(service.task('t1').lifecycleState).toBe('in_review')
  })

  test('runs again on a machine that did not run it before', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const first = openWindow(service)
    await queueAgain(service, first)
    first.close()
    storage.clear()
    const window = openWindow(service)
    await window.look()
    expect(service.starts).toEqual(['i1', 'i2'])
    expect(service.task('t1').lifecycleState).toBe('in_progress')
  })

  test('a board that still shows the finished task queued asks for nothing', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const window = openWindow(service)
    const list = service.list
    const queued = list()
    await window.look()
    service.finish('i1')
    await window.poll()
    service.list = () => queued
    await window.look()
    expect(service.turns.size).toBe(1)
    expect(service.task('t1').lifecycleState).toBe('in_review')
  })

  test('a turn the person started while it stayed queued is taken once it has ended', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const first = openWindow(service, { confirmPayer: async () => false })
    await first.look()
    first.close()
    Object.assign(service.turns.get('i1')!, { dispatchId: 'd-i1' })
    service.pass(MINUTE)
    service.finish('i1')
    // The lead is assigned, which writes to the task, and the start after it does not land.
    const lost = openWindow(service, {
      client: {
        startTask: async () => {
          throw new TypeError('Failed to fetch')
        },
      },
    })
    service.pass(MINUTE)
    await lost.look()
    lost.close()
    const window = openWindow(service)
    await window.look()
    expect(service.turns.size).toBe(1)
    expect(service.task('t1').lifecycleState).toBe('in_review')
  })
})

describe('a turn found in the conversation', () => {
  test('of another task with the same words is not taken for this one', async () => {
    const service = adea(
      ['t1', 't2'].map((id) =>
        makeTask({
          id,
          title: 'Same',
          conversation: { channelId: 'c' },
          priority: id === 't1' ? 'high' : 'low',
        })
      )
    )
    const window = openWindow(service, { confirmPayer: async ({ task }) => task.id === 't2' })
    await window.look()
    await window.look()
    const [ran] = service.starts
    service.finish(ran!)
    await window.poll()
    for (let index = 0; index < 4; index += 1) {
      service.pass(11 * MINUTE)
      await window.look()
      await window.poll()
    }
    expect(service.task('t2').lifecycleState).toBe('in_review')
    expect(service.task('t1').lifecycleState).toBe('queued')
  })

  test('under a key already used is not another task’s either', async () => {
    const same = { title: 'Same', conversation: { channelId: 'c' } }
    const service = adea([
      makeTask({ id: 't1', ...same, lifecycleState: 'created' }),
      makeTask({ id: 't2', ...same }),
    ])
    const window = openWindow(service)
    await window.look()
    // Another machine asked for the first task under its key, and nothing here says so.
    service.keys.set('task-run:t1', 'elsewhere')
    service.finish('i1')
    await window.poll()
    service.edit('t1', { lifecycleState: 'queued' })
    await window.look()
    expect(service.starts).toEqual(['i1', 'i2'])
  })

  test('sent again while the payer dialog was open is the one run', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const window = openWindow(service, {
      confirmPayer: async ({ intentId }) => {
        service.pass(MINUTE)
        service.resend(intentId)
        return true
      },
    })
    await window.look()
    expect(service.starts).toEqual([])
    expect(service.task('t1').lifecycleState).toBe('in_progress')
    service.finish('resent')
    await window.poll()
    expect(service.task('t1').lifecycleState).toBe('in_review')
  })

  test('is taken up as soon as the conversation moves, not at the end of its wait', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const [sequence, setSequence] = createSignal(1)
    const window = openWindow(service, {
      confirmPayer: async () => false,
      conversationSequence: () => sequence(),
    })
    await window.look()
    for (let index = 0; index < 5; index += 1) {
      service.pass(11 * MINUTE)
      await window.look()
    }
    service.resend('i1')
    service.pass(1000)
    await window.look()
    expect(service.task('t1').lifecycleState).toBe('queued')
    setSequence(2)
    flush()
    await breathe()
    expect(service.task('t1').lifecycleState).toBe('in_progress')
    service.finish('resent')
    await window.poll()
    expect(service.task('t1').lifecycleState).toBe('in_review')
  })

  test('is looked for in one read while a declined task waits', async () => {
    const service = adea([makeTask({ id: 't1' })])
    let reads = 0
    const count =
      (read: keyof Adea['client']) =>
      (...args: never[]) => {
        reads += 1
        return (service.client[read] as (...args: never[]) => unknown)(...args)
      }
    const window = openWindow(service, {
      confirmPayer: async () => false,
      client: {
        getLeadTurnStatus: count('getLeadTurnStatus'),
        getChannelLeadTurns: count('getChannelLeadTurns'),
        listMessages: count('listMessages'),
        getTask: count('getTask'),
      },
    })
    await window.look()
    service.pass(11 * MINUTE)
    await window.look()
    reads = 0
    for (let index = 0; index < 5; index += 1) {
      service.pass(11 * MINUTE)
      await window.look()
    }
    expect(reads).toBe(5)
  })
})

describe('a turn the person ran from the conversation after Not now', () => {
  test.each(['a priority change', 'a claim whose assign answer was lost'])(
    'is not offered again after %s',
    async (write) => {
      const service = adea([makeTask({ id: 't1' })])
      const asked: string[] = []
      let lost = write !== 'a priority change'
      const window = openWindow(service, {
        confirmPayer: async ({ intentId }) => asked.push(intentId) > 1,
        client: {
          assignTask: async (...args: Parameters<Adea['client']['assignTask']>) => {
            const saved = await service.client.assignTask(...args)
            if (!lost) return saved
            lost = false
            throw new TypeError('Failed to fetch')
          },
        },
      })
      await window.look()
      service.turns.get('i1')!.dispatchId = 'd-i1'
      service.finish('i1')
      service.pass(MINUTE)
      if (!lost) service.edit('t1', { priority: 'high' })
      for (let index = 0; index < 4; index += 1) {
        await window.look()
        service.pass(2 * MINUTE)
      }
      expect(asked).toEqual(['i1'])
      expect(service.task('t1').lifecycleState).toBe('in_review')
    }
  )

  test('finishes a check another machine left', async () => {
    const service = adea([makeTask({ id: 't1', agentId: LEAD, lifecycleState: 'in_progress' })])
    const followUp = {
      id: 'f1',
      title: 'Look again',
      dueAt: iso(START),
      state: 'fired' as const,
      author: 'person' as const,
      createdAt: iso(START),
      firedAt: iso(START),
      intentId: 'i1',
    }
    await service.client.createMessage('w', 'c-t1', {
      idempotencyKey: 'task-follow-up:f1',
      bodyText: followUpPrompt(service.task('t1'), followUp),
    })
    service.edit('t1', { followUps: [followUp] })
    service.pass(2 * MINUTE)
    const window = openWindow(service, { confirmPayer: async () => false })
    await window.look()
    service.pass(20 * MINUTE)
    service.resend('i1')
    service.finish('resent')
    await window.look()
    expect(service.task('t1').lifecycleState).toBe('in_review')
  })
})

const hold = (state: BackgroundWorkHold['state']): BackgroundWorkHold => ({
  state,
  revision: 1,
  lead: true,
  finishing: 0,
})
/** A task claimed here whose turn never started, an hour later. */
const claimed = async () => {
  const service = adea([makeTask({ id: 't1' })])
  const first = openWindow(service, {
    client: { dispatchLeadTurn: () => new Promise(() => {}) },
  })
  await first.look()
  first.close()
  service.pass(60 * MINUTE)
  return service
}

describe('a claimed run whose preparation ran out, while Octy is paused', () => {
  test('starts only after the resume', async () => {
    const service = await claimed()
    let state: BackgroundWorkHold['state'] = 'paused'
    const asked: string[] = []
    const window = openWindow(service, {
      backgroundHold: () => async () => hold(state),
      confirmPayer: async ({ intentId }) => Boolean(asked.push(intentId)),
    })
    await window.look()
    expect([asked, service.starts, service.turns.size]).toEqual([[], [], 1])
    expect(window.note('t1')).toBe('Background work is paused. Resume to let Octy start it.')
    state = 'running'
    service.pass(MINUTE)
    await window.look()
    expect(service.starts).toEqual(['i2'])
  })

  test('paused while the payer dialog was open, it does not start either', async () => {
    const service = await claimed()
    let state: BackgroundWorkHold['state'] = 'running'
    const window = openWindow(service, {
      backgroundHold: () => async () => hold(state),
      confirmPayer: async () => {
        state = 'paused'
        return true
      },
    })
    for (let index = 0; index < 3; index += 1) {
      await window.look()
      service.pass(MINUTE)
    }
    expect(service.starts).toEqual([])
  })

  test.each(['person', 'agent'] as const)(
    'a check the %s set goes by who set it',
    async (author) => {
      const service = adea([
        makeTask({
          id: 't1',
          agentId: LEAD,
          lifecycleState: 'in_review',
          followUps: [
            {
              id: 'f1',
              title: 'Look again',
              dueAt: iso(START),
              state: 'scheduled',
              author,
              createdAt: iso(START),
            },
          ],
        }),
      ])
      const setTaskFollowUp = async (
        _w: string,
        id: string,
        { intentId }: { intentId: string }
      ) => {
        const [followUp] = service.task(id).followUps!
        const fired = {
          ...followUp!,
          state: 'fired' as const,
          firedAt: iso(service.now()),
          intentId,
        }
        return { task: service.edit(id, { lifecycleState: 'in_progress', followUps: [fired] }) }
      }
      const first = openWindow(service, {
        backgroundHold: () => async () => hold('running'),
        client: { setTaskFollowUp, dispatchLeadTurn: () => new Promise(() => {}) },
      })
      await first.look()
      first.close()
      expect(service.task('t1').lifecycleState).toBe('in_progress')
      service.pass(60 * MINUTE)
      const window = openWindow(service, { backgroundHold: () => async () => hold('paused') })
      await window.look()
      expect(service.starts).toEqual(author === 'person' ? ['i2'] : [])
    }
  )
})

const leftCheck = (author: 'person' | 'agent') =>
  adea([
    makeTask({
      id: 't1',
      agentId: LEAD,
      lifecycleState: 'in_progress',
      updatedAt: iso(START),
      followUps: [
        {
          id: 'f1',
          title: 'Look again',
          dueAt: iso(START),
          state: 'fired',
          author,
          createdAt: iso(START),
          firedAt: iso(START),
          intentId: 'i1',
        },
      ],
    }),
  ])
const askCheck = async (service: Adea) => {
  const task = service.task('t1')
  await service.client.createMessage('w', 'c-t1', {
    idempotencyKey: 'task-follow-up:f1',
    bodyText: followUpPrompt(task, task.followUps![0]!),
  })
  service.pass(2 * MINUTE)
}

describe('a check another machine fired and left, while Octy is paused', () => {
  test('waits for the resume when the agent set it', async () => {
    const service = leftCheck('agent')
    await askCheck(service)
    let state: BackgroundWorkHold['state'] = 'paused'
    const asked: string[] = []
    const window = openWindow(service, {
      backgroundHold: () => async () => hold(state),
      confirmPayer: async ({ intentId }) => Boolean(asked.push(intentId)),
    })
    await window.look()
    expect([asked, service.starts]).toEqual([[], []])
    expect(window.note('t1')).toBe('Background work is paused. Resume to let Octy start it.')
    state = 'running'
    service.pass(MINUTE)
    await window.look()
    expect(service.starts).toEqual(['i1'])
  })

  test('does not start when the pause came while the payer dialog was open', async () => {
    const service = leftCheck('agent')
    await askCheck(service)
    let state: BackgroundWorkHold['state'] = 'running'
    const window = openWindow(service, {
      backgroundHold: () => async () => hold(state),
      confirmPayer: async () => {
        state = 'paused'
        return true
      },
    })
    for (let index = 0; index < 3; index += 1) {
      await window.look()
      service.pass(MINUTE)
    }
    expect(service.starts).toEqual([])
  })

  test('goes ahead when the person set it', async () => {
    const service = leftCheck('person')
    await askCheck(service)
    const window = openWindow(service, { backgroundHold: () => async () => hold('paused') })
    await window.look()
    expect(service.starts).toEqual(['i1'])
  })

  test('is still taken to review when its turn has already ended', async () => {
    const service = leftCheck('agent')
    await askCheck(service)
    service.turns.get('i1')!.dispatchId = 'd-i1'
    service.finish('i1')
    const window = openWindow(service, { backgroundHold: () => async () => hold('paused') })
    await window.look()
    expect(service.task('t1').lifecycleState).toBe('in_review')
  })
})

describe('a yes starts the words the person was shown', () => {
  test('a task reworded while the payer dialog was open is asked about again', async () => {
    const service = adea([makeTask({ id: 't1', objective: 'Old words' })])
    const shown: (string | undefined)[] = []
    const window = openWindow(service, {
      confirmPayer: async ({ task }) => {
        if (shown.push(task.objective) === 1) service.edit('t1', { objective: 'New words' })
        return true
      },
    })
    await window.look()
    expect(shown).toEqual(['Old words', 'New words'])
    expect(service.starts).toEqual(['i2'])
    expect(service.turns.get('i2')!.body).toContain('New words')
  })

  test('a turn whose message says something else is not the one that starts', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const first = openWindow(service, { confirmPayer: () => new Promise(() => {}) })
    await first.look()
    first.close()
    service.turns.get('i1')!.body = 'Something else'
    const asked: string[] = []
    const window = openWindow(service, {
      confirmPayer: async ({ intentId }) => Boolean(asked.push(intentId)),
    })
    await window.look()
    expect([asked, service.starts]).toEqual([['i2'], ['i2']])
  })

  test('a fired check that names another turn starts its own words', async () => {
    const service = leftCheck('person')
    await service.client.createMessage('w', 'c-t1', {
      idempotencyKey: 'chat:1',
      bodyText: 'Something else',
    })
    service.pass(2 * MINUTE)
    const window = openWindow(service)
    await window.look()
    expect(service.starts).toEqual(['i2'])
    expect(service.turns.get('i2')!.body).toContain('Look again')
  })
})

test('a run is still found after a reload when the kept runs had been damaged', async () => {
  storage.set('adea.task-runs.v1', '{"w":[{"taskId":"t1"')
  const service = adea([makeTask({ id: 't1' })])
  const first = openWindow(service)
  await first.look()
  first.close()
  service.finish('i1')
  const second = openWindow(service)
  await second.look()
  await second.poll()
  expect(service.task('t1').lifecycleState).toBe('in_review')
})

test('a task whose run cannot be kept, on a full disk, stays queued and says why', async () => {
  const service = adea([makeTask({ id: 't1' })])
  const kept = globalThis.localStorage
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: kept.getItem,
      setItem: () => {
        throw new DOMException('full', 'QuotaExceededError')
      },
    },
  })
  const window = openWindow(service)
  await window.look()
  expect(service.task('t1').lifecycleState).toBe('queued')
  expect(service.starts).toEqual([])
})

const stops = (service: Adea) => service.calls.filter((call) => call.startsWith('stop:'))

describe('a task cancelled while its turn runs', () => {
  test('has its turn stopped once, and the next task starts', async () => {
    const service = adea([makeTask({ id: 't1' }), makeTask({ id: 't2' })])
    const window = openWindow(service)
    await window.look()
    service.edit('t1', { lifecycleState: 'cancelled' })
    await window.look()
    await window.poll()
    await window.poll()
    expect(stops(service)).toEqual(['stop:i1'])
    await window.look()
    expect(service.starts).toEqual(['i1', 'i2'])
  })

  test('elsewhere, while this window was closed, is stopped when it opens', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const first = openWindow(service)
    await first.look()
    first.close()
    service.edit('t1', { lifecycleState: 'cancelled' })
    await openWindow(service).look()
    expect(stops(service)).toEqual(['stop:i1'])
  })

  test('is stopped once its machine is back, also after a reload', async () => {
    const service = adea([makeTask({ id: 't1' })])
    let offline = true
    const client = {
      cancelLeadTurn: async (workspaceId: string, intentId: string) => {
        if (offline) throw new Error('offline')
        return service.client.cancelLeadTurn(workspaceId, intentId)
      },
    }
    const first = openWindow(service, { client })
    await first.look()
    service.edit('t1', { lifecycleState: 'cancelled' })
    await first.look()
    await first.poll()
    first.close()
    const second = openWindow(service, { client })
    await second.look()
    expect(stops(service)).toEqual([])
    offline = false
    service.pass(10 * MINUTE)
    await second.look()
    expect(stops(service)).toEqual(['stop:i1'])
    service.pass(10 * MINUTE)
    await second.look()
    expect(stops(service)).toEqual(['stop:i1'])
  })

  test('is left alone once the turn has ended', async () => {
    const service = adea([makeTask({ id: 't1' })])
    const window = openWindow(service)
    await window.look()
    service.finish('i1')
    service.edit('t1', { lifecycleState: 'cancelled' })
    await window.look()
    await window.poll()
    expect(stops(service)).toEqual([])
  })
})
