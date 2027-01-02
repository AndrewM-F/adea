// Correctness, security and deterministic operation bounds for the workspace-lead handoff
// supply hot paths. Every fixture is hermetic: canonical service calls are local doubles and
// no network, timer or browser is involved.
import { describe, expect, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'
import { HandoffOutcomeUnknownError } from '@adea-ai/dev-view/chat/model'

import {
  applyLeadTurnCancelReceipt,
  confirmHandoffEffect,
  createOrderedScope,
  isHandoffConflictError,
  isUncertainTransportFailure,
  leadTurnCanCancel,
  requestLeadHandoff,
  resolveLeadHandoffSupply,
  sendHandoffEffect,
  type LeadHandoffPort,
} from '../src/lib/lead-handoff-supply'

const LEAD = {
  id: '00000000-0000-4000-8000-0000000000b2',
  isWorkspaceLead: true,
  lifecycleState: 'active',
}
const TASK = '00000000-0000-4000-8000-0000000000f1'
const SESSION = { runtimeSessionId: 'session-1' }
const CHANNEL_ID = '00000000-0000-4000-8000-0000000000c3'
const SECOND_CHANNEL_ID = '00000000-0000-4000-8000-0000000000e5'

type Channel = Readonly<{
  id: string
  kind: string
  agentId?: string
  taskId?: string | null
  lifecycleState: string
  name: string
  createdAt: string
  updatedAt: string
}>

const LINKED_CHANNEL: Channel = {
  id: CHANNEL_ID,
  kind: 'direct_agent',
  agentId: LEAD.id,
  taskId: null,
  lifecycleState: 'active',
  name: 'lead',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

const SECOND_LINKED_CHANNEL: Channel = { ...LINKED_CHANNEL, id: SECOND_CHANNEL_ID, name: 'lead 2' }

function fillerChannel(index: number): Channel {
  const base = {
    id: `channel-${index}`,
    name: `channel ${index}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const mod = index % 10
  if (mod === 0)
    return {
      ...base,
      kind: 'direct_agent',
      agentId: `other-agent-${index % 31}`,
      taskId: null,
      lifecycleState: 'active',
    }
  if (mod === 1)
    return {
      ...base,
      kind: 'direct_agent',
      agentId: LEAD.id,
      taskId: `task-${index}`,
      lifecycleState: 'active',
    }
  if (mod === 2)
    return {
      ...base,
      kind: 'direct_agent',
      agentId: LEAD.id,
      taskId: null,
      lifecycleState: 'archived',
    }
  return { ...base, kind: 'group', taskId: `task-${index % 97}`, lifecycleState: 'active' }
}

function makeChannels(count: number, linkedAt: number | undefined): Channel[] {
  return Array.from({ length: count }, (_, index) =>
    index === linkedAt ? LINKED_CHANNEL : fillerChannel(index)
  )
}

function makeTurn(state = 'running', overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 'adea-lead-turn/v1',
    intentId: '00000000-0000-4000-8000-0000000000a1',
    messageId: '00000000-0000-4000-8000-0000000000d4',
    state,
    availability: 'available',
    dispatchId: 'dispatch_11111111111111111111111111111111',
    attemptId: 'attempt_22222222222222222222222222222222',
    runtimeSessionId: 'session-1',
    observedTarget: { sessionId: 'ses_01JABCDEF0123456789ABCDEFG', taskId: TASK },
    handoffTarget: { runtimeSessionId: 'session-1', taskId: TASK, observedGeneration: 3 },
    ...overrides,
  }
}

type ReadCounts = Record<string, number>

function trackReads<T extends object>(value: T, reads: ReadCounts, prefix = ''): T {
  return new Proxy(value, {
    get(target, property, receiver) {
      if (typeof property === 'string') {
        const key = `${prefix}${property}`
        reads[key] = (reads[key] ?? 0) + 1
      }
      return Reflect.get(target, property, receiver)
    },
  })
}

function trackedTurn(raw: ReturnType<typeof makeTurn>) {
  const reads: ReadCounts = {}
  const handoffTarget = trackReads(raw.handoffTarget, reads, 'handoffTarget.')
  const observedTarget = trackReads(raw.observedTarget, reads, 'observedTarget.')
  const source = { ...raw, handoffTarget, observedTarget }
  return { turn: trackReads(source, reads), reads, handoffTarget, observedTarget }
}

function trackedChannels(channels: readonly Channel[]) {
  const reads: ReadCounts = {}
  const proxied = channels.map((channel) => trackReads(channel, reads))
  let filterCalls = 0
  Object.defineProperty(proxied, 'filter', {
    configurable: true,
    value() {
      filterCalls += 1
      throw new Error('channel selection must not allocate a filtered copy')
    },
  })
  return {
    channels: proxied,
    reads,
    reset: () => {
      for (const key of Object.keys(reads)) reads[key] = 0
    },
    filterCalls: () => filterCalls,
  }
}

function resetReads(reads: ReadCounts) {
  for (const key of Object.keys(reads)) reads[key] = 0
}

function readTotal(reads: ReadCounts) {
  let total = 0
  for (const value of Object.values(reads)) total += value
  return total
}

function readCount(reads: ReadCounts, key: string) {
  return reads[key] ?? 0
}

type OperationCounters = {
  arrayOps: number
  filterOps: number
  includesOps: number
  jsonParse: number
  jsonStringify: number
}

function emptyOperationCounters(): OperationCounters {
  return { arrayOps: 0, filterOps: 0, includesOps: 0, jsonParse: 0, jsonStringify: 0 }
}

async function withOperationCounters<T>(
  counters: OperationCounters,
  run: () => T | Promise<T>
): Promise<T> {
  const methods = [
    'filter',
    'map',
    'flatMap',
    'some',
    'every',
    'forEach',
    'find',
    'findIndex',
    'sort',
    'toSorted',
    'reduce',
    'slice',
    'splice',
    'includes',
    'concat',
  ] as const
  type AnyFunction = (...args: any[]) => any
  const originals = new Map<string, AnyFunction>()
  for (const name of methods) {
    const method = (Array.prototype as any)[name] as AnyFunction
    originals.set(name, method)
    ;(Array.prototype as any)[name] = function (this: unknown[], ...args: unknown[]) {
      counters.arrayOps += 1
      if (name === 'filter') counters.filterOps += 1
      if (name === 'includes') counters.includesOps += 1
      return method.apply(this, args)
    }
  }
  const parse = JSON.parse
  const stringify = JSON.stringify
  JSON.parse = ((...args: Parameters<typeof parse>) => {
    counters.jsonParse += 1
    return parse(...args)
  }) as typeof JSON.parse
  JSON.stringify = ((...args: Parameters<typeof stringify>) => {
    counters.jsonStringify += 1
    return stringify(...args)
  }) as typeof JSON.stringify
  try {
    return await run()
  } finally {
    for (const [name, method] of originals) (Array.prototype as any)[name] = method
    JSON.parse = parse
    JSON.stringify = stringify
  }
}

function handoffPort(options: {
  channels: readonly Channel[]
  turn: unknown
  response?: { message?: { id: string }; leadTurn?: unknown }
}): {
  port: LeadHandoffPort
  calls: { lead: number; channels: number; turn: number; createMessage: number }
} {
  const calls = { lead: 0, channels: 0, turn: 0, createMessage: 0 }
  const port = {
    getWorkspaceLead: async () => {
      calls.lead += 1
      return { lead: LEAD }
    },
    listChannels: async () => {
      calls.channels += 1
      return options.channels
    },
    getChannelLeadTurn: async () => {
      calls.turn += 1
      return { leadTurn: options.turn }
    },
    cancelLeadTurn: async () => ({ leadTurn: makeTurn('cancelled') }),
    createMessage: async (_workspaceId: string, _channelId: string, _input: unknown) => {
      calls.createMessage += 1
      return (
        options.response ?? {
          message: { id: 'message-1' },
          leadTurn: {
            intentId: 'intent-1',
            handoffTarget: {
              runtimeSessionId: 'session-1',
              taskId: TASK,
              observedGeneration: 3,
            },
          },
        }
      )
    },
  } as unknown as LeadHandoffPort
  return { port, calls }
}

const LARGE = 12_000

describe('lead handoff supply performance contract', () => {
  test('load, unchanged refresh, and terminal update scan channels once with no filtered copy', async () => {
    const rawChannels = makeChannels(LARGE, LARGE - 7)
    let directAgents = 0
    let leadDirect = 0
    for (const channel of rawChannels) {
      if (channel.kind === 'direct_agent') {
        directAgents += 1
        if (channel.agentId === LEAD.id) leadDirect += 1
      }
    }
    const tracked = trackedChannels(rawChannels)
    const running = trackedTurn(makeTurn('running'))
    const terminal = trackedTurn(makeTurn('completed'))

    for (const [trackedTurn_, expectedState, expectedCanCancel] of [
      [running, 'running', true],
      [running, 'running', true],
      [terminal, 'completed', false],
    ] as const) {
      resetReads(tracked.reads)
      resetReads(trackedTurn_.reads)
      const { port, calls } = handoffPort({ channels: tracked.channels, turn: trackedTurn_.turn })
      const counters = emptyOperationCounters()
      const resolution = await withOperationCounters(counters, () =>
        resolveLeadHandoffSupply(port, 'workspace-1', TASK, SESSION)
      )

      expect(resolution.status).toBe('resolved')
      if (resolution.status !== 'resolved') return
      expect(resolution.channelId).toBe(CHANNEL_ID)
      expect(resolution.leadTurn?.state).toBe(expectedState)
      expect(resolution.leadTurn?.canCancel).toBe(expectedCanCancel)
      expect([calls.lead, calls.channels, calls.turn]).toEqual([1, 1, 1])

      // One linear channel pass: each channel is inspected once, and only the
      // lead's direct channels reach the task and lifecycle predicates.
      expect(readCount(tracked.reads, 'kind')).toBe(LARGE)
      expect(readCount(tracked.reads, 'agentId')).toBe(directAgents)
      expect(readCount(tracked.reads, 'taskId')).toBe(leadDirect)
      expect(readCount(tracked.reads, 'lifecycleState')).toBeLessThanOrEqual(leadDirect)
      expect(readCount(tracked.reads, 'id')).toBe(1)
      expect(readTotal(tracked.reads)).toBeLessThanOrEqual(
        LARGE + directAgents + leadDirect * 2 + 1
      )

      // Every projected turn field is read once; no nested object is read twice.
      expect(readCount(trackedTurn_.reads, 'intentId')).toBe(1)
      expect(readCount(trackedTurn_.reads, 'dispatchId')).toBe(1)
      expect(readCount(trackedTurn_.reads, 'attemptId')).toBe(1)
      expect(readCount(trackedTurn_.reads, 'state')).toBe(1)
      expect(readCount(trackedTurn_.reads, 'runtimeSessionId')).toBe(1)
      expect(readCount(trackedTurn_.reads, 'handoffTarget')).toBe(1)
      expect(readCount(trackedTurn_.reads, 'observedTarget')).toBe(1)
      expect(readCount(trackedTurn_.reads, 'handoffTarget.runtimeSessionId')).toBe(1)
      expect(readCount(trackedTurn_.reads, 'handoffTarget.taskId')).toBe(1)
      expect(readCount(trackedTurn_.reads, 'handoffTarget.observedGeneration')).toBe(1)
      expect(readCount(trackedTurn_.reads, 'observedTarget.sessionId')).toBe(1)
      expect(readCount(trackedTurn_.reads, 'observedTarget.taskId')).toBe(1)

      expect(tracked.filterCalls()).toBe(0)
      expect(counters.arrayOps).toBe(0)
      expect(counters.filterOps).toBe(0)
      expect(counters.includesOps).toBe(0)
      expect(counters.jsonParse).toBe(0)
      expect(counters.jsonStringify).toBe(0)
    }
  })

  test('ambiguous selection fails closed at the second match without scanning the rest', async () => {
    const filler = makeChannels(LARGE, undefined)
    const channels = [LINKED_CHANNEL, SECOND_LINKED_CHANNEL, ...filler]
    const tracked = trackedChannels(channels)
    const { port, calls } = handoffPort({ channels: tracked.channels, turn: makeTurn('running') })
    const counters = emptyOperationCounters()
    const resolution = await withOperationCounters(counters, () =>
      resolveLeadHandoffSupply(port, 'workspace-1', TASK, SESSION)
    )
    expect(resolution).toMatchObject({
      status: 'unresolved',
      reason: 'ambiguous-channels',
      leadAgent: { id: LEAD.id },
    })
    expect(readCount(tracked.reads, 'kind')).toBe(2)
    expect(readCount(tracked.reads, 'agentId')).toBe(2)
    expect(readCount(tracked.reads, 'taskId')).toBe(2)
    expect(readCount(tracked.reads, 'lifecycleState')).toBe(2)
    expect(readCount(tracked.reads, 'id')).toBe(0)
    expect(readTotal(tracked.reads)).toBe(8)
    expect([calls.lead, calls.channels, calls.turn]).toEqual([1, 1, 0])
    expect(tracked.filterCalls()).toBe(0)
    expect(counters.arrayOps).toBe(0)
    expect(counters.jsonParse).toBe(0)
    expect(counters.jsonStringify).toBe(0)
  })

  test('a large channel set with no lead channel fails closed without projection work', async () => {
    const tracked = trackedChannels(makeChannels(LARGE, undefined))
    const turn = trackedTurn(makeTurn('running'))
    const { port, calls } = handoffPort({ channels: tracked.channels, turn: turn.turn })
    const counters = emptyOperationCounters()
    const resolution = await withOperationCounters(counters, () =>
      resolveLeadHandoffSupply(port, 'workspace-1', TASK, SESSION)
    )
    expect(resolution).toMatchObject({
      status: 'unresolved',
      reason: 'no-channel',
      leadAgent: { id: LEAD.id, isWorkspaceLead: true, lifecycleState: 'active' },
    })
    expect(readCount(tracked.reads, 'kind')).toBe(LARGE)
    expect(readCount(tracked.reads, 'id')).toBe(0)
    expect(readTotal(turn.reads)).toBe(0)
    expect([calls.lead, calls.channels, calls.turn]).toEqual([1, 1, 0])
    expect(counters.arrayOps).toBe(0)
  })

  test('a session without a task link costs zero reads, allocations, or parsing', async () => {
    const { port, calls } = handoffPort({ channels: [], turn: null })
    const counters = emptyOperationCounters()
    const resolution = await withOperationCounters(counters, () =>
      resolveLeadHandoffSupply(port, 'workspace-1', undefined, undefined)
    )
    expect(resolution).toEqual({ status: 'unresolved', reason: 'no-link' })
    expect([calls.lead, calls.channels, calls.turn]).toEqual([0, 0, 0])
    expect(counters.arrayOps).toBe(0)
    expect(counters.jsonParse).toBe(0)
    expect(counters.jsonStringify).toBe(0)
  })

  test('a turn retained for another session is dropped before projection or copying', async () => {
    const channels = makeChannels(100, 93)
    const tracked = trackedTurn(
      makeTurn('running', {
        handoffTarget: {
          runtimeSessionId: 'session-other',
          taskId: TASK,
          observedGeneration: 3,
        },
      })
    )
    const { port } = handoffPort({ channels, turn: tracked.turn })
    const counters = emptyOperationCounters()
    const resolution = await withOperationCounters(counters, () =>
      resolveLeadHandoffSupply(port, 'workspace-1', TASK, SESSION)
    )
    expect(resolution).toEqual({
      status: 'resolved',
      leadAgent: { id: LEAD.id, isWorkspaceLead: true, lifecycleState: 'active' },
      channelId: CHANNEL_ID,
    })
    expect(readCount(tracked.reads, 'handoffTarget')).toBe(1)
    expect(readCount(tracked.reads, 'handoffTarget.runtimeSessionId')).toBe(1)
    expect(readCount(tracked.reads, 'handoffTarget.taskId')).toBe(0)
    expect(readCount(tracked.reads, 'dispatchId')).toBe(0)
    expect(readCount(tracked.reads, 'state')).toBe(0)
    expect(readCount(tracked.reads, 'observedTarget')).toBe(0)
    expect(counters.arrayOps).toBe(0)
    expect(counters.jsonParse).toBe(0)
  })

  test('an explicit null target from a decoded response is treated as unbound', async () => {
    const { port, calls } = handoffPort({
      channels: [LINKED_CHANNEL],
      turn: makeTurn('running', { handoffTarget: null }),
    })
    expect(await resolveLeadHandoffSupply(port, 'workspace-1', TASK, SESSION)).toEqual({
      status: 'resolved',
      leadAgent: { id: LEAD.id, isWorkspaceLead: true, lifecycleState: 'active' },
      channelId: CHANNEL_ID,
    })
    expect([calls.lead, calls.channels, calls.turn]).toEqual([1, 1, 1])
  })

  test('projection copies known fields once, keeps stable key order, and strips server-only extras', async () => {
    const raw = makeTurn('running', {
      reasonCode: 'server-only-reason',
      targetObservation: { intentId: 'server-only-observation' },
      secret: 'server-only-secret',
    })
    const tracked = trackedTurn(raw)
    const { port } = handoffPort({ channels: makeChannels(20, 13), turn: tracked.turn })
    const resolution = await resolveLeadHandoffSupply(port, 'workspace-1', TASK, SESSION)
    expect(resolution.status).toBe('resolved')
    if (resolution.status !== 'resolved') return
    const turn = resolution.leadTurn
    expect(turn).toBeDefined()
    expect(Object.keys(resolution)).toEqual(['status', 'leadAgent', 'channelId', 'leadTurn'])
    expect(Object.keys(resolution.leadAgent)).toEqual(['id', 'isWorkspaceLead', 'lifecycleState'])
    expect(Object.keys(turn!)).toEqual([
      'intentId',
      'agentId',
      'dispatchId',
      'attemptId',
      'state',
      'canCancel',
      'executionRuntimeSessionId',
      'observedTarget',
      'handoffTarget',
    ])
    expect(Object.keys(turn!.observedTarget!)).toEqual(['sessionId', 'taskId'])
    expect(Object.keys(turn!.handoffTarget!)).toEqual([
      'runtimeSessionId',
      'taskId',
      'observedGeneration',
    ])
    expect('reasonCode' in turn!).toBe(false)
    expect('targetObservation' in turn!).toBe(false)
    expect('secret' in turn!).toBe(false)

    // The returned nested facts are copies, isolated from later source mutation.
    expect(turn!.handoffTarget).not.toBe(tracked.handoffTarget)
    expect(turn!.observedTarget).not.toBe(tracked.observedTarget)
    tracked.handoffTarget.observedGeneration = 99
    tracked.observedTarget.sessionId = 'session-mutated'
    expect(turn!.handoffTarget?.observedGeneration).toBe(3)
    expect(turn!.observedTarget?.sessionId).toBe('ses_01JABCDEF0123456789ABCDEFG')
  })

  test('absent optional turn fields stay omitted instead of materializing undefined keys', async () => {
    const minimal = {
      intentId: 'intent-minimal',
      state: 'completed',
      handoffTarget: { runtimeSessionId: 'session-1', observedGeneration: 1 },
    }
    const { port } = handoffPort({ channels: makeChannels(10, 3), turn: minimal })
    const resolution = await resolveLeadHandoffSupply(port, 'workspace-1', TASK, SESSION)
    expect(resolution.status).toBe('resolved')
    if (resolution.status !== 'resolved') return
    expect(Object.keys(resolution.leadTurn!)).toEqual([
      'intentId',
      'agentId',
      'state',
      'canCancel',
      'handoffTarget',
    ])
    expect(Object.keys(resolution.leadTurn!.handoffTarget!)).toEqual([
      'runtimeSessionId',
      'observedGeneration',
    ])
    expect(resolution.leadTurn!.canCancel).toBe(false)
    expect('dispatchId' in resolution.leadTurn!).toBe(false)
    expect('observedTarget' in resolution.leadTurn!).toBe(false)
  })

  test('cancel receipt reads each source field once, copies its target, and keeps order', async () => {
    const previous = {
      intentId: 'intent-before-cancel',
      agentId: LEAD.id,
      dispatchId: 'dispatch_11111111111111111111111111111111',
      state: 'running' as const,
      canCancel: true,
      handoffTarget: { runtimeSessionId: 'session-1', taskId: TASK, observedGeneration: 3 },
    }
    const nextReads: ReadCounts = {}
    const targetReads: ReadCounts = {}
    const target = trackReads(
      { runtimeSessionId: 'session-1', taskId: TASK, observedGeneration: 3 },
      targetReads,
      'target.'
    )
    const next = trackReads(
      {
        schemaVersion: 'adea-lead-turn/v1' as const,
        messageId: 'message-1',
        intentId: 'intent-after-cancel',
        state: 'cancelled' as const,
        availability: 'available' as const,
        dispatchId: previous.dispatchId,
        attemptId: 'attempt_22222222222222222222222222222222',
        handoffTarget: target,
      },
      nextReads
    )
    const counters = emptyOperationCounters()
    const receipt = await withOperationCounters(counters, () =>
      applyLeadTurnCancelReceipt(previous, next)
    )
    expect(receipt).toEqual({
      intentId: 'intent-after-cancel',
      agentId: LEAD.id,
      dispatchId: previous.dispatchId,
      attemptId: 'attempt_22222222222222222222222222222222',
      state: 'cancelled',
      canCancel: false,
      handoffTarget: { runtimeSessionId: 'session-1', taskId: TASK, observedGeneration: 3 },
    })
    expect(Object.keys(receipt)).toEqual([
      'intentId',
      'agentId',
      'dispatchId',
      'attemptId',
      'state',
      'canCancel',
      'handoffTarget',
    ])
    expect(nextReads.intentId).toBe(1)
    expect(nextReads.dispatchId).toBe(1)
    expect(nextReads.attemptId).toBe(1)
    expect(nextReads.state).toBe(1)
    expect(nextReads.handoffTarget).toBe(1)
    expect(targetReads['target.runtimeSessionId']).toBe(1)
    expect(targetReads['target.taskId']).toBe(1)
    expect(targetReads['target.observedGeneration']).toBe(1)
    expect(receipt.handoffTarget).not.toBe(target)
    target.observedGeneration = 77
    expect(receipt.handoffTarget?.observedGeneration).toBe(3)
    expect(counters.arrayOps).toBe(0)
    expect(counters.jsonParse).toBe(0)
    expect(counters.jsonStringify).toBe(0)
  })

  test('admission request reads input and receipt target once and returns an isolated copy', async () => {
    const inputReads: ReadCounts = {}
    const input = trackReads(
      {
        workspaceId: 'workspace-1',
        channelId: CHANNEL_ID,
        runtimeSessionId: 'session-1',
        taskId: TASK,
        expectedGeneration: 3,
      },
      inputReads
    )
    const targetReads: ReadCounts = {}
    const target = trackReads(
      {
        runtimeSessionId: 'session-1',
        taskId: TASK,
        observedGeneration: 3,
        secret: 'server-only-target-field',
      },
      targetReads,
      'target.'
    )
    const { port, calls } = handoffPort({
      channels: [],
      turn: null,
      response: {
        message: { id: 'message-1' },
        leadTurn: { intentId: 'intent-1', handoffTarget: target },
      },
    })
    const counters = emptyOperationCounters()
    const confirmation = await withOperationCounters(counters, () =>
      requestLeadHandoff(port, input)
    )
    expect(confirmation).toEqual({
      intentId: 'intent-1',
      messageId: 'message-1',
      channelId: CHANNEL_ID,
      handoffTarget: {
        runtimeSessionId: 'session-1',
        taskId: TASK,
        observedGeneration: 3,
      },
    })
    expect(Object.keys(confirmation)).toEqual([
      'intentId',
      'messageId',
      'channelId',
      'handoffTarget',
    ])
    expect(Object.keys(confirmation.handoffTarget)).toEqual([
      'runtimeSessionId',
      'taskId',
      'observedGeneration',
    ])
    expect('secret' in confirmation.handoffTarget).toBe(false)
    expect(confirmation.handoffTarget).not.toBe(target)
    target.observedGeneration = 88
    expect(confirmation.handoffTarget.observedGeneration).toBe(3)
    for (const field of [
      'workspaceId',
      'channelId',
      'runtimeSessionId',
      'taskId',
      'expectedGeneration',
    ]) {
      expect(inputReads[field]).toBe(1)
    }
    expect(targetReads['target.runtimeSessionId']).toBe(1)
    expect(targetReads['target.taskId']).toBe(1)
    expect(targetReads['target.observedGeneration']).toBe(1)
    expect(calls.createMessage).toBe(1)
    expect(counters.arrayOps).toBe(0)
    expect(counters.jsonParse).toBe(0)
    expect(counters.jsonStringify).toBe(0)
  })

  test('cancellable states use a direct state dispatch with no array scan or allocation', async () => {
    const trueStates = ['starting', 'running', 'awaiting_input', 'cancelling', 'unknown']
    const falseStates = [
      'blocked',
      'prepared',
      'dispatch_pending',
      'completed',
      'failed',
      'cancelled',
      'timed_out',
      '',
      'not-a-state',
    ]
    const counters = emptyOperationCounters()
    await withOperationCounters(counters, () => {
      for (const state of trueStates) expect(leadTurnCanCancel(state)).toBe(true)
      for (const state of falseStates) expect(leadTurnCanCancel(state)).toBe(false)
    })
    expect(counters.arrayOps).toBe(0)
    expect(counters.includesOps).toBe(0)
    expect(counters.jsonParse).toBe(0)
    expect(counters.jsonStringify).toBe(0)
  })

  test('effect outcome mapping keeps its contract and reads a failure message once', async () => {
    let messageReads = 0
    const lost = new TypeError('lost')
    Object.defineProperty(lost, 'message', {
      configurable: true,
      get() {
        messageReads += 1
        return 'lost'
      },
    })
    const counters = emptyOperationCounters()
    await withOperationCounters(counters, async () => {
      const unknown = await sendHandoffEffect(() => Promise.reject(lost)).catch((error) => error)
      expect(unknown).toBeInstanceOf(HandoffOutcomeUnknownError)
      expect(unknown.message).toBe('lost')
      expect(unknown.cause).toBe(lost)
      const refused = new ApiClientError('Forbidden', 403)
      expect(await sendHandoffEffect(() => Promise.reject(refused)).catch((error) => error)).toBe(
        refused
      )
      expect(await sendHandoffEffect(() => Promise.resolve(7))).toBe(7)
      const unconfirmed = await confirmHandoffEffect(() =>
        Promise.reject(new ApiClientError('Not found', 404))
      ).catch((error) => error)
      expect(unconfirmed).toBeInstanceOf(HandoffOutcomeUnknownError)
      expect(unconfirmed.message).toBe('its status could not be read: Not found')
      expect(isUncertainTransportFailure(new DOMException('aborted', 'AbortError'))).toBe(true)
      expect(isUncertainTransportFailure(new DOMException('slow', 'TimeoutError'))).toBe(true)
      expect(isUncertainTransportFailure(new TypeError('offline'))).toBe(true)
      expect(isUncertainTransportFailure(new ApiClientError('x', 502))).toBe(true)
      expect(isUncertainTransportFailure(new ApiClientError('x', 500))).toBe(false)
      expect(isHandoffConflictError(new ApiClientError('x', 409))).toBe(true)
      expect(isHandoffConflictError(new ApiClientError('x', 404))).toBe(false)
    })
    expect(messageReads).toBe(1)
    expect(counters.arrayOps).toBe(0)
    expect(counters.jsonParse).toBe(0)
    expect(counters.jsonStringify).toBe(0)
  })

  test('ordered-scope invalidation stays O(1) with no collection or parse work', async () => {
    const counters = emptyOperationCounters()
    let staleApplied = 0
    await withOperationCounters(counters, () => {
      for (let index = 0; index < 1000; index += 1) {
        const scope = createOrderedScope()
        const read = scope.begin()
        scope.begin()
        if (scope.isCurrent(read)) staleApplied += 1
        if (scope.current() !== 2) throw new Error('scope epoch did not advance monotonically')
      }
    })
    expect(staleApplied).toBe(0)
    expect(counters.arrayOps).toBe(0)
    expect(counters.jsonParse).toBe(0)
    expect(counters.jsonStringify).toBe(0)
  })
})
