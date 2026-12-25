import { afterEach, describe, expect, jest, test } from 'bun:test'
import { ApiClientError, MachineNotConnectedError } from '@adea-ai/api-client'
import {
  applyTaskFollowUp,
  type AgentSummary,
  type TaskFollowUp,
  type TaskFollowUpCommand,
  type TaskSummary,
} from '@adea-ai/types'
import { createRoot, createSignal, flush } from 'solid-js'

import type { BackgroundWorkHold } from '../../src/platform'
import type { TaskRunNote } from '../../src/task-run-notes'
import {
  createTaskAgentRunner,
  unfinishedFollowUp,
  type TaskPayerRequest,
} from '../../src/task-agent-runner'

// One-off follow-ups on a task (adea#438) across machines and restarts, and under paused background
// work (adea#442). One Adea keeps the task, its messages and its turns, as the hosted service does:
// versioned writes, one message per key, one start per turn. Each host is a real runner with its
// own browser storage, so what a second host knows is only what Adea recorded.

const LEAD = 'lead-1'
const DUE = Date.parse('2026-12-20T03:30:00.000Z')
const MINUTE = 60_000
const on: BackgroundWorkHold = { state: 'running', revision: 0, lead: true, finishing: 0 }
const paused: BackgroundWorkHold = { state: 'paused', revision: 1, lead: true, finishing: 0 }

const check = (id: string, overrides: Partial<TaskFollowUp> = {}): TaskFollowUp => ({
  id,
  title: `Check ${id}`,
  dueAt: new Date(DUE).toISOString(),
  state: 'scheduled',
  author: 'person',
  createdAt: '2026-12-19T00:00:00.000Z',
  ...overrides,
})

const conflict = () => new ApiClientError('conflict', 409, 'task_conflict')

function adea(followUps: readonly TaskFollowUp[], overrides: Partial<TaskSummary> = {}) {
  let time = DUE
  let task: TaskSummary = {
    id: 't1',
    agentId: LEAD,
    artifactRefs: [],
    conversation: { channelId: 'c1' },
    createdAt: '2026-12-19T00:00:00.000Z',
    creator: { kind: 'user', userId: 'u' },
    dependencyIds: [],
    followUps,
    kind: 'feature',
    lifecycleState: 'in_review',
    objective: 'Back up the bot',
    priority: 'normal',
    title: 'Back up the bot',
    updatedAt: '2026-12-19T00:00:00.000Z',
    version: 1,
    workspaceId: 'w',
    ...overrides,
  }
  const messages = new Map<string, string>()
  const bodies = new Map<string, string>()
  const turns = new Map<string, { state: string; dispatchId?: string }>()
  const starts: string[] = []
  const write = (expected: number, next: Partial<TaskSummary>) => {
    if (expected !== task.version) throw conflict()
    task = {
      ...task,
      ...next,
      updatedAt: new Date(time).toISOString(),
      version: task.version + 1,
    }
    return { task }
  }
  const status = (intentId: string) => ({
    leadTurn: {
      attemptId: 'a',
      executionId: 'e',
      intentId,
      messageId: intentId,
      selectionRef: 's',
      selectionRevision: 1,
      ...turns.get(intentId)!,
    },
  })
  const client = {
    getTask: async () => ({ task }),
    createMessage: async (
      _w: string,
      _c: string,
      input: { bodyText: string; idempotencyKey: string }
    ) => {
      const kept = messages.get(input.idempotencyKey)
      if (kept) return { message: { id: kept }, leadTurn: { intentId: kept } }
      const intentId = `intent-${messages.size + 1}`
      messages.set(input.idempotencyKey, intentId)
      bodies.set(intentId, input.bodyText)
      turns.set(intentId, { state: 'prepared' })
      return { message: { id: intentId }, leadTurn: { intentId } }
    },
    getChannelLeadTurns: async () => ({ leadTurns: [] }),
    listMessages: async () => ({
      messages: [...bodies].map(([id, bodyText]) => ({ id, bodyText, createdAt: '' })),
    }),
    getLeadTurnStatus: async (_w: string, intentId: string) => status(intentId),
    getModelSelectionFunding: async () => ({ funding: { state: 'ready' } }),
    setTaskFollowUp: async (
      _w: string,
      _t: string,
      command: TaskFollowUpCommand,
      { expectedVersion }: { expectedVersion: number }
    ) => {
      if (expectedVersion !== task.version) throw conflict()
      const outcome = applyTaskFollowUp(task, command, {
        id: 'unused',
        now: new Date(time).toISOString(),
      })
      if (!outcome.ok) throw conflict()
      return write(expectedVersion, {
        followUps: outcome.followUps,
        lifecycleState: outcome.lifecycleState,
      })
    },
    dispatchLeadTurn: async (_w: string, intentId: string) => {
      if (!turns.get(intentId)?.dispatchId) {
        starts.push(intentId)
        turns.set(intentId, { state: 'completed', dispatchId: `d-${intentId}` })
      }
      return status(intentId)
    },
    reviewTask: async (_w: string, _t: string, command: { expectedVersion: number }) =>
      write(command.expectedVersion, { lifecycleState: 'in_review' }),
  }
  return {
    client,
    messages,
    starts,
    turns,
    task: () => task,
    /** A person's own write. */
    edit: (next: Partial<TaskSummary>) => write(task.version, next),
    now: () => time,
    pass: (ms: number) => {
      time += ms
    },
  }
}
type Adea = ReturnType<typeof adea>

const storageBefore = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
const running = new Set<() => void>()
afterEach(() => {
  for (const stop of running) stop()
  running.clear()
  jest.useRealTimers()
  if (storageBefore) Object.defineProperty(globalThis, 'localStorage', storageBefore)
  else Reflect.deleteProperty(globalThis, 'localStorage')
})

/** What one machine's browser keeps between launches. */
const browser = () => new Map<string, string>()

/**
 * One machine running the app, on its own `storage`. Hosts take turns, as the scenarios do: the
 * last one opened is the one whose storage the runner sees.
 */
function host(
  service: Adea,
  storage: Map<string, string>,
  options: {
    client?: Partial<Record<keyof Adea['client'], (...args: never[]) => Promise<unknown>>>
    hold?: () => BackgroundWorkHold
    now?: () => number
    userId?: string
    onNotes?: (notes: ReadonlyMap<string, TaskRunNote>) => void
    /** The board as the app has it: a write lands at once, and reading it again changes nothing. */
    cached?: boolean
    confirmPayer?: (request: TaskPayerRequest) => Promise<boolean>
  } = {}
) {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  })
  const [tasks, setTasks] = createSignal<readonly TaskSummary[]>([service.task()])
  const read = () => {
    setTasks([service.task()])
    flush()
  }
  let runner!: ReturnType<typeof createTaskAgentRunner>
  const dispose = createRoot((stop) => {
    runner = createTaskAgentRunner({
      client: { ...service.client, ...options.client } as never,
      confirmPayer: options.confirmPayer ?? (async () => true),
      enabled: () => true,
      workspaceId: () => 'w',
      tasks,
      lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
      ...(options.cached
        ? { refresh: () => {}, settle: () => read() }
        : { refresh: () => queueMicrotask(read) }),
      userId: () => options.userId,
      sleep: async () => {},
      now: options.now ?? service.now,
      ...(options.onNotes ? { onNotes: options.onNotes } : {}),
      ...(options.hold ? { backgroundHold: () => async () => options.hold!() } : {}),
    })
    return stop
  })
  flush()
  const quit = () => {
    running.delete(quit)
    dispose()
  }
  running.add(quit)
  return {
    note: () => runner.note('t1')?.text,
    quit,
    /** Lets the board be read again a few times, each pass settling. */
    settle: async () => {
      for (let round = 0; round < 4; round += 1) {
        for (let step = 0; step < 30; step += 1) await Promise.resolve()
        await new Promise((done) => setTimeout(done, 0))
        read()
      }
    },
  }
}

/** The machine that fires the check and stops before its turn starts. */
async function fireThenStop(service: Adea, storage: Map<string, string>) {
  const stopped = Promise.withResolvers<void>()
  const first = host(service, storage, {
    client: {
      dispatchLeadTurn: async () => {
        stopped.resolve()
        return new Promise(() => {})
      },
    },
  })
  await stopped.promise
  first.quit()
  expect(service.task()).toMatchObject({
    lifecycleState: 'in_progress',
    followUps: [{ state: 'fired', intentId: 'intent-1' }],
  })
  expect(service.starts).toEqual([])
}

describe('a follow-up whose machine stops between firing it and starting its turn', () => {
  test('another machine starts that same turn, once, and takes the task back to review', async () => {
    const service = adea([check('f1')])
    const storageA = browser()
    await fireThenStop(service, storageA)

    service.pass(2 * MINUTE)
    const second = host(service, browser())
    await second.settle()
    expect(service.starts).toEqual(['intent-1'])
    expect([...service.messages.keys()]).toEqual(['task-follow-up:f1'])
    expect(service.task().lifecycleState).toBe('in_review')
    second.quit()

    // The first machine comes back holding its own record of the run.
    const back = host(service, storageA)
    await back.settle()
    expect(service.starts).toEqual(['intent-1'])
    expect(service.messages.size).toBe(1)
    expect(service.task().version).toBe(3)
    expect(back.note()).toBeUndefined()
  })

  test('the same machine finishes it after a restart', async () => {
    const service = adea([check('f1')])
    const storage = browser()
    await fireThenStop(service, storage)
    const again = host(service, storage)
    await again.settle()
    expect(service.starts).toEqual(['intent-1'])
    expect(service.messages.size).toBe(1)
    expect(service.task().lifecycleState).toBe('in_review')
  })

  test('within the first minute it is left to the machine that fired it', async () => {
    const service = adea([check('f1')])
    await fireThenStop(service, browser())
    service.pass(MINUTE / 2)
    const second = host(service, browser())
    await second.settle()
    expect(service.starts).toEqual([])
    expect(service.task().lifecycleState).toBe('in_progress')
  })

  test('an answer that landed with nobody following is taken to review', async () => {
    const service = adea([check('f1')])
    await fireThenStop(service, browser())
    service.turns.set('intent-1', { state: 'completed', dispatchId: 'd-1' })
    service.pass(2 * MINUTE)
    const second = host(service, browser())
    await second.settle()
    expect(service.starts).toEqual([])
    expect(service.task().lifecycleState).toBe('in_review')
  })

  test('a turn still running is its own machine’s to follow', async () => {
    const service = adea([check('f1')])
    await fireThenStop(service, browser())
    service.turns.set('intent-1', { state: 'running', dispatchId: 'd-1' })
    service.pass(2 * MINUTE)
    let reads = 0
    const second = host(service, browser(), {
      client: {
        getLeadTurnStatus: async (...args: never[]) => {
          reads += 1
          return (service.client.getLeadTurnStatus as (...a: never[]) => Promise<unknown>)(...args)
        },
      },
    })
    await second.settle()
    expect(reads).toBe(1)
    expect(service.task().lifecycleState).toBe('in_progress')
    expect(second.note()).toBeUndefined()
  })

  test('a turn that failed is shown to the person and not started again', async () => {
    const service = adea([check('f1')])
    await fireThenStop(service, browser())
    service.turns.set('intent-1', { state: 'failed', dispatchId: 'd-1' })
    service.pass(2 * MINUTE)
    let reads = 0
    const second = host(service, browser(), {
      client: {
        getLeadTurnStatus: async (...args: never[]) => {
          reads += 1
          return (service.client.getLeadTurnStatus as (...a: never[]) => Promise<unknown>)(...args)
        },
      },
    })
    await second.settle()
    service.pass(10 * MINUTE)
    await second.settle()
    expect(reads).toBe(1)
    expect(second.note()).toBe('Octy stopped. Open its conversation.')
    expect(service.starts).toEqual([])
  })

  test('the person’s No at the payer gate leaves the turn unstarted, with why on the task', async () => {
    const service = adea([check('f1')])
    await fireThenStop(service, browser())
    service.pass(2 * MINUTE)
    let asked = 0
    const second = host(service, browser(), {
      confirmPayer: async () => {
        asked += 1
        return false
      },
    })
    await second.settle()
    service.pass(MINUTE)
    await second.settle()
    expect(asked).toBe(1)
    expect(service.starts).toEqual([])
    expect(second.note()).toBe('Confirm the payer to start. Open its conversation.')
  })

  test('an offline host defers it, saying so, and starts it once the host is back', async () => {
    const service = adea([check('f1')])
    await fireThenStop(service, browser())
    service.pass(2 * MINUTE)
    let online = false
    const second = host(service, browser(), {
      client: {
        dispatchLeadTurn: async (...args: never[]) => {
          if (!online) throw new MachineNotConnectedError()
          return (service.client.dispatchLeadTurn as (...a: never[]) => Promise<unknown>)(...args)
        },
      },
    })
    await second.settle()
    expect(second.note()).toBe('Waiting for your machine to connect.')
    expect(service.starts).toEqual([])
    online = true
    service.pass(MINUTE)
    await second.settle()
    expect(service.starts).toEqual(['intent-1'])
    expect(service.task().lifecycleState).toBe('in_review')
  })

  test('a due check looked at before the machine connected starts the moment it does', async () => {
    const service = adea([check('f1')])
    await fireThenStop(service, browser())
    service.pass(2 * MINUTE)
    let online = false
    const connected: ((workspaceId: string) => void)[] = []
    const second = host(service, browser(), {
      client: {
        onMachineLeadTurns: (listener: (workspaceId: string) => void) => {
          connected.push(listener)
          return () => undefined
        },
        dispatchLeadTurn: async (...args: never[]) => {
          if (!online) throw new MachineNotConnectedError()
          return (service.client.dispatchLeadTurn as (...a: never[]) => Promise<unknown>)(...args)
        },
      },
    })
    await second.settle()
    expect(second.note()).toBe('Waiting for your machine to connect.')
    online = true
    for (const tell of connected) tell('another-workspace')
    await second.settle()
    expect(service.starts).toEqual([])
    // No time passes: the connection itself starts it, not the next look at the board.
    for (const tell of connected) tell('w')
    await second.settle()
    expect(service.starts).toEqual(['intent-1'])
  })

  test('nothing starts for a person whose access was revoked', async () => {
    const service = adea([check('f1')])
    await fireThenStop(service, browser())
    service.pass(2 * MINUTE)
    const second = host(service, browser(), {
      client: {
        getLeadTurnStatus: async () => {
          throw new ApiClientError('forbidden', 403)
        },
      },
    })
    await second.settle()
    expect(service.starts).toEqual([])
    expect(second.note()).toBe('Sign in again so Octy can start.')
  })

  test('a task the person moved or edited after the fire is theirs', async () => {
    for (const change of [
      { lifecycleState: 'cancelled' as const },
      { title: 'Back up the bot weekly' },
    ]) {
      const service = adea([check('f1')])
      await fireThenStop(service, browser())
      service.pass(2 * MINUTE)
      service.edit(change)
      service.pass(2 * MINUTE)
      const second = host(service, browser())
      await second.settle()
      expect(service.starts).toEqual([])
      expect(service.task().version).toBe(3)
      second.quit()
    }
  })

  test('a fire with no turn on record is never guessed at', () => {
    const at = DUE + 10 * MINUTE
    const fired = (extra: Partial<TaskFollowUp>) =>
      adea([check('f1', { state: 'fired', firedAt: new Date(DUE).toISOString(), ...extra })], {
        lifecycleState: 'in_progress',
        updatedAt: new Date(DUE + 5).toISOString(),
      }).task()
    expect(unfinishedFollowUp([fired({})], LEAD, at)).toBeUndefined()
    expect(unfinishedFollowUp([fired({ intentId: 'i' })], LEAD, at)?.intentId).toBe('i')
    expect(unfinishedFollowUp([fired({ intentId: 'i' })], 'someone-else', at)).toBeUndefined()
  })
})

describe('a follow-up that came due while no machine was running', () => {
  test('fires once when a machine opens, however late, and records when', async () => {
    const service = adea([check('f1')])
    service.pass(9 * 60 * MINUTE)
    const late = host(service, browser())
    await late.settle()
    expect(service.starts).toEqual(['intent-1'])
    expect(service.task().followUps).toMatchObject([
      { state: 'fired', dueAt: '2026-12-20T03:30:00.000Z', firedAt: '2026-12-20T12:30:00.000Z' },
    ])
    expect(service.task().lifecycleState).toBe('in_review')
  })

  test('a check on a task nobody holds goes back to review too', async () => {
    const service = adea([check('f1')], { agentId: undefined })
    const only = host(service, browser())
    await only.settle()
    expect(service.starts).toEqual(['intent-1'])
    expect(service.task().lifecycleState).toBe('in_review')
  })
})

describe('follow-ups while background work is paused (adea#442)', () => {
  test('one the person set still fires', async () => {
    const service = adea([check('f1')])
    const only = host(service, browser(), { hold: () => paused })
    await only.settle()
    expect(service.starts).toEqual(['intent-1'])
  })

  test.each([
    ['another member set waits', 'editor', []],
    ['this person set still fires', 'owner', ['intent-1']],
  ] as const)('one %s', async (_label, scheduledByUserId, starts) => {
    const service = adea([check('f1', { scheduledByUserId })])
    const only = host(service, browser(), { hold: () => paused, userId: 'owner' })
    await only.settle()
    expect(service.starts).toEqual([...starts])
    expect(service.messages.size).toBe(starts.length)
  })

  test('one the agent proposed waits before any write, and starts after the resume', async () => {
    const service = adea([check('f1', { author: 'agent' })])
    let hold = paused
    const only = host(service, browser(), { hold: () => hold })
    await only.settle()
    expect(service.messages.size).toBe(0)
    expect(service.task()).toMatchObject({ version: 1, followUps: [{ state: 'scheduled' }] })
    expect(only.note()).toBe('Background work is paused. Resume to let Octy start it.')

    hold = { ...on, revision: 2 }
    service.pass(MINUTE)
    await only.settle()
    expect(service.starts).toEqual(['intent-1'])
    expect(service.task().lifecycleState).toBe('in_review')
  })

  test('all it held starts after the resume, not only what was next to be looked at', async () => {
    const later = new Date(DUE + 20_000).toISOString()
    const service = adea([
      check('f1', { author: 'agent' }),
      check('f2', { author: 'agent', dueAt: later }),
    ])
    let hold = paused
    const only = host(service, browser(), { hold: () => hold })
    await only.settle()
    // The second is held later, so its own next look is later too.
    service.pass(20_000)
    await only.settle()
    hold = { ...on, revision: 2 }
    service.pass(6_000)
    await only.settle()
    expect(service.starts).toEqual(['intent-1', 'intent-2'])
  })

  test('a pause that lands before the fire holds it: fired or held, never both', async () => {
    const service = adea([check('f1', { author: 'agent' })])
    const holds = [on, paused]
    const only = host(service, browser(), { hold: () => holds.shift() ?? paused })
    await only.settle()
    expect(service.starts).toEqual([])
    expect(service.task()).toMatchObject({
      lifecycleState: 'in_review',
      followUps: [{ state: 'scheduled' }],
    })
  })

  test('the agent’s held check does not hold the person’s on the same task', async () => {
    const service = adea([
      check('f-agent', { author: 'agent', dueAt: '2026-12-20T03:00:00.000Z' }),
      check('f-person'),
    ])
    const only = host(service, browser(), { hold: () => paused })
    await only.settle()
    expect([...service.messages.keys()]).toEqual(['task-follow-up:f-person'])
    expect(service.task().followUps).toMatchObject([{ state: 'scheduled' }, { state: 'fired' }])
  })
})

describe('when a due check starts', () => {
  test('a task renamed while the payer dialog was open is asked about again', async () => {
    const service = adea([check('f1')])
    const shown: string[] = []
    const only = host(service, browser(), {
      confirmPayer: async ({ task }) => {
        if (shown.push(task.title) === 1) service.edit({ title: 'Renamed' })
        return true
      },
    })
    await only.settle()
    expect(shown).toEqual(['Back up the bot', 'Renamed'])
    expect(service.starts).toEqual(['intent-2'])
  })

  test('at its time, not at the runner’s next look at the board', async () => {
    // On a fake clock that moves a millisecond at a time, so how late a check starts is exact.
    jest.useFakeTimers()
    const late: number[] = []
    for (let sample = 0; sample < 20; sample += 1) {
      const due = Date.now() + 60
      const service = adea([check('f1', { dueAt: new Date(due).toISOString() })])
      const fired: number[] = []
      const machine = host(service, browser(), {
        now: Date.now,
        client: {
          setTaskFollowUp: async (...args: never[]) => {
            fired.push(Date.now())
            return (service.client.setTaskFollowUp as (...a: never[]) => Promise<unknown>)(...args)
          },
        },
      })
      for (let ms = 0; ms < 2_000 && fired.length === 0; ms += 1)
        await jest.advanceTimersByTimeAsync(1)
      expect(fired).not.toEqual([])
      const at = fired[0]!
      expect(at).toBeGreaterThanOrEqual(due)
      late.push(at - due)
      machine.quit()
    }
    // Due time to admission on an online idle machine: 95% within 5 s (adea#438); here, without
    // Adea's own answers in the way, well inside one.
    expect(late.toSorted((a, b) => a - b)[18]!).toBeLessThan(1_000)
  })

  test('a check that came due during another’s run starts as that run ends', async () => {
    jest.useFakeTimers()
    const dueAt = new Date(Date.now() - 1_000).toISOString()
    const service = adea([check('f1', { dueAt }), check('f2', { dueAt })])
    host(service, browser(), { now: Date.now, cached: true })
    for (let ms = 0; ms < 1_000; ms += 1) await jest.advanceTimersByTimeAsync(1)
    expect(service.starts).toEqual(['intent-1', 'intent-2'])
  })

  test('the person’s own check starts on time behind one that paused work holds', async () => {
    jest.useFakeTimers()
    // Held just before it, and held at the very same time.
    for (const apart of [30, 0]) {
      const due = Date.now() + 60
      const service = adea([
        check('f-agent', { author: 'agent', dueAt: new Date(due).toISOString() }),
        check('f-person', { dueAt: new Date(due + apart).toISOString() }),
      ])
      const fired: number[] = []
      const machine = host(service, browser(), {
        now: Date.now,
        hold: () => paused,
        client: {
          setTaskFollowUp: async (...args: never[]) => {
            fired.push(Date.now())
            return (service.client.setTaskFollowUp as (...a: never[]) => Promise<unknown>)(...args)
          },
        },
      })
      for (let ms = 0; ms < 2_000 && fired.length === 0; ms += 1)
        await jest.advanceTimersByTimeAsync(1)
      expect([...service.messages.keys()]).toEqual(['task-follow-up:f-person'])
      expect(fired[0]! - due - apart).toBeLessThan(1_000)
      machine.quit()
    }
  })

  test('why it cannot start reaches the rest of the window, and goes with the runner', async () => {
    let said: ReadonlyMap<string, TaskRunNote> = new Map()
    const service = adea([check('f1')])
    const machine = host(service, browser(), {
      onNotes: (notes) => (said = notes),
      client: {
        createMessage: async () => {
          throw new MachineNotConnectedError()
        },
      },
    })
    await machine.settle()
    expect(said.get('t1')).toEqual({
      tone: 'blocked',
      text: 'Waiting for your machine to connect.',
    })
    machine.quit()
    expect(said.size).toBe(0)
  })
})
