import { describe, expect, test } from 'bun:test'
import { ApiClientError, MachineNotConnectedError } from '@adea-ai/api-client'
import type { TaskRunNote } from '../../src/task-run-notes'
import type { AgentSummary, TaskSummary } from '@adea-ai/types'
import { createRoot, createSignal, flush } from 'solid-js'

import {
  createTaskAgentRunner,
  followUpPrompt,
  nextDueFollowUp,
  nextRunnableTask,
  taskPrompt,
  taskRunBlockedCopy,
  taskRunHeldCopy,
  TASK_RETRY_MAX_MS,
  TASK_RUN_PAYER_COPY,
  type TaskPayerRequest,
} from '../../src/task-agent-runner'
import type { BackgroundWorkHold } from '../../src/platform'
import { taskWriteFailureCopy } from '../../src/task-presentation'

const LEAD = 'lead-1'
const task = (overrides: Partial<TaskSummary> & Pick<TaskSummary, 'id'>): TaskSummary => ({
  artifactRefs: [],
  conversation: {},
  createdAt: '2026-11-25T00:00:00.000Z',
  creator: { kind: 'user', userId: 'u' },
  dependencyIds: [],
  kind: 'feature',
  lifecycleState: 'queued',
  objective: 'Do it',
  priority: 'normal',
  title: overrides.id,
  updatedAt: '2026-11-25T00:00:00.000Z',
  version: 1,
  workspaceId: 'w',
  ...overrides,
})

describe('which task the lead takes next', () => {
  test('the most urgent queued task that is the lead’s or nobody’s, with its dependencies done', () => {
    const tasks = [
      task({ id: 'planned', lifecycleState: 'created', priority: 'urgent' }),
      task({ id: 'other-agent', agentId: 'someone-else', priority: 'urgent' }),
      task({ id: 'blocked', priority: 'urgent', dependencyIds: ['open'] }),
      task({ id: 'open', lifecycleState: 'in_progress' }),
      task({ id: 'normal-old', createdAt: '2026-11-24T00:00:00.000Z' }),
      task({ id: 'high', priority: 'high', agentId: LEAD }),
    ]
    expect(nextRunnableTask(tasks, LEAD)?.id).toBe('high')
    expect(nextRunnableTask(tasks, LEAD, new Set(['high']))?.id).toBe('normal-old')
    expect(nextRunnableTask([task({ id: 'done', lifecycleState: 'completed' })], LEAD)).toBe(
      undefined
    )
  })

  test('never a task or a check whose words did not open on this device', () => {
    const placeholder = { title: 'Private task', unopened: true as const }
    expect(nextRunnableTask([task({ id: 'sealed', ...placeholder })], LEAD)).toBeUndefined()
    const checked = {
      id: 'checked',
      lifecycleState: 'in_review' as const,
      followUps: [
        {
          id: 'f',
          title: 'Look again',
          dueAt: '2026-11-25T00:00:00.000Z',
          state: 'scheduled' as const,
          scheduledByUserId: 'u',
          createdAt: '2026-11-25T00:00:00.000Z',
        },
      ],
    }
    const at = Date.parse('2026-11-26T00:00:00.000Z')
    expect(nextDueFollowUp([task(checked)], LEAD, at)?.task.id).toBe('checked')
    expect(nextDueFollowUp([task({ ...checked, ...placeholder })], LEAD, at)).toBeUndefined()
  })

  test('the prompt says what to do once, and asks how to check it', () => {
    expect(taskPrompt(task({ id: 'Fix login', objective: 'Fix login' }))).toBe(
      'Task: Fix login\n\nWork on this task. When you are done, say what you changed and how to check it.'
    )
    expect(taskPrompt(task({ id: 'Fix login', objective: 'Sign-in works again.' }))).toContain(
      'Task: Fix login\n\nSign-in works again.\n\n'
    )
  })

  test('a blocked start says what it waits for', () => {
    expect(taskRunBlockedCopy(new MachineNotConnectedError())).toBe(
      'Waiting for your machine to connect.'
    )
    expect(taskRunBlockedCopy(new ApiClientError('x', 503, 'local_agent_unavailable'))).toBe(
      'Waiting for the Pi host to start.'
    )
    expect(taskRunBlockedCopy(new ApiClientError('x', 401))).toBe(
      'Sign in again so Octy can start.'
    )
  })

  test('a failed task write names its cause, never the fields for a sign-in', () => {
    expect(taskWriteFailureCopy(new ApiClientError('x', 401), 'create')).toBe(
      'Your session ended. Sign in again, then retry.'
    )
    expect(taskWriteFailureCopy(new Error('x'), 'create')).toBe(
      'Couldn’t create the task. Try again.'
    )
  })

  test('a create refused for the workspace says so, not just "try again"', () => {
    // Adea answers 404 for a workspace it does not hold (a Home that lives only on this Mac).
    expect(
      taskWriteFailureCopy(new ApiClientError('x', 404, 'workspace_unavailable'), 'create')
    ).toBe('This workspace isn’t available. Reload, then retry.')
    // The fetch never got an answer.
    expect(taskWriteFailureCopy(new TypeError('Failed to fetch'), 'create')).toBe(
      'ADEA is unreachable. Try again shortly.'
    )
    // This Mac's own task board did not answer through the shell bridge.
    expect(taskWriteFailureCopy(new Error('local_agent_unavailable'), 'create')).toBe(
      'This computer’s task board isn’t responding. Restart ADEA.'
    )
    expect(taskWriteFailureCopy(new ApiClientError('x', 428), 'save')).toBe(
      'Something changed. Try again.'
    )
  })
})

describe('the task runner', () => {
  test('resumes a completed run after missing lead data and a failed review write', async () => {
    const calls: string[] = []
    let current = task({ id: 't1' })
    let turnState = 'blocked'
    let loseLead = true
    const [lead, setLead] = createSignal<AgentSummary | undefined>({
      id: LEAD,
      isWorkspaceLead: true,
    } as AgentSummary)
    const leadMissing = Promise.withResolvers<void>()
    const reviewFailed = Promise.withResolvers<void>()
    const stored = new Map<string, string>()
    const storageBefore = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value),
      },
    })
    let intentDuringReview: string | undefined
    let attempts = 0
    const storedIntent = () => JSON.parse(stored.get('adea.task-runs.v1') ?? '{}').w?.[0]?.intentId
    const save = (next: Partial<TaskSummary>) => {
      current = { ...current, ...next, version: current.version + 1 }
      return { task: current }
    }
    const client = {
      getTask: async () => {
        if (loseLead && turnState === 'completed') {
          loseLead = false
          setLead(undefined)
          leadMissing.resolve()
        }
        return { task: current }
      },
      createDirectAgentTopic: async (_w: string, input: { idempotencyKey: string }) => {
        calls.push(`topic:${input.idempotencyKey}`)
        return { channel: { id: 'c1' } }
      },
      setTaskConversationReferences: async (_w: string, _t: string, ref: { channelId: string }) => {
        calls.push(`conversation:${ref.channelId}`)
        return save({ conversation: ref })
      },
      createMessage: async (_w: string, channelId: string, input: { leadTurn?: true }) => {
        calls.push(`message:${channelId}:${input.leadTurn}`)
        return { message: { id: 'm1' }, leadTurn: { intentId: 'i1' } }
      },
      getChannelLeadTurns: async () => ({ leadTurns: [] }),
      getLeadTurnStatus: async () => ({ leadTurn: { state: turnState } }),
      prepareLeadTurn: async () => {
        calls.push('prepare')
        turnState = 'prepared'
        return {
          leadTurn: {
            state: 'prepared',
            executionId: 'e',
            attemptId: 'a',
            selectionRef: 's',
            selectionRevision: 1,
          },
        }
      },
      getModelSelectionFunding: async () => ({ funding: { state: 'ready' } }),
      dispatchLeadTurn: async () => {
        calls.push('dispatch')
        turnState = 'running'
        return { leadTurn: { state: 'running', dispatchId: 'd' } }
      },
      startTask: async () => {
        calls.push('start')
        return save({ lifecycleState: 'in_progress' })
      },
      assignTask: async (_w: string, _t: string, agentId: string) => {
        calls.push(`assign:${agentId}`)
        return save({ agentId })
      },
      reviewTask: async () => {
        calls.push('review')
        intentDuringReview = storedIntent()
        if (++attempts === 1) {
          reviewFailed.resolve()
          throw new Error('temporary review write failure')
        }
        return save({ lifecycleState: 'in_review' })
      },
    }
    let polls = 0
    const settled = Promise.withResolvers<void>()
    const mount = () =>
      createRoot((stop) => {
        const [tasks] = createSignal<readonly TaskSummary[]>([current])
        createTaskAgentRunner({
          client: client as never,
          // The person confirms the payer whenever the gate asks.
          confirmPayer: async () => true,
          enabled: () => true,
          workspaceId: () => 'w',
          tasks,
          lead,
          refresh: () => {
            if (current.lifecycleState === 'in_review') settled.resolve()
          },
          // Each poll lets the turn run a little; the third finishes it.
          sleep: async () => {
            polls += 1
            if (polls === 2) turnState = 'completed'
          },
        })
        return stop
      })
    let dispose = mount()
    flush()
    try {
      await leadMissing.promise
      await Bun.sleep(0)
      expect(storedIntent()).toBe('i1')
      expect(attempts).toBe(0)
      dispose()
      setLead({ id: LEAD, isWorkspaceLead: true } as AgentSummary)
      dispose = mount()
      flush()
      await reviewFailed.promise
      await Bun.sleep(0)
      expect(storedIntent()).toBe('i1')
      expect(current.lifecycleState).toBe('in_progress')
      dispose()
      dispose = mount()
      flush()
      await settled.promise
    } finally {
      dispose()
      if (storageBefore) Object.defineProperty(globalThis, 'localStorage', storageBefore)
      else Reflect.deleteProperty(globalThis, 'localStorage')
    }
    expect(intentDuringReview).toBe('i1')
    expect(JSON.parse(stored.get('adea.task-runs.v1') ?? '{}').w).toEqual([])
    expect(calls).toEqual([
      'topic:task-run:t1',
      'conversation:c1',
      'message:c1:true',
      'prepare',
      `assign:${LEAD}`,
      'start',
      'dispatch',
      'review',
      'review',
    ])
    expect(current.lifecycleState).toBe('in_review')
  })

  for (const [label, change] of [
    ['cancelled', { lifecycleState: 'cancelled' }],
    ['reassigned', { agentId: 'someone-else' }],
  ] as const) {
    test(`never dispatches a task ${label} while its turn was being prepared`, async () => {
      let current = task({ id: `t-${label}`, conversation: { channelId: 'c3' } })
      const calls: string[] = []
      const checked = Promise.withResolvers<void>()
      let reads = 0
      const client = {
        // The first read is the claim, after prepare and funding: the person changed it by then.
        getTask: async () => {
          reads += 1
          queueMicrotask(() => checked.resolve())
          return { task: current }
        },
        createMessage: async () => ({ message: { id: 'm3' }, leadTurn: { intentId: 'i3' } }),
        getChannelLeadTurns: async () => ({ leadTurns: [] }),
        getLeadTurnStatus: async () => ({ leadTurn: { state: 'blocked' } }),
        prepareLeadTurn: async () => {
          calls.push('prepare')
          current = { ...current, ...change, version: current.version + 1 }
          return {
            leadTurn: {
              state: 'prepared',
              executionId: 'e',
              attemptId: 'a',
              selectionRef: 's',
              selectionRevision: 1,
            },
          }
        },
        getModelSelectionFunding: async () => ({ funding: { state: 'ready' } }),
        dispatchLeadTurn: async () => {
          calls.push('dispatch')
          return { leadTurn: { state: 'running', dispatchId: 'd' } }
        },
        startTask: async () => {
          calls.push('start')
          return { task: current }
        },
        assignTask: async () => {
          calls.push('assign')
          return { task: current }
        },
      }
      const dispose = createRoot((stop) => {
        createTaskAgentRunner({
          client: client as never,
          // The person confirms the payer whenever the gate asks.
          confirmPayer: async () => true,
          enabled: () => true,
          workspaceId: () => 'w',
          tasks: () => [task({ id: `t-${label}`, conversation: { channelId: 'c3' } })],
          lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
          refresh: () => {},
        })
        return stop
      })
      flush()
      await checked.promise
      await Bun.sleep(0)
      dispose()
      expect(reads).toBe(1)
      expect(calls).toEqual(['prepare'])
    })
  }

  // The start's request reaches the store, the transition lands, and the response is lost; or it
  // never lands and a person starts the task by hand. Only the first is the runner's to run.
  for (const [label, lost] of [
    ['resumes the same turn when the start lands but its response is lost', 'landed'],
    ['never runs a task a person started after the runner’s start was lost', 'manual'],
  ] as const) {
    test(label, async () => {
      const calls: string[] = []
      let current = task({ id: `t4-${lost}`, conversation: { channelId: 'c4' } })
      let turn: { state: string; dispatchId?: string } = { state: 'blocked' }
      const stored = new Map<string, string>()
      const storageBefore = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: {
          getItem: (key: string) => stored.get(key) ?? null,
          setItem: (key: string, value: string) => stored.set(key, value),
        },
      })
      const runs = () => JSON.parse(stored.get('adea.task-runs.v1') ?? '{}').w ?? []
      const save = (next: Partial<TaskSummary>) => {
        current = { ...current, ...next, version: current.version + 1 }
        return { task: current }
      }
      // The store's receipts: a replayed key answers as it did; any other stale start conflicts.
      const receipts = new Map<string, TaskSummary>()
      const startLost = Promise.withResolvers<void>()
      const resumed = Promise.withResolvers<void>()
      const client = {
        getTask: async () => ({ task: current }),
        createMessage: async () => ({ message: { id: 'm4' }, leadTurn: { intentId: 'i4' } }),
        getChannelLeadTurns: async () => ({ leadTurns: [] }),
        getLeadTurnStatus: async () => ({ leadTurn: turn }),
        prepareLeadTurn: async () => {
          calls.push('prepare')
          turn = { state: 'prepared' }
          return {
            leadTurn: {
              state: 'prepared',
              executionId: 'e',
              attemptId: 'a',
              selectionRef: 's',
              selectionRevision: 1,
            },
          }
        },
        getModelSelectionFunding: async () => ({ funding: { state: 'ready' } }),
        assignTask: async (_w: string, _t: string, agentId: string) => {
          calls.push('assign')
          return save({ agentId })
        },
        startTask: async (
          _w: string,
          _t: string,
          cmd: { idempotencyKey: string; expectedVersion: number }
        ) => {
          calls.push('start')
          const replay = receipts.get(cmd.idempotencyKey)
          if (replay) {
            queueMicrotask(() => resumed.resolve())
            return { task: replay }
          }
          if (cmd.expectedVersion !== current.version) {
            queueMicrotask(() => resumed.resolve())
            throw new ApiClientError('x', 409, 'version_conflict')
          }
          if (lost === 'landed')
            receipts.set(cmd.idempotencyKey, save({ lifecycleState: 'in_progress' }).task)
          queueMicrotask(() => startLost.resolve())
          throw new Error('connection reset')
        },
        dispatchLeadTurn: async () => {
          calls.push('dispatch')
          turn = { state: 'completed', dispatchId: 'd' }
          return { leadTurn: { state: 'running', dispatchId: 'd' } }
        },
        reviewTask: async () => {
          calls.push('review')
          return save({ lifecycleState: 'in_review' })
        },
      }
      const mount = () =>
        createRoot((stop) => {
          const [tasks] = createSignal<readonly TaskSummary[]>([current])
          createTaskAgentRunner({
            client: client as never,
            // The person confirms the payer whenever the gate asks.
            confirmPayer: async () => true,
            enabled: () => true,
            workspaceId: () => 'w',
            tasks,
            lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
            refresh: () => {},
            sleep: async () => {},
          })
          return stop
        })
      let dispose = mount()
      flush()
      try {
        await startLost.promise
        await Bun.sleep(0)
        expect(runs()[0]?.start?.idempotencyKey).toStartWith('start:')
        dispose()
        // A person starts the task by hand: the same state a landed start would leave.
        if (lost === 'manual') save({ lifecycleState: 'in_progress' })
        expect(current).toMatchObject({ lifecycleState: 'in_progress', agentId: LEAD })
        dispose = mount()
        flush()
        await resumed.promise
        for (let i = 0; i < 5; i += 1) await Bun.sleep(0)
      } finally {
        dispose()
        if (storageBefore) Object.defineProperty(globalThis, 'localStorage', storageBefore)
        else Reflect.deleteProperty(globalThis, 'localStorage')
      }
      expect(runs()).toEqual([])
      if (lost === 'landed') {
        expect(calls).toEqual(['prepare', 'assign', 'start', 'start', 'dispatch', 'review'])
        expect(current.lifecycleState).toBe('in_review')
      } else {
        expect(calls).toEqual(['prepare', 'assign', 'start', 'start'])
        expect(current.lifecycleState).toBe('in_progress')
      }
    })
  }

  for (const review of [true, false]) {
    test(`moves a finished run to ${review ? 'In review' : 'Done'} when review is ${review ? 'on' : 'off'}`, async () => {
      let current = task({ id: `t5-${review}`, conversation: { channelId: 'c5' } })
      let turn: { state: string; dispatchId?: string } = { state: 'blocked' }
      const calls: string[] = []
      const save = (next: Partial<TaskSummary>) => {
        current = { ...current, ...next, version: current.version + 1 }
        return { task: current }
      }
      const finished = Promise.withResolvers<void>()
      const client = {
        getTask: async () => ({ task: current }),
        createMessage: async () => ({ message: { id: 'm5' }, leadTurn: { intentId: 'i5' } }),
        getChannelLeadTurns: async () => ({ leadTurns: [] }),
        getLeadTurnStatus: async () => ({ leadTurn: turn }),
        prepareLeadTurn: async () => {
          turn = { state: 'prepared' }
          return {
            leadTurn: {
              state: 'prepared',
              executionId: 'e',
              attemptId: 'a',
              selectionRef: 's',
              selectionRevision: 1,
            },
          }
        },
        getModelSelectionFunding: async () => ({ funding: { state: 'ready' } }),
        assignTask: async (_w: string, _t: string, agentId: string) => save({ agentId }),
        startTask: async (_w: string, _t: string, cmd: { expectedVersion: number }) => {
          calls.push(`start@${cmd.expectedVersion}`)
          return save({ lifecycleState: 'in_progress' })
        },
        dispatchLeadTurn: async () => {
          turn = { state: 'completed', dispatchId: 'd' }
          return { leadTurn: turn }
        },
        reviewTask: async (_w: string, _t: string, cmd: { expectedVersion: number }) => {
          calls.push(`review@${cmd.expectedVersion}`)
          return save({ lifecycleState: 'in_review' })
        },
        completeTask: async (_w: string, _t: string, cmd: { expectedVersion: number }) => {
          calls.push(`complete@${cmd.expectedVersion}`)
          return save({ lifecycleState: 'completed' })
        },
      }
      const dispose = createRoot((stop) => {
        createTaskAgentRunner({
          client: client as never,
          // The person confirms the payer whenever the gate asks.
          confirmPayer: async () => true,
          enabled: () => true,
          workspaceId: () => 'w',
          tasks: () => [current],
          lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
          review: () => review,
          refresh: () => {
            if (current.lifecycleState !== 'in_progress') finished.resolve()
          },
          sleep: async () => {},
        })
        return stop
      })
      flush()
      await finished.promise
      dispose()
      expect(calls).toEqual(['start@2', review ? 'review@3' : 'complete@3'])
      expect(current.lifecycleState).toBe(review ? 'in_review' : 'completed')
    })
  }

  test('a long title opens its conversation with a title the conversation takes', async () => {
    const words = 'Compare the three release checklists and say which steps differ '
      .repeat(3)
      .trim()
    const opened = Promise.withResolvers<string>()
    const client = {
      getTask: async () => ({ task: task({ id: 't7', title: words }) }),
      createDirectAgentTopic: async (_w: string, input: { title: string }) => {
        opened.resolve(input.title)
        throw new Error('enough')
      },
    }
    const dispose = createRoot((stop) => {
      createTaskAgentRunner({
        client: client as never,
        confirmPayer: async () => true,
        enabled: () => true,
        workspaceId: () => 'w',
        tasks: () => [task({ id: 't7', title: words })],
        lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
        refresh: () => undefined,
      })
      return stop
    })
    try {
      flush()
      const title = await opened.promise
      expect(words.length).toBeGreaterThan(120)
      expect(title.length).toBeLessThanOrEqual(120)
      expect(title.endsWith('…')).toBe(true)
      expect(words.startsWith(title.slice(0, -1))).toBe(true)
    } finally {
      dispose()
    }
  })

  test('a task whose words stop opening after the list was read is not asked with its placeholder', async () => {
    const calls: string[] = []
    const read = Promise.withResolvers<void>()
    const client = {
      getTask: async () => {
        read.resolve()
        return { task: task({ id: 't13', title: 'Private task', unopened: true }) }
      },
      createDirectAgentTopic: async () => {
        calls.push('topic')
        return { channel: { id: 'c13' } }
      },
      createMessage: async () => {
        calls.push('message')
        throw new Error('enough')
      },
    }
    const dispose = createRoot((stop) => {
      createTaskAgentRunner({
        client: client as never,
        confirmPayer: async () => true,
        enabled: () => true,
        workspaceId: () => 'w',
        tasks: () => [task({ id: 't13' })],
        lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
        refresh: () => undefined,
      })
      return stop
    })
    try {
      flush()
      await read.promise
      await Bun.sleep(0)
      expect(calls).toEqual([])
    } finally {
      dispose()
    }
  })

  test('the conversation a task gets is announced once the task holds it', async () => {
    const calls: string[] = []
    const announced = Promise.withResolvers<void>()
    const client = {
      getTask: async () => ({ task: task({ id: 't12' }) }),
      createDirectAgentTopic: async () => {
        calls.push('topic')
        return { channel: { id: 'c12' } }
      },
      setTaskConversationReferences: async () => {
        calls.push('linked')
      },
      createMessage: async () => {
        calls.push('message')
        announced.resolve()
        throw new Error('enough')
      },
    }
    const dispose = createRoot((stop) => {
      createTaskAgentRunner({
        client: client as never,
        confirmPayer: async () => true,
        enabled: () => true,
        workspaceId: () => 'w',
        tasks: () => [task({ id: 't12' })],
        lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
        refresh: () => undefined,
        onConversation: () => calls.push('announced'),
      })
      return stop
    })
    try {
      flush()
      await announced.promise
      expect(calls).toEqual(['topic', 'linked', 'announced', 'message'])
    } finally {
      dispose()
    }
  })

  test('a retry after a blocked start reads the task again instead of rewriting its conversation', async () => {
    // The board's row is never re-read here: it keeps the version from before the conversation
    // was written, as a list that does not poll does.
    const stale = task({ id: 't6' })
    let stored = stale
    let clock = 0
    let prepares = 0
    const writes: number[] = []
    const started = Promise.withResolvers<void>()
    const [rows, setRows] = createSignal<TaskSummary[]>([stale])
    const client = {
      getTask: async () => ({ task: stored }),
      createDirectAgentTopic: async () => ({ channel: { id: 'c6' } }),
      setTaskConversationReferences: async (
        _w: string,
        _t: string,
        refs: { channelId: string },
        cmd: { expectedVersion: number }
      ) => {
        writes.push(cmd.expectedVersion)
        if (cmd.expectedVersion !== stored.version) throw new Error('version_conflict')
        stored = { ...stored, conversation: refs, version: stored.version + 1 }
        return { task: stored }
      },
      createMessage: async () => ({ message: { id: 'm6' }, leadTurn: { intentId: 'i6' } }),
      getChannelLeadTurns: async () => ({ leadTurns: [] }),
      getLeadTurnStatus: async () => ({ leadTurn: { state: 'blocked' } }),
      prepareLeadTurn: async () => {
        prepares += 1
        return {
          leadTurn:
            prepares === 1
              ? { state: 'blocked' }
              : {
                  state: 'prepared',
                  executionId: 'e',
                  attemptId: 'a',
                  selectionRef: 's',
                  selectionRevision: 1,
                },
        }
      },
      getModelSelectionFunding: async () => ({ funding: { state: 'ready' } }),
      assignTask: async () => ({ task: stored }),
      startTask: async () => {
        started.resolve()
        throw new Error('stop here')
      },
    }
    const refreshed: number[] = []
    const dispose = createRoot((stop) => {
      createTaskAgentRunner({
        client: client as never,
        // The person confirms the payer whenever the gate asks.
        confirmPayer: async () => true,
        enabled: () => true,
        workspaceId: () => 'w',
        tasks: rows,
        lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
        refresh: () => refreshed.push(prepares),
        now: () => clock,
        sleep: async () => {},
      })
      return stop
    })
    flush()
    for (let i = 0; i < 25; i++) await new Promise((r) => setTimeout(r, 0))
    expect(prepares).toBe(1)
    expect(refreshed).toContain(1)
    clock += 60_000
    setRows([stale])
    flush()
    await started.promise
    dispose()
    expect(writes).toEqual([1])
    expect(prepares).toBe(2)
  })

  test('leaves a task queued, with the reason on its card, when no model is ready', async () => {
    const current = task({ id: 't2', conversation: { channelId: 'c2' } })
    const blocked = Promise.withResolvers<void>()
    let runner!: ReturnType<typeof createTaskAgentRunner>
    const client = {
      getTask: async () => ({ task: current }),
      createMessage: async () => ({ message: { id: 'm2' }, leadTurn: { intentId: 'i2' } }),
      getChannelLeadTurns: async () => ({ leadTurns: [] }),
      getLeadTurnStatus: async () => ({ leadTurn: { state: 'blocked' } }),
      prepareLeadTurn: async () => ({
        leadTurn: {
          state: 'prepared',
          executionId: 'e',
          attemptId: 'a',
          selectionRef: 's',
          selectionRevision: 1,
        },
      }),
      getModelSelectionFunding: async () => {
        queueMicrotask(() => blocked.resolve())
        return { funding: { state: 'blocked', reasonCode: 'NO_KEY' } }
      },
      startTask: async () => {
        throw new Error('must not start')
      },
    }
    const dispose = createRoot((stop) => {
      runner = createTaskAgentRunner({
        client: client as never,
        // The person confirms the payer whenever the gate asks.
        confirmPayer: async () => true,
        enabled: () => true,
        workspaceId: () => 'w',
        tasks: () => [current],
        lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
        refresh: () => {},
      })
      return stop
    })
    flush()
    await blocked.promise
    await Promise.resolve()
    expect(runner.note('t2')).toEqual({
      tone: 'blocked',
      text: 'Set up a model for Octy in Settings › Machines › Providers.',
    })
    dispose()
  })
})

/** A runner whose client records every call; `holds` answers each hold read in turn. */
function harness(holds: readonly (BackgroundWorkHold | Error)[]) {
  const calls: string[] = []
  let reads = 0
  const settled = Promise.withResolvers<void>()
  const current = task({ id: 't3', conversation: { channelId: 'c3' } })
  const client = {
    getTask: async () => ({ task: current }),
    createMessage: async () => {
      calls.push('message')
      return { message: { id: 'm3' }, leadTurn: { intentId: 'i3' } }
    },
    getChannelLeadTurns: async () => ({ leadTurns: [] }),
    getLeadTurnStatus: async () => ({
      leadTurn: {
        state: 'prepared',
        executionId: 'e',
        attemptId: 'a',
        selectionRef: 's',
        selectionRevision: 1,
      },
    }),
    getModelSelectionFunding: async () => ({ funding: { state: 'ready' } }),
    assignTask: async () => {
      calls.push('assign')
      return { task: { ...current, agentId: LEAD } }
    },
    startTask: async () => {
      calls.push('start')
      settled.resolve()
      throw new Error('stop here')
    },
  }
  let runner!: ReturnType<typeof createTaskAgentRunner>
  const dispose = createRoot((stop) => {
    runner = createTaskAgentRunner({
      client: client as never,
      // The person confirms the payer whenever the gate asks.
      confirmPayer: async () => true,
      enabled: () => true,
      workspaceId: () => 'w',
      tasks: () => [current],
      lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
      refresh: () => {
        if (reads >= holds.length) settled.resolve()
      },
      backgroundHold: () => async () => {
        const answer = holds[Math.min(reads, holds.length - 1)]!
        reads += 1
        if (reads >= holds.length) queueMicrotask(() => settled.resolve())
        if (answer instanceof Error) throw answer
        return answer
      },
    })
    return stop
  })
  flush()
  return { calls, runner, settled: settled.promise, dispose, reads: () => reads }
}
const settle = async (promise: Promise<void>) => {
  await promise
  for (let index = 0; index < 5; index += 1) await Promise.resolve()
}

/** The reads of an hour of a run in `state`, from its first one. */
const readsInAnHour = async (state: string, idle: (at: number) => boolean) => {
  const stored = new Map([
    ['adea.task-runs.v1', JSON.stringify({ w: [{ taskId: 't1', channelId: 'c', intentId: 'i' }] })],
  ])
  const storageBefore = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
    },
  })
  const reads: number[] = []
  let at = 0
  const over = Promise.withResolvers<void>()
  const dispose = createRoot((stop) => {
    createTaskAgentRunner({
      client: {
        getLeadTurnStatus: async () => {
          reads.push(at)
          return { leadTurn: { state, dispatchId: 'd' } }
        },
      } as never,
      enabled: () => true,
      workspaceId: () => 'w',
      tasks: () => [task({ id: 't1', agentId: LEAD, lifecycleState: 'in_progress' })],
      lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
      refresh: () => undefined,
      idle: () => idle(at),
      sleep: async (ms) => {
        at += ms
        if (at < 3_600_000) return
        over.resolve()
        await new Promise(() => undefined)
      },
    })
    return stop
  })
  flush()
  try {
    await over.promise
    return reads
  } finally {
    dispose()
    if (storageBefore) Object.defineProperty(globalThis, 'localStorage', storageBefore)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
}
/** The time between a read and the one before it. */
const gaps = (reads: readonly number[]) => new Set(reads.slice(1).map((at, n) => at - reads[n]!))

describe('how often the runner reads a long run', () => {
  test('every 3 s at first, then every 10 s, while the person is there', async () => {
    const reads = await readsInAnHour('running', () => false)
    expect([...gaps(reads)]).toEqual([3_000, 10_000])
    expect(reads.length).toBeGreaterThan(350)
  })

  test('every 30 s in a window nobody uses, and every 60 s when it waits for their answer', async () => {
    expect([...gaps(await readsInAnHour('running', () => true))]).toEqual([3_000, 30_000])
    const waiting = await readsInAnHour('awaiting_input', () => true)
    expect([...gaps(waiting)]).toEqual([3_000, 60_000])
    expect(waiting.length).toBeLessThan(85)
  })

  test('a person who is back sees the run within 10 s', async () => {
    const back = 1_805_000
    const reads = await readsInAnHour('awaiting_input', (at) => at < back)
    expect(reads.find((at) => at >= back)! - back).toBeLessThanOrEqual(10_000)
  })
})

describe('the task runner under paused background work (adea#442)', () => {
  const on: BackgroundWorkHold = { state: 'running', revision: 0, lead: true, finishing: 0 }
  const paused: BackgroundWorkHold = { state: 'paused', revision: 1, lead: true, finishing: 0 }

  test('a card queued for Octy waits while paused, before any write', async () => {
    const { calls, runner, settled, dispose } = harness([paused])
    await settle(settled)
    expect(calls).toEqual([])
    expect(runner.note('t3')).toEqual({
      tone: 'blocked',
      text: 'Background work is paused. Resume to let Octy start it.',
    })
    dispose()
  })

  test('a pause that lands before the claim holds the card: admitted or held, never both', async () => {
    const { calls, runner, settled, dispose } = harness([on, paused])
    await settle(settled)
    expect(calls).not.toContain('start')
    expect(calls).not.toContain('assign')
    expect(runner.note('t3')?.text).toBe('Background work is paused. Resume to let Octy start it.')
    dispose()
  })

  test('while on, the card is claimed', async () => {
    const { calls, settled, dispose } = harness([on, on])
    await settle(settled)
    expect(calls).toContain('start')
    dispose()
  })

  test('an unreadable hold holds the card; a host without holds lets it start', async () => {
    const unknown = harness([new Error('USER_WORKFLOW_SOMETHING')])
    await settle(unknown.settled)
    expect(unknown.calls).toEqual([])
    expect(unknown.runner.note('t3')?.text).toBe('Waiting to confirm background work is on.')
    unknown.dispose()

    // The host that keeps the hold is not running, so nothing can be confirmed until it is.
    const down = harness([new Error('pi_device_unavailable')])
    await settle(down.settled)
    expect(down.calls).toEqual([])
    expect(down.runner.note('t3')?.text).toBe('Waiting for the Pi host to start.')
    down.dispose()

    const older = harness([new Error('automations_outdated'), new Error('automations_outdated')])
    await settle(older.settled)
    expect(older.calls).toContain('start')
    older.dispose()
  })

  test('the held copy names its reason', () => {
    expect(taskRunHeldCopy({ admitted: false, reason: 'background_unknown' })).toBe(
      'Waiting to confirm background work is on.'
    )
  })
})

const followUp = (id: string, dueAt: string, state: 'scheduled' | 'fired' = 'scheduled') => ({
  id,
  title: `Check ${id}`,
  dueAt,
  state,
  author: 'agent' as const,
  createdAt: '2026-11-25T00:00:00.000Z',
})

/** A lead's task in review whose check is due. */
const dueRow = (id: string) =>
  task({
    id,
    lifecycleState: 'in_review',
    agentId: LEAD,
    conversation: { channelId: `c-${id}` },
    followUps: [followUp(`f-${id}`, '2026-11-26T08:00:00.000Z')],
  })

describe("a task's follow-ups", () => {
  const at = Date.parse('2026-11-26T09:00:00.000Z')

  test('the soonest due check on a task waiting for review, the lead’s or nobody’s', () => {
    const tasks = [
      task({
        id: 'later',
        lifecycleState: 'in_review',
        followUps: [followUp('f-later', '2026-11-26T08:30:00.000Z')],
      }),
      task({
        id: 'sooner',
        lifecycleState: 'in_review',
        followUps: [followUp('f-sooner', '2026-11-26T08:00:00.000Z')],
      }),
      task({
        id: 'working',
        lifecycleState: 'in_progress',
        followUps: [followUp('f-working', '2026-11-26T07:00:00.000Z')],
      }),
      task({
        id: 'theirs',
        lifecycleState: 'in_review',
        agentId: 'someone-else',
        followUps: [followUp('f-theirs', '2026-11-26T07:00:00.000Z')],
      }),
      task({
        id: 'not-yet',
        lifecycleState: 'in_review',
        followUps: [followUp('f-not-yet', '2026-11-26T10:00:00.000Z')],
      }),
      task({
        id: 'fired',
        lifecycleState: 'in_review',
        followUps: [followUp('f-fired', '2026-11-26T06:00:00.000Z', 'fired')],
      }),
    ]
    expect(nextDueFollowUp(tasks, LEAD, at)?.followUp.id).toBe('f-sooner')
    expect(nextDueFollowUp(tasks, LEAD, at, new Set(['sooner']))?.followUp.id).toBe('f-later')
    expect(nextDueFollowUp(tasks, LEAD, Date.parse('2026-11-26T07:30:00.000Z'))).toBeUndefined()
  })

  test('the prompt names the task and the check', () => {
    const prompt = followUpPrompt(
      task({ id: 'Back up the bot' }),
      followUp('f', '2026-11-26T08:00:00.000Z')
    )
    expect(prompt).toContain('Follow-up on the task "Back up the bot": Check f')
    expect(prompt).toContain('say what you found')
  })

  test('a due check is asked for, fired, dispatched, and followed back to review', async () => {
    let current = task({
      id: 't9',
      lifecycleState: 'in_review',
      agentId: LEAD,
      conversation: { channelId: 'c9' },
      followUps: [followUp('f9', '2026-11-26T08:00:00.000Z')],
    })
    const calls: string[] = []
    const reviewed = Promise.withResolvers<void>()
    let turnState = 'prepared'
    const client = {
      getTask: async () => ({ task: current }),
      createMessage: async (_w: string, channelId: string, input: { idempotencyKey: string }) => {
        calls.push(`message:${channelId}:${input.idempotencyKey}`)
        return { message: { id: 'm9' }, leadTurn: { intentId: 'i9' } }
      },
      getChannelLeadTurns: async () => ({ leadTurns: [] }),
      getLeadTurnStatus: async () => ({
        leadTurn: {
          intentId: 'i9',
          state: turnState,
          executionId: 'e',
          attemptId: 'a',
          selectionRef: 's',
          selectionRevision: 1,
          ...(turnState === 'prepared' ? {} : { dispatchId: 'd9' }),
        },
      }),
      getModelSelectionFunding: async () => ({ funding: { state: 'ready' } }),
      setTaskFollowUp: async (
        _w: string,
        _t: string,
        command: { op: string; followUpId: string },
        write: { expectedVersion: number }
      ) => {
        calls.push(`${command.op}:${command.followUpId}@${write.expectedVersion}`)
        current = {
          ...current,
          lifecycleState: 'in_progress',
          version: current.version + 1,
          followUps: current.followUps!.map((entry) => ({ ...entry, state: 'fired' as const })),
        }
        return { task: current }
      },
      dispatchLeadTurn: async () => {
        calls.push('dispatch')
        turnState = 'completed'
        return { leadTurn: { state: 'running', dispatchId: 'd9' } }
      },
      reviewTask: async (_w: string, _t: string, write: { expectedVersion: number }) => {
        calls.push(`review@${write.expectedVersion}`)
        current = { ...current, lifecycleState: 'in_review', version: current.version + 1 }
        queueMicrotask(() => reviewed.resolve())
        return { task: current }
      },
    }
    const dispose = createRoot((stop) => {
      createTaskAgentRunner({
        client: client as never,
        // The person confirms the payer whenever the gate asks.
        confirmPayer: async () => true,
        enabled: () => true,
        workspaceId: () => 'w',
        tasks: () => [current],
        lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
        refresh: () => {},
        sleep: async () => {},
        now: () => at,
      })
      return stop
    })
    flush()
    await reviewed.promise
    expect(calls).toEqual(['message:c9:task-follow-up:f9', 'fire:f9@1', 'dispatch', 'review@2'])
    dispose()
  })

  test('a start that never answers holds no other task, and its cancelled run says it stopped', async () => {
    const stored = new Map<string, string>()
    const storageBefore = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value),
      },
    })
    const [rows, setRows] = createSignal<readonly TaskSummary[]>([dueRow('hung'), dueRow('next')])
    const save = (id: string, next: Partial<TaskSummary>) => {
      const saved = { ...rows().find((entry) => entry.id === id)!, ...next }
      setRows(rows().map((entry) => (entry.id === id ? saved : entry)))
      flush()
      return { task: saved }
    }
    const states = new Map<string, string>()
    const reviewed = Promise.withResolvers<void>()
    const stopped = Promise.withResolvers<void>()
    const client = {
      getTask: async (_w: string, id: string) => ({ task: rows().find((r) => r.id === id)! }),
      createMessage: async (_w: string, channelId: string) => ({
        message: { id: 'm' },
        leadTurn: { intentId: channelId.slice(2) },
      }),
      getChannelLeadTurns: async () => ({ leadTurns: [] }),
      getLeadTurnStatus: async (_w: string, intentId: string) => {
        const state = states.get(intentId) ?? 'prepared'
        return {
          leadTurn: {
            intentId,
            state,
            executionId: 'e',
            attemptId: 'a',
            selectionRef: 's',
            selectionRevision: 1,
            ...(state === 'prepared' ? {} : { dispatchId: `d-${intentId}` }),
          },
        }
      },
      getModelSelectionFunding: async () => ({ funding: { state: 'ready' } }),
      setTaskFollowUp: async (_w: string, id: string) =>
        save(id, {
          lifecycleState: 'in_progress',
          followUps: [{ ...followUp(`f-${id}`, '2026-11-26T08:00:00.000Z'), state: 'fired' }],
        }),
      dispatchLeadTurn: async (_w: string, intentId: string) => {
        if (intentId === 'hung') return new Promise<never>(() => {})
        states.set(intentId, 'completed')
        return { leadTurn: { state: 'running', dispatchId: `d-${intentId}` } }
      },
      reviewTask: async (_w: string, id: string) => {
        const saved = save(id, { lifecycleState: 'in_review' })
        reviewed.resolve()
        return saved
      },
    }
    let clock = at
    let notes: ReadonlyMap<string, TaskRunNote> = new Map()
    const mount = () =>
      createRoot((stop) => {
        createTaskAgentRunner({
          client: client as never,
          confirmPayer: async () => true,
          enabled: () => true,
          workspaceId: () => 'w',
          tasks: rows,
          lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
          // The board reads again after every pass.
          refresh: () => {},
          onNotes: (next) => {
            notes = next
            if (next.get('hung')?.stopped) stopped.resolve()
          },
          sleep: async () => {},
          turnCallMs: 5,
          now: () => clock,
        })
        return stop
      })
    const look = async () => {
      setRows([...rows()])
      flush()
      await Bun.sleep(1)
    }
    let dispose = mount()
    flush()
    try {
      while (!notes.get('hung')?.text.startsWith('Octy couldn')) await Bun.sleep(1)
      expect(rows()[0]!.lifecycleState).toBe('in_progress')
      await look()
      await reviewed.promise
      // Its machine gave the turn up at its deadline: the next look says so.
      states.set('hung', 'cancelled')
      clock += 60_000
      await Bun.sleep(1)
      await look()
      await stopped.promise
      expect(notes.get('hung')?.text).toBe('Octy stopped. Open its conversation.')
      dispose()
      notes = new Map()
      dispose = mount()
      flush()
      await Bun.sleep(1)
      expect(notes.get('hung')).toMatchObject({ tone: 'blocked', stopped: true })
    } finally {
      dispose()
      if (storageBefore) Object.defineProperty(globalThis, 'localStorage', storageBefore)
      else Reflect.deleteProperty(globalThis, 'localStorage')
    }
  })

  test('a check another machine fired first is left to it', async () => {
    const current = task({
      id: 't10',
      lifecycleState: 'in_review',
      conversation: { channelId: 'c10' },
      followUps: [followUp('f10', '2026-11-26T08:00:00.000Z')],
    })
    const refused = Promise.withResolvers<void>()
    let dispatched = false
    const client = {
      getTask: async () => ({ task: current }),
      createMessage: async () => ({ message: { id: 'm10' }, leadTurn: { intentId: 'i10' } }),
      getChannelLeadTurns: async () => ({ leadTurns: [] }),
      getLeadTurnStatus: async () => ({
        leadTurn: {
          intentId: 'i10',
          state: 'prepared',
          executionId: 'e',
          attemptId: 'a',
          selectionRef: 's',
          selectionRevision: 1,
        },
      }),
      getModelSelectionFunding: async () => ({ funding: { state: 'ready' } }),
      setTaskFollowUp: async () => {
        queueMicrotask(() => refused.resolve())
        throw new ApiClientError('conflict', 409, 'task_conflict')
      },
      dispatchLeadTurn: async () => {
        dispatched = true
        return { leadTurn: { state: 'running' } }
      },
    }
    let runner!: ReturnType<typeof createTaskAgentRunner>
    const dispose = createRoot((stop) => {
      runner = createTaskAgentRunner({
        client: client as never,
        // The person confirms the payer whenever the gate asks.
        confirmPayer: async () => true,
        enabled: () => true,
        workspaceId: () => 'w',
        tasks: () => [current],
        lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
        refresh: () => {},
        now: () => at,
      })
      return stop
    })
    flush()
    await refused.promise
    await Promise.resolve()
    expect(dispatched).toBe(false)
    expect(runner.note('t10')).toBeUndefined()
    dispose()
  })
})

/** Lets every pending timer and promise of a runner pass settle. */
const drain = async () => {
  for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 0))
}

describe('the payer gate on a task Octy starts', () => {
  const prepared = {
    state: 'prepared',
    executionId: 'e',
    attemptId: 'a',
    selectionRef: 's',
    selectionRevision: 1,
  }
  const funding = {
    state: 'ready',
    provider: 'opencode-go',
    providerModel: 'deepseek-v4.1-flash',
    authKind: 'api_key',
    fundingOwner: { displayName: 'Your key' },
  }
  function payerHarness(options: { turn?: { state: string; dispatchId?: string } } = {}) {
    const calls: string[] = []
    let current = task({ id: 'tp', conversation: { channelId: 'cp' } })
    let turn = options.turn ?? { state: 'blocked' }
    const client = {
      getTask: async () => ({ task: current }),
      createMessage: async () => ({ message: { id: 'mp' }, leadTurn: { intentId: 'ip' } }),
      getChannelLeadTurns: async () => ({ leadTurns: [] }),
      getLeadTurnStatus: async () => ({ leadTurn: turn }),
      prepareLeadTurn: async () => {
        calls.push('prepare')
        turn = prepared
        return { leadTurn: prepared }
      },
      getModelSelectionFunding: async () => ({ funding }),
      assignTask: async () => {
        calls.push('assign')
        current = { ...current, agentId: LEAD, version: current.version + 1 }
        return { task: current }
      },
      startTask: async () => {
        calls.push('start')
        current = { ...current, lifecycleState: 'in_progress', version: current.version + 1 }
        // A turn the person already started finishes once the task is claimed.
        if (turn.dispatchId) turn = { state: 'completed', dispatchId: turn.dispatchId }
        return { task: current }
      },
      dispatchLeadTurn: async () => {
        calls.push('dispatch')
        turn = { state: 'completed', dispatchId: 'd' }
        return { leadTurn: { state: 'running', dispatchId: 'd' } }
      },
      reviewTask: async () => {
        calls.push('review')
        current = { ...current, lifecycleState: 'in_review', version: current.version + 1 }
        return { task: current }
      },
    }
    return { calls, client, current: () => current }
  }

  test('without a confirmation, a task added from the sidebar never starts a run', async () => {
    const { calls, client, current } = payerHarness()
    let runner: ReturnType<typeof createTaskAgentRunner> | undefined
    const dispose = createRoot((stop) => {
      runner = createTaskAgentRunner({
        client: client as never,
        enabled: () => true,
        workspaceId: () => 'w',
        tasks: () => [current()],
        lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
        refresh: () => {},
      })
      return stop
    })
    flush()
    await drain()
    dispose()
    expect(calls).toEqual(['prepare'])
    expect(current().lifecycleState).toBe('queued')
    expect(runner!.note('tp')).toEqual({ tone: 'blocked', text: TASK_RUN_PAYER_COPY })
  })

  test('the gate is shown the model and payer; Not now holds the task and is not asked again', async () => {
    const { calls, client, current } = payerHarness()
    const asked: TaskPayerRequest[] = []
    let clock = 0
    const [rows, setRows] = createSignal<TaskSummary[]>([current()])
    const dispose = createRoot((stop) => {
      createTaskAgentRunner({
        client: client as never,
        confirmPayer: async (request) => {
          asked.push(request)
          return false
        },
        enabled: () => true,
        workspaceId: () => 'w',
        tasks: rows,
        lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
        refresh: () => {},
        now: () => clock,
      })
      return stop
    })
    flush()
    await drain()
    clock += 60_000
    setRows([current()])
    flush()
    await drain()
    dispose()
    expect(asked).toHaveLength(1)
    expect(asked[0]!.funding.providerModel).toBe('deepseek-v4.1-flash')
    expect(asked[0]!.intentId).toBe('ip')
    expect(calls).not.toContain('dispatch')
    expect(calls).not.toContain('start')
    expect(current().lifecycleState).toBe('queued')
  })

  test('confirmed, the run starts, and each move lands in the cache: Working, then review', async () => {
    const { calls, client, current } = payerHarness()
    const settled: string[] = []
    const dispose = createRoot((stop) => {
      createTaskAgentRunner({
        client: client as never,
        confirmPayer: async () => true,
        enabled: () => true,
        workspaceId: () => 'w',
        tasks: () => [task({ id: 'tp', conversation: { channelId: 'cp' } })],
        lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
        refresh: () => {},
        settle: (_w, moved) => settled.push(moved.lifecycleState),
        sleep: async () => {},
      })
      return stop
    })
    flush()
    await drain()
    dispose()
    expect(calls).toEqual(['prepare', 'assign', 'start', 'dispatch', 'review'])
    // Never back to queued (On hold) between the start and review.
    expect(settled).toEqual(['queued', 'in_progress', 'in_review'])
    expect(current().lifecycleState).toBe('in_review')
  })

  test('a turn the person started from the conversation is taken without asking again', async () => {
    const { calls, client } = payerHarness({ turn: { state: 'running', dispatchId: 'd' } })
    let asked = 0
    const dispose = createRoot((stop) => {
      createTaskAgentRunner({
        client: client as never,
        confirmPayer: async () => {
          asked += 1
          return true
        },
        enabled: () => true,
        workspaceId: () => 'w',
        tasks: () => [task({ id: 'tp', conversation: { channelId: 'cp' } })],
        lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
        refresh: () => {},
        sleep: async () => {},
      })
      return stop
    })
    flush()
    await drain()
    dispose()
    expect(asked).toBe(0)
    expect(calls.slice(0, 2)).toEqual(['assign', 'start'])
    expect(calls).not.toContain('dispatch')
    expect(calls).not.toContain('prepare')
  })
})

function withStorage<T>(run: () => Promise<T>): Promise<T> {
  const stored = new Map<string, string>()
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    },
  })
  return run().finally(() => {
    if (before) Object.defineProperty(globalThis, 'localStorage', before)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
}
function modelHarness(createMessage: (input: Record<string, unknown>) => Promise<unknown>) {
  const current = task({ id: 'tm', conversation: { channelId: 'cm' } })
  return {
    getTask: async () => ({ task: current }),
    createMessage: async (_w: string, _c: string, input: Record<string, unknown>) =>
      createMessage(input),
    // The person's own turn is the conversation's latest; the task's says exactly its prompt.
    getChannelLeadTurns: async () => ({
      leadTurns: [
        { intentId: 'person', messageId: 'theirs', state: 'completed' },
        { intentId: 'kept', messageId: 'asked', state: 'blocked' },
      ],
    }),
    listMessages: async () => ({
      messages: [
        { id: 'asked', bodyText: taskPrompt(current), createdAt: new Date(0).toISOString() },
        { id: 'theirs', bodyText: 'What is this?', createdAt: new Date(0).toISOString() },
      ],
    }),
    getLeadTurnStatus: async (_w: string, intentId: string) => ({
      leadTurn: { intentId, state: 'blocked' },
    }),
    prepareLeadTurn: async (_w: string, intentId: string) => ({
      leadTurn: { intentId, state: 'blocked' },
      machineRefusal: 'PI_LEAD_MODEL_NOT_READY',
    }),
  }
}
describe('the model and payer a task’s turn asks for (Dec 21 walk)', () => {
  const refs = { lead: { selectionRef: `msel_${'a'.repeat(32)}`, selectionRevision: 1 } }
  const start = (client: unknown, resolved: string[], extra: Record<string, unknown> = {}) => {
    let runner: ReturnType<typeof createTaskAgentRunner> | undefined
    let clock = 0
    const [rows, setRows] = createSignal([task({ id: 'tm', conversation: { channelId: 'cm' } })])
    const dispose = createRoot((stop) => {
      runner = createTaskAgentRunner({
        client: client as never,
        confirmPayer: async () => true,
        enabled: () => true,
        workspaceId: () => 'w',
        tasks: rows,
        lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
        refresh: () => {},
        now: () => clock,
        modelSelections: async (_w, key) => {
          resolved.push(key)
          return refs
        },
        payer: () => 'byo_api',
        ...extra,
      })
      return stop
    })
    return {
      runner: () => runner!,
      again: () => {
        clock += 60_000
        setRows([task({ id: 'tm', conversation: { channelId: 'cm' } })])
      },
      dispose,
    }
  }

  test('names the workspace’s lead model and payer, and a retry sends the very same', async () => {
    await withStorage(async () => {
      const sent: Record<string, unknown>[] = []
      const resolved: string[] = []
      const client = modelHarness(async (input) => {
        sent.push(input)
        // The first answer is lost on its way back.
        if (sent.length === 1) throw new TypeError('Failed to fetch')
        return { message: { id: 'm' }, leadTurn: { intentId: 'i' } }
      })
      const run = start(client, resolved)
      flush()
      await drain()
      run.again()
      flush()
      await drain()
      run.dispose()
      expect(sent).toHaveLength(2)
      for (const input of sent) {
        expect(input.idempotencyKey).toBe('task-run:tm')
        expect(input.requestedModelSelections).toEqual(refs)
        expect(input.requestedPayer).toEqual({ fundingSource: 'byo_api' })
      }
      // Resolved once: the retry replays the stored selection, which Adea requires.
      expect(resolved).toEqual(['task-run:tm'])
    })
  })

  test('a prepare the machine refuses says why on the card, in plain words', async () => {
    await withStorage(async () => {
      const client = modelHarness(async () => ({
        message: { id: 'm' },
        leadTurn: { intentId: 'i' },
      }))
      const run = start(client, [])
      flush()
      await drain()
      run.dispose()
      expect(run.runner().note('tm')?.text).toBe(
        'Nothing ran. Octy’s model isn’t set up on this machine. Check Settings › Octy, then Review to try again.'
      )
    })
  })

  test('a replay refused because the message already holds another model reads the turn there', async () => {
    await withStorage(async () => {
      const prepared: string[] = []
      const client = {
        ...modelHarness(async () => {
          throw new ApiClientError('conflict', 409, 'conversation_conflict')
        }),
        prepareLeadTurn: async (_w: string, intentId: string) => {
          prepared.push(intentId)
          return { leadTurn: { intentId, state: 'blocked' } }
        },
      }
      const run = start(client, [])
      flush()
      await drain()
      run.dispose()
      expect(prepared).toEqual(['kept'])
    })
  })

  test('a task whose turn can no longer be prepared is tried less and less often, not every minute', async () => {
    await withStorage(async () => {
      let attempts = 0
      const answers = modelHarness(async () => ({
        message: { id: 'm' },
        leadTurn: { intentId: 'i' },
      }))
      const client = {
        ...answers,
        // Every attempt reads its turn.
        getLeadTurnStatus: (w: string, intentId: string) => {
          attempts += 1
          return answers.getLeadTurnStatus(w, intentId)
        },
        // Adea no longer hands out the turn's intent.
        prepareLeadTurn: async () => {
          throw new ApiClientError('Workspace unavailable', 404, 'workspace_unavailable')
        },
      }
      let clock = 0
      const queued = task({ id: 'tx', conversation: { channelId: 'cx' } })
      const [rows, setRows] = createSignal<readonly TaskSummary[]>([queued])
      const dispose = createRoot((stop) => {
        createTaskAgentRunner({
          client: client as never,
          confirmPayer: async () => true,
          enabled: () => true,
          workspaceId: () => 'w',
          tasks: rows,
          lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
          refresh: () => {},
          now: () => clock,
        })
        return stop
      })
      flush()
      await drain()
      const startedAt: number[] = [0]
      // The runner looks again every 30 s, as an open window does, for three hours.
      while (clock < 3 * 60 * 60_000) {
        clock += 30_000
        const before = attempts
        setRows([queued])
        flush()
        // Nothing here waits on a timer, so one turn of the event loop ends the attempt.
        await Bun.sleep(0)
        if (attempts > before) startedAt.push(clock)
      }
      dispose()
      const waits = startedAt.slice(1).map((at, index) => at - startedAt[index]!)
      expect(waits.slice(0, 6)).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 600_000])
      expect(Math.max(...waits)).toBe(TASK_RETRY_MAX_MS)
      expect(startedAt.length).toBeLessThan(25)
    })
  })
})
