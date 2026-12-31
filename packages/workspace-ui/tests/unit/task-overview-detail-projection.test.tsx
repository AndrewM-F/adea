// The task detail's child jobs, steps and handoffs are a projection of one events list: read each
// child's handoff from the lead's events without rescanning the turn for every job, and keep the
// projection when an unchanged read lands.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ApiLeadTurnChild, ApiLeadTurnStatus } from '@adea-ai/api-client'
import type { TaskSummary } from '@adea-ai/types'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { TaskOverviewDetail } = await import('../../src/task-overview-detail')
const { taskOverviewItem } = await import('../../src/task-overview-model')
const { childHandoff } = await import('../../src/agent-subtask-handoff')
type AgentTasksPort = import('../../src/agent-tasks-port').AgentTasksPort

const NOW = Date.parse('2026-12-19T12:00:00.000Z')
let nextId = 0
let dispose: (() => void) | undefined

afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const taskFor = (id: string, channelId: string): TaskSummary =>
  ({
    id,
    title: `Task ${id}`,
    objective: `Objective ${id}`,
    lifecycleState: 'in_progress',
    priority: 'normal',
    conversation: { channelId },
    createdAt: '2026-12-19T10:00:00.000Z',
    updatedAt: '2026-12-19T11:00:00.000Z',
    followUps: [],
  }) as unknown as TaskSummary

const child = (index: number, overrides: Partial<ApiLeadTurnChild> = {}): ApiLeadTurnChild => ({
  delegationId: `dlg_${String(index).padStart(8, '0')}`,
  childExecutionId: `exec-${index}`,
  runtimeSessionId: `child-session-${index}`,
  role: 'worker',
  title: `Worker ${index}`,
  state: 'running',
  awaitingInput: false,
  stopRequested: false,
  acceptedAt: '2026-12-19T10:30:00.000Z',
  updatedAt: '2026-12-19T11:00:00.000Z',
  revision: 1,
  ...overrides,
})

let seq = 0
const event = (kind: RuntimeEvent['kind'], payload: unknown): RuntimeEvent => {
  seq += 1
  const id = `ev-${seq}`
  return {
    schemaVersion: 1,
    eventId: id,
    runtimeSessionId: '00000000-0000-4000-8000-000000000004',
    harnessRunId: '00000000-0000-4000-8000-000000000009',
    generation: 3,
    seq: String(seq),
    occurredAt: '2026-12-19T11:00:00.000Z',
    receivedAt: '2026-12-19T11:00:00.000Z',
    source: 'native',
    sourceEventId: id,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind,
    payload,
  } as unknown as RuntimeEvent
}

const turnFor = (intentId: string, messageId: string): ApiLeadTurnStatus =>
  ({
    schemaVersion: 'adea-lead-turn/v1',
    intentId,
    messageId,
    state: 'running',
    availability: 'available',
    dispatchId: `dispatch_${'a'.repeat(32)}`,
    executionId: `exe_${'0'.repeat(26)}`,
    attemptId: `att_${'0'.repeat(26)}`,
    selectionRef: `msel_${'a'.repeat(32)}`,
    selectionRevision: 1,
  }) as unknown as ApiLeadTurnStatus

function serve(input: {
  channelId: string
  intentId: string
  messageId: string
  children: readonly ApiLeadTurnChild[]
  events: readonly RuntimeEvent[]
}) {
  let children = input.children
  let events = input.events
  const reads = { channels: 0, statuses: 0, children: 0, events: 0 }
  const turn = turnFor(input.intentId, input.messageId)
  const client = {
    getChannelLeadTurns: async () => {
      reads.channels += 1
      return { leadTurns: [structuredClone(turn)] }
    },
    getLeadTurnStatus: async () => {
      reads.statuses += 1
      return { leadTurn: structuredClone(turn) }
    },
    getLeadTurnChildren: async () => {
      reads.children += 1
      const list = structuredClone(children)
      return {
        leadTurn: structuredClone(turn),
        childObservations: {
          availability: 'available',
          children: list,
          totalChildren: list.length,
          complete: true,
        },
      }
    },
    leadTurnEvents: () => ({
      events: async (afterSeq: number) => {
        reads.events += 1
        const page = afterSeq === 0 ? events : []
        return {
          events: page,
          nextSeq: page.length ? page.length : afterSeq,
          complete: false,
        }
      },
    }),
    listRuntimeNodes: async () => ({ nodes: [] }),
    answerLeadApproval: async () => ({}),
    answerLeadQuestion: async () => ({}),
    cancelLeadTurnChild: async () => ({}),
    messageLeadChild: async () => ({}),
    leadSessionEvents: () => ({
      events: async () => ({ events: [], nextSeq: 0, complete: true }),
    }),
  } as unknown as AgentTasksPort
  return {
    client,
    reads,
    set(next: { children?: readonly ApiLeadTurnChild[]; events?: readonly RuntimeEvent[] }) {
      if (next.children) children = next.children
      if (next.events) events = next.events
    },
  }
}

async function settle(condition: () => boolean, what: string, rounds = 3000) {
  for (let round = 0; round < rounds; round += 1) {
    await Promise.resolve()
    flush()
    if (condition()) return
  }
  throw new Error(`timed out waiting for ${what}`)
}

function show(input: {
  item: ReturnType<typeof taskOverviewItem>
  client: AgentTasksPort
  onComplete?: (item: ReturnType<typeof taskOverviewItem>) => Promise<unknown>
}) {
  const [item, setItem] = createSignal(input.item)
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <TaskOverviewDetail
        client={input.client}
        workspaceId="w-detail-projection"
        item={item()}
        now={NOW}
        position={{ label: 'Open', index: 0, total: 500 }}
        onBack={() => {}}
        onComplete={input.onComplete ?? (async () => {})}
        draft=""
        onDraft={() => {}}
        sending={false}
        onReply={async () => {}}
      />
    ),
    root
  )
  return { root, setItem }
}

const rows = (root: HTMLElement) => [
  ...root.querySelectorAll<HTMLElement>('[data-task-subtasks] li'),
]
const steps = (root: HTMLElement) => [
  ...root.querySelectorAll<HTMLElement>('[data-task-step-list] > li'),
]

test('child handoffs, rows and steps match the lead events for every child', async () => {
  const id = `a-${++nextId}`
  const children = Array.from({ length: 8 }, (_, i) => child(i))
  const events = [
    // Child 6's tool call arrives before its subagent link.
    event('tool.started', {
      callId: 'call-6',
      input: { type: 'inline', value: { objective: '  Child six objective  ' } },
    }),
    event('subagent.observed', { callId: 'subagent:dlg_00000006', parentCallId: 'call-6' }),
    event('tool.started', {
      callId: 'call-0',
      input: { type: 'inline', value: { objective: '  Ship child zero  ' } },
    }),
    event('subagent.observed', { callId: 'subagent:dlg_00000000', parentCallId: 'call-0' }),
    // The last string parent wins; the first inline objective for that parent wins.
    event('subagent.observed', {
      callId: 'subagent:dlg_00000001',
      parentCallId: 'call-1-old',
    }),
    event('tool.completed', {
      callId: 'call-1-old',
      input: { type: 'inline', value: { objective: 'Old objective' } },
    }),
    event('subagent.observed', {
      callId: 'subagent:dlg_00000001',
      parentCallId: 'call-1-new',
    }),
    event('tool.started', {
      callId: 'call-1-new',
      input: { type: 'inline', value: { task: 'Task fallback one' } },
    }),
    event('tool.completed', {
      callId: 'call-1-new',
      input: { type: 'inline', value: { objective: 'Second objective' } },
    }),
    // A later non-string parent is ignored; a null objective does not fall through to task.
    event('subagent.observed', { callId: 'subagent:dlg_00000002', parentCallId: 'call-2' }),
    event('subagent.observed', { callId: 'subagent:dlg_00000002', parentCallId: null }),
    event('tool.started', {
      callId: 'call-2',
      input: {
        type: 'inline',
        value: { objective: null, task: 'Must not use task', message: 'Must not use message' },
      },
    }),
    event('tool.started', {
      callId: 'call-2',
      input: { type: 'inline', value: { message: 'Message fallback two' } },
    }),
    // A blank objective is skipped for the next valid one.
    event('subagent.observed', { callId: 'subagent:dlg_00000003', parentCallId: 'call-3' }),
    event('tool.started', {
      callId: 'call-3',
      input: { type: 'inline', value: { objective: '   ' } },
    }),
    event('tool.completed', {
      callId: 'call-3',
      input: { type: 'inline', value: { objective: 'Valid after blank' } },
    }),
    // Only non-inline or blank input: the row falls back to the job's name.
    event('subagent.observed', { callId: 'subagent:dlg_00000004', parentCallId: 'call-4' }),
    event('tool.started', {
      callId: 'call-4',
      input: { type: 'file', value: { objective: 'Not inline' } },
    }),
    event('tool.completed', {
      callId: 'call-4',
      input: { type: 'inline', value: { objective: '  ' } },
    }),
    // No link for child 5.
    event('subagent.observed', { callId: 'subagent:dlg_00000007', parentCallId: 'call-7' }),
    event('tool.completed', {
      callId: 'call-7',
      input: { type: 'inline', value: { objective: '  Child seven  ' } },
    }),
    // Malformed records are ignored without throwing.
    event('subagent.observed', null),
    event('tool.started', null),
    event('subagent.observed', { callId: 42, parentCallId: 'call-0' }),
    event('tool.started', { callId: 'call-0', input: null }),
  ]
  const expected = [
    'Ship child zero',
    'Task fallback one',
    'Message fallback two',
    'Valid after blank',
    undefined,
    undefined,
    'Child six objective',
    'Child seven',
  ]
  for (const [index, handoff] of expected.entries()) {
    expect(childHandoff(events, children[index]!.delegationId)).toBe(handoff)
  }
  const served = serve({
    channelId: `channel-${id}`,
    intentId: `intent-${id}`,
    messageId: `message-${id}`,
    children,
    events,
  })
  const item = taskOverviewItem(taskFor(id, `channel-${id}`))
  const { root } = show({ item, client: served.client })
  await settle(() => rows(root).length === 8 && steps(root).length === 8, 'the rows and steps')
  expect(root.querySelector('[data-task-subtasks] h4')?.textContent).toBe('Subtasks · 8')
  const childButtons = [...root.querySelectorAll<HTMLElement>('[data-task-subtasks] button')]
  expect(childButtons.map((button) => button.textContent)).toEqual(
    children.map((entry, index) => `${expected[index] ?? `Worker ${index}`}runningWorker ${index}`)
  )
  expect(steps(root).map((entry) => entry.querySelector('span[title]')?.textContent)).toEqual(
    expected.map((handoff, index) => handoff ?? `Worker ${index}`)
  )
  // A handoff step keeps the job's name as its detail line.
  expect(steps(root)[0]!.textContent).toContain('Ship child zero')
  expect(steps(root)[0]!.textContent).toContain('Worker 0')
})

test('an unchanged refresh keeps rows, focus and the rendered output', async () => {
  const id = `b-${++nextId}`
  const children = [child(0), child(1), child(2)]
  const events = [
    event('tool.started', {
      callId: 'call-0',
      input: { type: 'inline', value: { objective: 'Keep the row' } },
    }),
    event('subagent.observed', { callId: 'subagent:dlg_00000000', parentCallId: 'call-0' }),
  ]
  const served = serve({
    channelId: `channel-${id}`,
    intentId: `intent-${id}`,
    messageId: `message-${id}`,
    children,
    events,
  })
  const item = taskOverviewItem(taskFor(id, `channel-${id}`))
  const { root } = show({ item, client: served.client })
  await settle(() => rows(root).length === 3 && steps(root).length === 3, 'the initial rows')
  const row = root.querySelector<HTMLButtonElement>('[data-task-subtasks] button')!
  row.focus()
  const text = root.textContent
  const step = steps(root)[0]!
  const before = { ...served.reads }
  document.dispatchEvent(new Event('visibilitychange'))
  await settle(
    () =>
      served.reads.channels > before.channels &&
      served.reads.children > before.children &&
      served.reads.statuses >= before.statuses,
    'the refresh reads'
  )
  expect(root.querySelector('[data-task-subtasks] button')).toBe(row)
  expect(document.activeElement).toBe(row)
  expect(steps(root)[0]).toBe(step)
  expect(root.textContent).toBe(text)
})

test('selecting another task and updating status replace the projection and keep actions', async () => {
  const id = `c-${++nextId}`
  const childrenA = [child(0)]
  const childrenB = [child(1), child(2)]
  const eventsA = [
    event('tool.started', {
      callId: 'call-a',
      input: { type: 'inline', value: { objective: 'First task work' } },
    }),
    event('subagent.observed', { callId: 'subagent:dlg_00000000', parentCallId: 'call-a' }),
  ]
  const eventsB = [
    event('tool.started', {
      callId: 'call-b',
      input: { type: 'inline', value: { objective: 'Second task work' } },
    }),
    event('subagent.observed', { callId: 'subagent:dlg_00000001', parentCallId: 'call-b' }),
  ]
  const servedA = serve({
    channelId: `channel-${id}-a`,
    intentId: `intent-${id}-a`,
    messageId: `message-${id}-a`,
    children: childrenA,
    events: eventsA,
  })
  const servedB = serve({
    channelId: `channel-${id}-b`,
    intentId: `intent-${id}-b`,
    messageId: `message-${id}-b`,
    children: childrenB,
    events: eventsB,
  })
  // Serve both tasks from one client, chosen by the channel, intent or message the detail asks for.
  const client = {
    ...servedA.client,
    getChannelLeadTurns: async (workspaceId: string, channelId: string) =>
      (channelId.endsWith('-b') ? servedB.client : servedA.client).getChannelLeadTurns(
        workspaceId,
        channelId
      ),
    getLeadTurnStatus: async (workspaceId: string, intentId: string) =>
      (intentId.endsWith('-b') ? servedB.client : servedA.client).getLeadTurnStatus(
        workspaceId,
        intentId
      ),
    getLeadTurnChildren: async (workspaceId: string, intentId: string) =>
      (intentId.endsWith('-b') ? servedB.client : servedA.client).getLeadTurnChildren(
        workspaceId,
        intentId
      ),
    leadTurnEvents: (workspaceId: string, options: { messageId: string }) =>
      (options.messageId.endsWith('-b') ? servedB.client : servedA.client).leadTurnEvents(
        workspaceId,
        options
      ),
  } as unknown as AgentTasksPort
  const done: string[] = []
  const item = taskOverviewItem(taskFor(id, `channel-${id}-a`))
  const { root, setItem } = show({
    item,
    client,
    onComplete: async (next) => {
      done.push(next.id)
    },
  })
  await settle(() => rows(root).length === 1 && steps(root).length === 1, 'task a')
  expect(rows(root)[0]!.textContent).toContain('First task work')
  const b = taskFor(id, `channel-${id}-b`)
  setItem(taskOverviewItem(b))
  await settle(
    () =>
      rows(root).length === 2 &&
      root.querySelector('[data-task-subtasks] h4')?.textContent === 'Subtasks · 2',
    'task b rows'
  )
  expect(rows(root)[0]!.textContent).toContain('Second task work')
  const review = taskOverviewItem({ ...b, lifecycleState: 'in_review' })
  setItem(review)
  await settle(() => root.textContent!.includes('Ready for review'), 'the review status')
  const markDone = [...root.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.trim() === 'Mark as done'
  )
  expect(markDone).not.toBeUndefined()
  markDone!.click()
  await settle(() => done.length === 1, 'the complete action')
  expect(done).toEqual([id])
})

test('one events list is scanned once, not once per child', async () => {
  const id = `d-${++nextId}`
  const childCount = 24
  const eventCount = 1200
  const children = Array.from({ length: childCount }, (_, i) => child(i))
  let kindReads = 0
  let payloadReads = 0
  const countedPayload = (value: unknown): unknown => {
    if (typeof value !== 'object' || value === null) return value
    if (Array.isArray(value)) return value.map(countedPayload)
    return new Proxy(value, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && prop !== 'then') payloadReads += 1
        return Reflect.get(target, prop, receiver)
      },
    })
  }
  const counted = (entry: RuntimeEvent): RuntimeEvent => {
    const payload = countedPayload(entry.payload)
    return new Proxy(entry, {
      get(target, prop, receiver) {
        if (prop === 'kind') {
          kindReads += 1
          return target.kind
        }
        if (prop === 'payload') {
          payloadReads += 1
          return payload
        }
        return Reflect.get(target, prop, receiver)
      },
    })
  }
  const build = () => {
    const list: RuntimeEvent[] = []
    for (let i = 0; i < childCount; i += 1) {
      const delegation = `dlg_${String(i).padStart(8, '0')}`
      list.push(
        event('tool.started', {
          callId: `call-${i}`,
          input: { type: 'inline', value: { objective: `Do the work for child ${i}` } },
        })
      )
      list.push(
        event('subagent.observed', { callId: `subagent:${delegation}`, parentCallId: `call-${i}` })
      )
    }
    while (list.length < eventCount) {
      const n = list.length
      list.push(
        n % 2 === 0
          ? event('tool.completed', { callId: `noise-${n}`, summary: `done ${n}` })
          : event('turn.assistant_delta', { text: `token ${n}` })
      )
    }
    return list.map(counted)
  }
  const events = build()
  const served = serve({
    channelId: `channel-${id}`,
    intentId: `intent-${id}`,
    messageId: `message-${id}`,
    children,
    events,
  })
  const item = taskOverviewItem(taskFor(id, `channel-${id}`))
  const { root } = show({ item, client: served.client })
  await settle(() => rows(root).length === childCount && steps(root).length > 0, 'the projection')
  const mountReads = { kindReads, payloadReads }
  const before = { ...served.reads }
  kindReads = 0
  payloadReads = 0
  document.dispatchEvent(new Event('visibilitychange'))
  await settle(
    () => served.reads.channels > before.channels && served.reads.children > before.children,
    'the unchanged refresh'
  )
  const refreshReads = { kindReads, payloadReads }
  // The projection is bounded by the events list and children, never by their product.
  expect(mountReads.kindReads).toBeLessThan(eventCount * 40)
  expect(refreshReads.kindReads).toBeLessThan(eventCount)
})
