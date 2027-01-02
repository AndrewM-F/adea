// Correctness, equivalence, formatting and operation bounds for Home's remote projections and
// reads. Unchanged snapshots reuse projections, changed inputs invalidate, and large fixtures stay
// linear in reads/parses instead of re-scanning or re-cloning their rows.
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'
import type { AgentSummary, ChannelSummary, OpenedMessage, TaskSummary } from '@adea-ai/types'
import { mergeMachineUsage } from '@adea-ai/workspace-ui/machine-usage'
import type { MachineUsage } from '@adea-ai/workspace-ui/platform'
import type { TaskOverviewItem } from '@adea-ai/workspace-ui/task-overview-model'

import { limitUsage } from '../src/lib/home-data'

const refusal = (status: number) =>
  new ApiClientError('Refused', status, { error: { code: 'refused', message: 'Refused' } } as never)

type Counter = {
  reads: number
  numeric: number
  lengths: number
  props: Record<string, number>
}
const readCounter = (): Counter => ({ reads: 0, numeric: 0, lengths: 0, props: {} })
function counted<T>(value: T, counter: Counter): T {
  if (value === null || typeof value !== 'object') return value
  return new Proxy(value as never, {
    get(target, property, receiver) {
      if (typeof property === 'string') {
        counter.reads += 1
        counter.props[property] = (counter.props[property] ?? 0) + 1
        if (/^\d+$/.test(property)) counter.numeric += 1
        if (property === 'length') counter.lengths += 1
      }
      const result = Reflect.get(target, property, receiver)
      return result !== null && typeof result === 'object' ? counted(result, counter) : result
    },
  }) as T
}
const reset = (counter: Counter) => {
  counter.reads = 0
  counter.numeric = 0
  counter.lengths = 0
  counter.props = {}
}
const withDateParse = <T>(run: () => T) => {
  const original = Date.parse
  let parses = 0
  Date.parse = function (value: string) {
    parses += 1
    return original(value)
  }
  try {
    return { value: run(), parses }
  } finally {
    Date.parse = original
  }
}

const NOW = Date.parse('2026-12-24T12:00:00.000Z')
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString()

type OverviewSpec = Readonly<{
  id: string
  status: TaskOverviewItem['status']
  updatedAt?: string
  lifecycleState?: TaskSummary['lifecycleState']
  agentId?: string
  followUps?: TaskSummary['followUps']
}>
const overview = ({
  id,
  status,
  updatedAt = iso(0),
  lifecycleState = 'in_progress',
  agentId,
  followUps,
}: OverviewSpec): TaskOverviewItem =>
  ({
    id,
    title: `Task ${id}`,
    status,
    priority: 'normal',
    updatedAt,
    createdAt: iso(-86_400_000),
    task: {
      id,
      title: `Task ${id}`,
      lifecycleState,
      ...(agentId === undefined ? {} : { agentId }),
      ...(followUps === undefined ? {} : { followUps }),
    },
  }) as unknown as TaskOverviewItem
const followUp = (id: string, dueAt: string) => ({
  id,
  title: `Check ${id}`,
  dueAt,
  state: 'scheduled' as const,
  author: 'agent' as const,
  createdAt: iso(-10_000),
})

const sameDayReference = (updatedAt: string, now: number) =>
  new Date(updatedAt).toDateString() === new Date(now).toDateString()
const referenceActivity = (tasks: readonly TaskOverviewItem[], now: number) => ({
  working: tasks.filter((task) => task.status === 'working').length,
  needsInput: tasks.filter((task) => task.status === 'needs_input').length,
  resolvedToday: tasks.filter(
    (task) => task.task.lifecycleState === 'completed' && sameDayReference(task.updatedAt, now)
  ).length,
})
const referenceWaiting = (tasks: readonly TaskOverviewItem[]) =>
  tasks
    .filter((task) => task.status === 'needs_input')
    .toSorted((left, right) => Date.parse(left.updatedAt) - Date.parse(right.updatedAt))
const referenceAvailability = (
  agents: readonly AgentSummary[],
  tasks: readonly TaskOverviewItem[]
) => {
  const active = agents.filter(
    (agent) =>
      agent.lifecycleState === 'active' && (!agent.external || agent.external.state === 'ready')
  )
  const busy = new Set(
    tasks.filter((task) => task.status === 'working').map((task) => task.task.agentId)
  )
  return {
    active,
    ready: active.filter((agent) => agent.profile.state === 'available'),
    working: active.filter((agent) => busy.has(agent.id)),
  }
}
const referenceChecks = (tasks: readonly TaskOverviewItem[]) =>
  tasks
    .flatMap((task) => {
      if (task.status === 'resolved') return []
      const followUps = task.task.followUps
      if (!followUps) return []
      let next: (typeof followUps)[number] | undefined
      for (const entry of followUps) {
        if (entry.state !== 'scheduled') continue
        if (!next || entry.dueAt.localeCompare(next.dueAt) < 0) next = entry
      }
      return next ? [{ task, title: next.title, dueAt: next.dueAt }] : []
    })
    .toSorted((left, right) => Date.parse(left.dueAt) - Date.parse(right.dueAt))
const referenceBriefingText = (body: string) => {
  const ESCAPED = 0xe000
  return body
    .replace(/\\([!-/:-@[-`{-~])/g, (_, mark: string) =>
      String.fromCharCode(ESCAPED + mark.charCodeAt(0))
    )
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .map((line) => line.replace(/^\s*[-*]\s+/, ''))
    .join(' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]+/g, '')
    .replace(/[\ue021-\ue07e]/g, (kept) => String.fromCharCode(kept.charCodeAt(0) - ESCAPED))
    .replace(/\s+/g, ' ')
    .trim()
}
const referenceUsageRows = (machines: readonly MachineUsage[], now: number) =>
  mergeMachineUsage([], machines).machines.map((machine) => ({
    machineId: machine.machineId,
    name: machine.name,
    status: machine.status,
    ...(machine.observedAt ? { observedAt: machine.observedAt } : {}),
    usage: limitUsage(machine.accounts, now).map((usage, index) => ({
      ...usage,
      id: `${machine.machineId}:${usage.id}:${index}`,
    })),
  }))
const referenceTightest = (machines: readonly ReturnType<typeof referenceUsageRows>[number][]) =>
  machines
    .flatMap((machine) => machine.usage)
    .filter((usage) => usage.percentLeft !== undefined)
    .toSorted((left, right) => left.percentLeft! - right.percentLeft!)[0]

const lead = {
  id: 'octy',
  name: 'Octy',
  isWorkspaceLead: true,
  lifecycleState: 'active',
  profile: { state: 'available' },
} as unknown as AgentSummary
const leadChat = {
  id: 'chn_1',
  kind: 'direct_agent',
  agentId: 'octy',
  lifecycleState: 'active',
  title: 'Direct',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-24T11:00:00.000Z',
} as unknown as ChannelSummary

type WorkspaceFixture = { id: string; name?: string; deletionPending?: boolean }
type MessagePage = Readonly<{ messages: readonly OpenedMessage[]; nextBeforeSequence?: number }>
let workspaces: WorkspaceFixture[] = []
let access = new Map<string, string | Error>()
let agentsByWorkspace = new Map<string, AgentSummary[] | Error>()
let channelsByWorkspace = new Map<string, ChannelSummary[] | Error>()
let messagesByWorkspace = new Map<
  string,
  ((page: { beforeSequence?: number }) => MessagePage) | Error
>()
const calls = { listWorkspaces: 0, listAgents: 0, listChannels: 0, listMessages: 0, connect: 0 }
let listWorkspacesGate: Promise<void> | undefined
let listMessagesGate: Promise<void> | undefined
const client = {
  listWorkspaces: async () => {
    calls.listWorkspaces += 1
    if (listWorkspacesGate) await listWorkspacesGate
    return workspaces
  },
  listAgents: async (workspaceId: string) => {
    calls.listAgents += 1
    const value = agentsByWorkspace.get(workspaceId)
    if (value instanceof Error) throw value
    return value ?? []
  },
  listChannels: async (workspaceId: string) => {
    calls.listChannels += 1
    const value = channelsByWorkspace.get(workspaceId)
    if (value instanceof Error) throw value
    return value ?? []
  },
  listMessages: async (
    workspaceId: string,
    _channelId: string,
    page: { beforeSequence?: number }
  ): Promise<MessagePage> => {
    calls.listMessages += 1
    if (listMessagesGate) await listMessagesGate
    const value = messagesByWorkspace.get(workspaceId)
    if (value instanceof Error) throw value
    return value ? value(page) : { messages: [] }
  },
}
void mock.module('../src/lib/remote-client', () => ({ remoteClient: () => client }))
void mock.module('../src/lib/remote-relay', () => ({
  connectRemoteWorkspace: async (workspace: { id: string }) => {
    calls.connect += 1
    const value = access.get(workspace.id)
    if (value instanceof Error) throw value
    return value ?? 'connected'
  },
}))

const {
  agentAvailability,
  briefingText,
  latestBrief,
  loadRemoteBriefing,
  loadRemoteUsage,
  remoteUsageRows,
  scheduledChecks,
  taskActivity,
  tightestUsage,
  waitingTasks,
} = await import('../src/lib/remote-home')
const { RemoteSignedOutError } = await import('../src/lib/remote-machines')

beforeEach(() => {
  workspaces = []
  access = new Map()
  agentsByWorkspace = new Map()
  channelsByWorkspace = new Map()
  messagesByWorkspace = new Map()
  calls.listWorkspaces = 0
  calls.listAgents = 0
  calls.listChannels = 0
  calls.listMessages = 0
  calls.connect = 0
  listWorkspacesGate = undefined
  listMessagesGate = undefined
})

const briefMessage = (id: string, bodyText?: string, extra: Partial<OpenedMessage> = {}) =>
  ({
    id,
    sender: { kind: 'system', systemId: 'octy.brief' },
    ...(bodyText === undefined ? {} : { bodyText }),
    createdAt: iso(-60_000),
    ...extra,
  }) as OpenedMessage
const humanMessage = (id: string, extra: Partial<OpenedMessage> = {}) =>
  ({
    id,
    sender: { kind: 'human' },
    bodyText: `Message ${id}`,
    createdAt: iso(-60_000),
    ...extra,
  }) as OpenedMessage
const pageOf = (messages: OpenedMessage[]): MessagePage => ({ messages })

function accountForWorkspace(workspaceId: string, messages: OpenedMessage[]) {
  workspaces.push({ id: workspaceId, name: workspaceId })
  access.set(workspaceId, 'connected')
  agentsByWorkspace.set(workspaceId, [lead])
  channelsByWorkspace.set(workspaceId, [leadChat])
  messagesByWorkspace.set(workspaceId, () => pageOf(messages))
}

describe('task projections', () => {
  test('taskActivity matches the previous scans for day boundaries, offsets and invalid dates', () => {
    const tasks = [
      overview({ id: 'working', status: 'working' }),
      overview({ id: 'waiting', status: 'needs_input' }),
      overview({ id: 'done-today', status: 'resolved', lifecycleState: 'completed' }),
      overview({
        id: 'done-offset',
        status: 'resolved',
        lifecycleState: 'completed',
        updatedAt: '2026-12-24T23:30:00-08:00',
      }),
      overview({
        id: 'done-yesterday',
        status: 'resolved',
        lifecycleState: 'completed',
        updatedAt: '2026-12-23T22:00:00.000Z',
      }),
      overview({
        id: 'cancelled-today',
        status: 'resolved',
        lifecycleState: 'cancelled',
      }),
      overview({
        id: 'invalid',
        status: 'resolved',
        lifecycleState: 'completed',
        updatedAt: 'bad',
      }),
    ]
    expect(taskActivity(tasks, NOW)).toEqual(referenceActivity(tasks, NOW))
    for (const now of [NOW, NOW + 3_600_000, NOW - 14 * 3_600_000, Number.NaN]) {
      expect(taskActivity(tasks, now)).toEqual(referenceActivity(tasks, now))
    }
    const values = [NOW, NOW + 60_000, NOW + 12 * 3_600_000, NOW + 86_400_000]
    for (const value of values) {
      for (const task of tasks) {
        const updated = overview({
          id: task.id,
          status: task.status,
          updatedAt: new Date(value + (task.id.length - 5) * 1_000_000).toISOString(),
          lifecycleState: 'completed',
        })
        expect(taskActivity([updated], value).resolvedToday).toBe(
          referenceActivity([updated], value).resolvedToday
        )
      }
    }
  })

  test('taskActivity reuses an unchanged snapshot and invalidates by list or day', () => {
    const tasks = [
      overview({ id: 'a', status: 'working' }),
      overview({ id: 'b', status: 'resolved', lifecycleState: 'completed' }),
    ]
    const first = taskActivity(tasks, NOW)
    expect(taskActivity(tasks, NOW)).toBe(first)
    expect(taskActivity(tasks, NOW + 3_600_000)).toBe(first)
    expect(taskActivity(tasks, NOW + 86_400_000)).not.toBe(first)
    expect(taskActivity(tasks.slice(), NOW)).toEqual(first)
    expect(tasks.map(({ id }) => id)).toEqual(['a', 'b'])
  })

  test('taskActivity scans each item once and takes no input reads on a warm snapshot', () => {
    const count = 1200
    const counter = readCounter()
    const raw = Array.from({ length: count }, (_, index) =>
      overview({
        id: String(index),
        status: index % 5 === 0 ? 'needs_input' : index % 2 === 0 ? 'working' : 'on_hold',
        lifecycleState: index % 5 === 0 ? 'completed' : 'in_progress',
        updatedAt: iso(-index * 60_000),
      })
    )
    const tasks = counted(raw, counter)
    reset(counter)
    const first = withDateParse(() => taskActivity(tasks, NOW))
    expect(first.value).toEqual(referenceActivity(raw, NOW))
    expect(first.parses).toBeLessThanOrEqual(Math.ceil(count / 5) + 2)
    expect(counter.numeric).toBe(count)
    expect(counter.props.status).toBe(count)
    reset(counter)
    const warm = withDateParse(() => taskActivity(tasks, NOW))
    expect(warm.value).toBe(first.value)
    expect(warm.parses).toBe(0)
    expect(counter.reads).toBe(0)
  })

  test('waitingTasks matches the stable date sort and invalidates by list', () => {
    const tasks = [
      overview({ id: 'one', status: 'needs_input', updatedAt: iso(-1000) }),
      overview({ id: 'zero', status: 'needs_input', updatedAt: iso(-2000) }),
      overview({ id: 'tie-a', status: 'needs_input', updatedAt: iso(-2000) }),
      overview({ id: 'other', status: 'working', updatedAt: iso(-3000) }),
      overview({ id: 'tie-b', status: 'needs_input', updatedAt: iso(-2000) }),
      overview({ id: 'invalid', status: 'needs_input', updatedAt: 'bad' }),
    ]
    expect(waitingTasks(tasks).map(({ id }) => id)).toEqual(
      referenceWaiting(tasks).map(({ id }) => id)
    )
    const first = waitingTasks(tasks)
    expect(waitingTasks(tasks)).toBe(first)
    expect(waitingTasks(tasks.slice())).toEqual(first)
    expect(waitingTasks(tasks.slice())).not.toBe(first)
    expect(tasks.map(({ id }) => id)).toEqual(['one', 'zero', 'tie-a', 'other', 'tie-b', 'invalid'])
  })

  test('waitingTasks parses each waiting timestamp once and caches unchanged work', () => {
    const count = 800
    const raw = Array.from({ length: count }, (_, index) =>
      overview({
        id: String(index),
        status: 'needs_input',
        updatedAt: iso((index % 100) * 60_000),
      })
    )
    const counter = readCounter()
    const tasks = counted(raw, counter)
    reset(counter)
    const first = withDateParse(() => waitingTasks(tasks))
    expect(first.value.map(({ id }) => id)).toEqual(referenceWaiting(raw).map(({ id }) => id))
    expect(first.parses).toBe(count)
    expect(counter.numeric).toBe(count)
    expect(counter.props.updatedAt).toBe(count)
    reset(counter)
    const second = withDateParse(() => waitingTasks(tasks))
    expect(second.value).toBe(first.value)
    expect(second.parses).toBe(0)
    expect(counter.reads).toBe(0)
  })

  test('agentAvailability matches the previous filters and reuses busy work', () => {
    const agents = [
      { id: 'ready', name: 'Ready', lifecycleState: 'active', profile: { state: 'available' } },
      {
        id: 'external',
        name: 'External',
        lifecycleState: 'active',
        external: { state: 'ready' },
        profile: { state: 'available' },
      },
      {
        id: 'blocked',
        name: 'Blocked',
        lifecycleState: 'active',
        external: { state: 'pending' },
        profile: { state: 'available' },
      },
      {
        id: 'archived',
        name: 'Archived',
        lifecycleState: 'archived',
        profile: { state: 'available' },
      },
      { id: 'busy', name: 'Busy', lifecycleState: 'active', profile: { state: 'unavailable' } },
    ] as unknown as AgentSummary[]
    const tasks = [
      overview({ id: 'a', status: 'working', agentId: 'busy' }),
      overview({ id: 'b', status: 'needs_input', agentId: 'ready' }),
    ]
    const actual = agentAvailability(agents, tasks)
    expect(actual).toEqual(referenceAvailability(agents, tasks))
    expect(agentAvailability(agents, tasks)).toBe(actual)
    expect(agentAvailability(agents.slice(), tasks)).not.toBe(actual)

    const taskCounter = readCounter()
    const agentCounter = readCounter()
    const countedTasks = counted(tasks, taskCounter)
    const countedAgents = counted(agents, agentCounter)
    reset(taskCounter)
    reset(agentCounter)
    const first = agentAvailability(countedAgents, countedTasks)
    expect(taskCounter.props.status).toBe(tasks.length)
    expect(agentCounter.props.lifecycleState).toBe(agents.length)
    expect(agentAvailability(countedAgents, countedTasks)).toBe(first)
    reset(taskCounter)
    reset(agentCounter)
    const nextAgents = counted(agents.slice(), agentCounter)
    agentAvailability(nextAgents, countedTasks)
    // A new agent list still reuses the busy task set from the unchanged task snapshot.
    expect(taskCounter.reads).toBe(0)
    expect(agentCounter.props.lifecycleState).toBe(agents.length)
  })

  test('scheduledChecks matches the stable due sort and caches per snapshot', () => {
    const tasks = [
      overview({
        id: 'later',
        status: 'on_hold',
        followUps: [followUp('f1', iso(7_200_000))],
      }),
      overview({
        id: 'soon',
        status: 'ready_for_review',
        followUps: [followUp('f2', iso(3_600_000)), followUp('f3', iso(9_000_000))],
      }),
      overview({
        id: 'tie',
        status: 'on_hold',
        followUps: [followUp('f4', iso(3_600_000))],
      }),
      overview({
        id: 'resolved',
        status: 'resolved',
        lifecycleState: 'completed',
        followUps: [followUp('f5', iso(1_000))],
      }),
      overview({ id: 'none', status: 'working' }),
    ]
    expect(scheduledChecks(tasks).map(({ task, title, dueAt }) => [task.id, title, dueAt])).toEqual(
      referenceChecks(tasks).map(({ task, title, dueAt }) => [task.id, title, dueAt])
    )
    const first = scheduledChecks(tasks)
    expect(scheduledChecks(tasks)).toBe(first)
    expect(scheduledChecks(tasks.slice())).not.toBe(first)
    expect(tasks.map(({ id }) => id)).toEqual(['later', 'soon', 'tie', 'resolved', 'none'])
  })

  test('scheduledChecks parses each due date once and caches unchanged work', () => {
    const count = 600
    const raw = Array.from({ length: count }, (_, index) =>
      overview({
        id: String(index),
        status: 'on_hold',
        followUps: [followUp(`f${index}`, iso((count - index) * 60_000))],
      })
    )
    const counter = readCounter()
    const tasks = counted(raw, counter)
    reset(counter)
    const first = withDateParse(() => scheduledChecks(tasks))
    expect(first.value.map(({ task }) => task.id)).toEqual(
      referenceChecks(raw).map(({ task }) => task.id)
    )
    expect(first.parses).toBe(count)
    expect(counter.numeric).toBeLessThanOrEqual(count * 2)
    expect(counter.props.status).toBe(count)
    expect(counter.props.followUps).toBe(count)
    expect(counter.props.dueAt).toBe(count)
    reset(counter)
    const second = withDateParse(() => scheduledChecks(tasks))
    expect(second.value).toBe(first.value)
    expect(second.parses).toBe(0)
    expect(counter.reads).toBe(0)
  })
})

describe('briefing', () => {
  test('briefingText matches the original markdown normalization on edge cases and fuzz', () => {
    const samples = [
      '## Morning\n\n**Two** tasks finished.\n- See [the plan](https://localhost/x)',
      '- [api \\!3](https://localhost/3) Fix \\[login\\]\\(now\\) \\*fast\\* C\\:\\\\x',
      '- Fix sign-in - part 2\n- Then rest',
      '\n\n# heading\r\n- item\u00a0one\n* item\ntrailing   \n',
      '\\# not a heading\n\\* not a list\n\\`code\\` [link *x*](u)',
      '\ue021\ue07e # raw private use \u2028 tail',
      '',
    ]
    for (const sample of samples) expect(briefingText(sample)).toBe(referenceBriefingText(sample))
    const alphabet = [
      'a',
      'b',
      ' ',
      '\t',
      '\n',
      '\r',
      '\u2028',
      '\u00a0',
      '#',
      '-',
      '*',
      '_',
      '`',
      '[',
      ']',
      '(',
      ')',
      '\\',
      '!',
      '.',
      '\ue021',
      '\ue07e',
      'é',
    ]
    let seed = 123456789
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 0x1_0000_0000
    }
    for (let index = 0; index < 2000; index += 1) {
      let body = ''
      const length = Math.floor(random() * 24)
      for (let at = 0; at < length; at += 1)
        body += alphabet[Math.floor(random() * alphabet.length)]
      expect(briefingText(body)).toBe(referenceBriefingText(body))
    }
  })

  test('briefingText keeps one normalized line for a large multi-line brief', () => {
    const body = [
      '## Morning brief',
      ...Array.from({ length: 120 }, (_, index) => `- Update ${index}: **done** [plan](u)`),
      '### Notes',
      '*_tail_*',
    ].join('\n')
    expect(briefingText(body)).toBe(referenceBriefingText(body))
  })

  test('latestBrief skips blank or deleted briefs and reads each message once', () => {
    const messages = [
      briefMessage('old', 'Old'),
      briefMessage('new', 'New'),
      briefMessage('blank', ' \t\n'),
      briefMessage('sealed'),
      briefMessage('deleted', 'Gone', { deleted: true }),
      humanMessage('person'),
    ]
    expect(latestBrief(messages)?.id).toBe(referenceLatestBrief(messages)?.id)
    expect(
      latestBrief(messages.map((message) => ({ ...message, bodyText: ' \t\n' })))
    ).toBeUndefined()
    const counter = readCounter()
    const countedMessages = counted(messages, counter)
    reset(counter)
    expect(latestBrief(countedMessages)?.id).toBe('new')
    expect(counter.props.sender).toBeLessThanOrEqual(messages.length)
    expect(counter.props.bodyText).toBeLessThanOrEqual(4)
  })

  test('a page without a brief is scanned once, not once per lookup', async () => {
    accountForWorkspace(
      'wsp_1',
      Array.from({ length: 50 }, (_, index) => humanMessage(`m${index}`))
    )
    const counter = readCounter()
    for (const [workspaceId, items] of messagesByWorkspace) {
      const raw = items as () => MessagePage
      messagesByWorkspace.set(workspaceId, () => counted(raw(), counter))
    }
    reset(counter)
    expect(await loadRemoteBriefing()).toEqual({ state: 'none' })
    expect(counter.props.sender).toBe(50)
    expect(counter.props.kind).toBe(50)
    expect(calls.listMessages).toBe(1)
  })

  test('loadRemoteBriefing picks the newest brief and preserves tie/error rules', async () => {
    for (let index = 0; index < 20; index += 1)
      accountForWorkspace(
        `wsp_${index}`,
        [briefMessage(`b${index}`, `**Brief ${index}** [plan](x)`)].map((message) => ({
          ...message,
          createdAt: iso(-(index + 1) * 60_000),
        }))
      )
    // Two workspaces share the newest timestamp; workspace order decides.
    messagesByWorkspace.set('wsp_10', () =>
      pageOf([briefMessage('winner', '**Winner**', { createdAt: iso(0) })])
    )
    messagesByWorkspace.set('wsp_11', () =>
      pageOf([briefMessage('tie', '**Tie**', { createdAt: iso(0) })])
    )
    workspaces.push({ id: 'wsp_deleted', name: 'Deleted', deletionPending: true })
    const result = await loadRemoteBriefing()
    expect(result).toEqual({
      state: 'brief',
      brief: {
        workspaceId: 'wsp_10',
        channelId: 'chn_1',
        text: 'Winner',
        createdAt: iso(0),
      },
    })
    expect(Object.keys(result)).toEqual(['state', 'brief'])
    expect(Object.keys((result as { brief: object }).brief)).toEqual([
      'workspaceId',
      'channelId',
      'text',
      'createdAt',
    ])
    expect(calls.listAgents).toBe(20)
    expect(calls.listMessages).toBe(20)
  })

  test('locked and deleted workspaces are never read; 401 maps to signed out', async () => {
    workspaces = [
      { id: 'wsp_1', name: 'Locked' },
      { id: 'wsp_2', name: 'Deleted', deletionPending: true },
    ]
    access.set('wsp_1', 'needs_approval')
    expect(await loadRemoteBriefing()).toEqual({ state: 'locked' })
    expect(calls.listAgents).toBe(0)
    expect(calls.listChannels).toBe(0)
    expect(calls.listMessages).toBe(0)
    expect(await loadRemoteUsage()).toEqual({ machines: [], locked: true })
    expect(calls.connect).toBe(2)

    workspaces = [{ id: 'wsp_1', name: 'Home' }]
    access = new Map()
    agentsByWorkspace.set('wsp_1', [lead])
    channelsByWorkspace.set('wsp_1', [leadChat])
    messagesByWorkspace.set('wsp_1', refusal(401))
    await expect(loadRemoteBriefing()).rejects.toBeInstanceOf(RemoteSignedOutError)
    access.set('wsp_1', refusal(401))
    await expect(loadRemoteUsage()).rejects.toBeInstanceOf(RemoteSignedOutError)
  })

  test('concurrent Home reads share one workspace list and same-loader flights', async () => {
    let releaseWorkspaces!: () => void
    listWorkspacesGate = new Promise<void>((resolve) => (releaseWorkspaces = resolve))
    workspaces = [
      { id: 'wsp_1', name: 'One' },
      { id: 'wsp_2', name: 'Two' },
    ]
    access.set('wsp_1', 'needs_approval')
    access.set('wsp_2', 'needs_approval')
    const briefing = loadRemoteBriefing()
    const briefingAgain = loadRemoteBriefing()
    const usage = loadRemoteUsage()
    const usageAgain = loadRemoteUsage()
    expect(briefingAgain).toBe(briefing)
    expect(usageAgain).toBe(usage)
    releaseWorkspaces()
    expect(await Promise.all([briefing, briefingAgain, usage, usageAgain])).toEqual([
      { state: 'locked' },
      { state: 'locked' },
      { machines: [], locked: true },
      { machines: [], locked: true },
    ])
    expect(calls.listWorkspaces).toBe(1)
    expect(calls.connect).toBe(4)

    // A settled flight is not kept: the next read asks again.
    access = new Map()
    expect(await loadRemoteBriefing()).toEqual({ state: 'none' })
    expect(calls.listWorkspaces).toBe(2)
  })

  test('a failed flight is cleared and the next read retries', async () => {
    let release!: () => void
    listMessagesGate = new Promise<void>((resolve) => (release = resolve))
    accountForWorkspace('wsp_1', [])
    messagesByWorkspace.set('wsp_1', refusal(503))
    const first = loadRemoteBriefing()
    const second = loadRemoteBriefing()
    expect(second).toBe(first)
    release()
    await expect(first).rejects.toThrow('Refused')
    await expect(second).rejects.toThrow('Refused')
    listMessagesGate = undefined
    messagesByWorkspace.set('wsp_1', () => pageOf([briefMessage('b', 'Recovered')]))
    expect(await loadRemoteBriefing()).toMatchObject({ brief: { text: 'Recovered' } })
    expect(calls.listWorkspaces).toBe(2)
  })
})

const account = (accountKey: string, usedPercent: number, extra: Record<string, unknown> = {}) => ({
  provider: 'claude',
  label: 'Claude',
  source: 'Sign-in',
  detected: true,
  connected: true,
  needsConsent: false,
  acceptsKey: false,
  hasKey: false,
  state: 'ok',
  windows: [
    { id: '5h', label: '5-hour', usedPercent, resetsAt: iso(3_600_000) },
    {
      id: 'week',
      label: 'Week',
      usedPercent: (usedPercent + 20) % 100,
      resetsAt: iso(7_200_000),
    },
  ],
  fetchedAt: iso(-60_000),
  identity: 'verified',
  accountKey: accountKey.repeat(32),
  ...extra,
})
const machine = (id: string, accounts: unknown[]) =>
  ({
    machineId: id,
    name: id,
    status: 'current',
    observedAt: iso(-60_000),
    accounts,
  }) as unknown as MachineUsage

describe('usage rows', () => {
  test('remoteUsageRows equals the previous merge-and-limit projection without mutating input', () => {
    const machines = [
      machine('laptop', [
        account('a', 20),
        account('b', 90),
        account('c', 50, { sameAccountAs: 'a' }),
        account('d', 70, { state: 'expired' }),
      ]),
      machine('studio', [
        account('a', 30),
        account('b', 10),
        account('e', 40, { stale: true, fetchedAt: iso(-3_600_000) }),
        account('f', 80, { connected: false }),
      ]),
    ]
    const before = structuredClone(machines)
    const rows = remoteUsageRows(machines, NOW)
    expect(rows).toEqual(referenceUsageRows(machines, NOW))
    expect(JSON.stringify(rows)).toBe(JSON.stringify(referenceUsageRows(machines, NOW)))
    expect(machines).toEqual(before)
    expect(rows.flatMap(({ usage }) => usage.map(({ id }) => id)).length).toBe(
      new Set(rows.flatMap(({ usage }) => usage.map(({ id }) => id))).size
    )
  })

  test('tightestUsage equals the previous stable selection and caches per list', () => {
    const machines = [
      machine('a', [account('a', 20), account('b', 20)]),
      machine('b', [account('c', 80), account('d', 5)]),
    ]
    const rows = remoteUsageRows(machines, NOW)
    const expected = referenceTightest(rows)
    expect(tightestUsage(rows)).toBe(expected)
    expect(tightestUsage(rows.slice())).toBe(expected)
    expect(tightestUsage([])).toBeUndefined()
    expect(tightestUsage([])).toBeUndefined()
    const none = remoteUsageRows([machine('empty', [])], NOW)
    expect(tightestUsage(none)).toBeUndefined()
    expect(tightestUsage(none)).toBeUndefined()
  })

  test('large usage projections keep reads linear and warm selections read nothing', () => {
    const machines = Array.from({ length: 24 }, (_item, machineIndex) =>
      machine(
        `machine-${machineIndex}`,
        Array.from({ length: 16 }, (_entry, accountIndex) =>
          account(
            accountIndex < 10 ? `m${machineIndex}a${accountIndex}` : `shared${accountIndex}`,
            (machineIndex * 13 + accountIndex * 7) % 95
          )
        )
      )
    )
    const machineCounter = readCounter()
    const countedMachines = counted(machines, machineCounter)
    reset(machineCounter)
    const rows = remoteUsageRows(countedMachines, NOW)
    expect(rows.reduce((total, row) => total + row.usage.length, 0)).toBe(246)
    // Each account is visited by the merge and once by limitUsage, never cloned back over itself.
    expect(machineCounter.props.accounts).toBeLessThanOrEqual(machines.length * 2)
    expect(machineCounter.props.windows).toBeLessThanOrEqual(246 * 3 * 2)
    expect(machineCounter.lengths).toBeLessThan(2600)

    const selectionCounter = readCounter()
    const countedRows = counted(rows, selectionCounter)
    reset(selectionCounter)
    const first = tightestUsage(countedRows)
    expect(first?.id).toBe(referenceTightest(rows)?.id)
    expect(selectionCounter.props.percentLeft).toBe(246)
    reset(selectionCounter)
    const second = tightestUsage(countedRows)
    expect(second).toBe(first)
    expect(selectionCounter.reads).toBe(0)
  })
})

function referenceLatestBrief(messages: readonly OpenedMessage[]) {
  return messages.findLast((message) => {
    const sender = message.sender
    return (
      sender.kind === 'system' &&
      sender.systemId === 'octy.brief' &&
      !message.deleted &&
      typeof message.bodyText === 'string' &&
      /\S/.test(message.bodyText)
    )
  })
}

describe('Home reads on route return', () => {
  test('a new route read does not reuse a prior read from a departed workspace inventory', async () => {
    accountForWorkspace('wsp_old', [briefMessage('old', 'Old inventory')])
    let arrive!: () => void
    let release!: () => void
    const arrived = new Promise<void>((resolve) => (arrive = resolve))
    const blocked = new Promise<void>((resolve) => (release = resolve))
    // The old read already completed its inventory scan and started the messages request.
    listMessagesGate = blocked
    const original = client.listMessages
    client.listMessages = async (...args) => {
      if (args[0] === 'wsp_old') arrive()
      return original(...args)
    }
    const first = loadRemoteBriefing()
    try {
      await arrived
      workspaces = []
      accountForWorkspace('wsp_new', [briefMessage('new', 'Fresh inventory')])
      listMessagesGate = undefined
      // A different Home mount starts its own async resource while the old result is pending.
      const second = loadRemoteBriefing()
      release()
      const [old, fresh] = await Promise.all([first, second])
      expect(old).toMatchObject({
        state: 'brief',
        brief: { workspaceId: 'wsp_old', text: 'Old inventory' },
      })
      expect(fresh).toMatchObject({
        state: 'brief',
        brief: { workspaceId: 'wsp_new', text: 'Fresh inventory' },
      })
    } finally {
      release()
      client.listMessages = original
    }
  })
  test.each(['usage', 'briefing'])(
    'a later usage route read gets a fresh workspace list while the old %s list is pending',
    async (firstLoader) => {
      workspaces = [{ id: 'wsp_old' }]
      access.set('wsp_old', 'needs_approval')
      let arrive!: () => void
      let release!: () => void
      const arrived = new Promise<void>((resolve) => (arrive = resolve))
      const blocked = new Promise<void>((resolve) => (release = resolve))
      const original = client.listWorkspaces
      let reads = 0
      // Simulate the older HTTP response having captured a snapshot before its delivery.
      client.listWorkspaces = async () => {
        const snapshot = workspaces.slice()
        if (++reads === 1) {
          arrive()
          await blocked
        }
        return snapshot
      }
      const first = firstLoader === 'usage' ? loadRemoteUsage() : loadRemoteBriefing()
      try {
        await arrived
        workspaces = [{ id: 'wsp_new' }]
        access.set('wsp_new', 'no_machine')
        const second = loadRemoteUsage()
        release()
        const [old, fresh] = await Promise.all([first, second])
        expect(old).toEqual(
          firstLoader === 'usage' ? { machines: [], locked: true } : { state: 'locked' }
        )
        expect(fresh).toEqual({ machines: [], locked: false })
        expect(reads).toBe(2)
      } finally {
        release()
        client.listWorkspaces = original
      }
    }
  )

  test('a rejection from the departed route is not published by a new usage read', async () => {
    let rejectOld!: (error: Error) => void
    const blockedOld = new Promise<WorkspaceFixture[]>((_resolve, reject) => (rejectOld = reject))
    const original = client.listWorkspaces
    let reads = 0
    client.listWorkspaces = async () => (++reads === 1 ? blockedOld : workspaces)
    const departed = loadRemoteBriefing().catch((error: unknown) => error)
    try {
      await Promise.resolve()
      workspaces = [{ id: 'wsp_new' }]
      access.set('wsp_new', 'needs_approval')
      const fresh = loadRemoteUsage()
      void fresh.catch(() => undefined)
      rejectOld(refusal(503))
      expect(await departed).toBeInstanceOf(ApiClientError)
      expect(await fresh).toEqual({ machines: [], locked: true })
      expect(reads).toBe(2)
    } finally {
      rejectOld(refusal(503))
      client.listWorkspaces = original
    }
  })

  test('a rejected departed read cannot poison a later simultaneous Home mount', async () => {
    let rejectOld!: (error: Error) => void
    let releaseNew!: () => void
    const blockedOld = new Promise<WorkspaceFixture[]>((_resolve, reject) => (rejectOld = reject))
    const blockedNew = new Promise<void>((resolve) => (releaseNew = resolve))
    const original = client.listWorkspaces
    let reads = 0
    client.listWorkspaces = async () => {
      reads += 1
      if (reads === 1) return blockedOld
      if (reads === 2) await blockedNew
      return workspaces
    }
    const departed = loadRemoteBriefing()
    const rejected = departed.catch((error: unknown) => error)
    try {
      // The new route loader resumes in a later microtask while the old request is unresolved.
      await Promise.resolve()
      workspaces = [{ id: 'wsp_new' }]
      access.set('wsp_new', 'needs_approval')
      const briefing = loadRemoteBriefing()
      const briefingAgain = loadRemoteBriefing()
      const usage = loadRemoteUsage()
      const usageAgain = loadRemoteUsage()
      const fresh = Promise.all([briefing, briefingAgain, usage, usageAgain])
      void fresh.catch(() => undefined)
      rejectOld(refusal(503))
      expect(await rejected).toBeInstanceOf(ApiClientError)
      releaseNew()
      expect(await fresh).toEqual([
        { state: 'locked' },
        { state: 'locked' },
        { machines: [], locked: true },
        { machines: [], locked: true },
      ])
      expect(briefingAgain).toBe(briefing)
      expect(usageAgain).toBe(usage)
      expect(reads).toBe(2)
      expect(await loadRemoteBriefing()).toEqual({ state: 'locked' })
      expect(reads).toBe(3)
    } finally {
      rejectOld(refusal(503))
      releaseNew()
      client.listWorkspaces = original
    }
  })
})
