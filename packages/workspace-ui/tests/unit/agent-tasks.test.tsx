import { afterAll, afterEach, expect, test } from 'bun:test'
import type { TaskSummary } from '@adea-ai/types'
import { clearRecordedToasts, recordedTitles } from './toast-recorder'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { AgentTasks } = await import('../../src/agent-tasks')
const { promisesSettled, until } = await import('./until')
const { encodeOctySuggestion } = await import('@adea-ai/types')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
  window.localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const text = () => document.body.textContent ?? ''
const shows = (copy: string) => until(() => text().includes(copy), `"${copy}"`)
const row = (id: string) => document.querySelector<HTMLButtonElement>(`[data-task-row="${id}"]`)
const rowCount = () => document.querySelectorAll('[data-task-row]').length
const buttonNamed = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.trim() === name || button.getAttribute('aria-label') === name
  )

function task(overrides: Partial<TaskSummary> & Pick<TaskSummary, 'id'>): TaskSummary {
  return {
    title: `Task ${overrides.id}`,
    objective: '',
    lifecycleState: 'in_progress',
    priority: 'normal',
    conversation: { channelId: `c-${overrides.id}` },
    createdAt: '2026-12-19T10:00:00.000Z',
    updatedAt: new Date().toISOString(),
    version: 1,
    ...overrides,
  } as TaskSummary
}

type Calls = {
  completed: string[]
  reopened: string[]
  replies: [string, string][]
  created: unknown[]
  followUps: [string, unknown][]
  refreshed: number
}

function source(
  tasks: readonly TaskSummary[],
  options: Partial<{
    state: 'loading' | 'ready' | 'unavailable'
    projects: { id: string; name: string }[]
  }> = {}
) {
  const calls: Calls = {
    completed: [],
    reopened: [],
    replies: [],
    created: [],
    followUps: [],
    refreshed: 0,
  }
  const [list, setList] = createSignal<readonly TaskSummary[]>(tasks)
  const [state, setState] = createSignal(options.state ?? 'ready')
  return {
    calls,
    setList,
    setState,
    tasks: {
      state,
      list: () => (state() === 'ready' ? list() : undefined),
      refresh: () => void (calls.refreshed += 1),
      projects: () => options.projects ?? [],
      create: async (input: unknown) => void calls.created.push(input),
      complete: async (entry: TaskSummary) => void calls.completed.push(entry.id),
      reopen: async (entry: TaskSummary) => void calls.reopened.push(entry.id),
      followUp: async (entry: TaskSummary, command: unknown) =>
        void calls.followUps.push([entry.id, command]),
      reply: async (entry: TaskSummary, body: string) => void calls.replies.push([entry.id, body]),
    },
  }
}

const quietClient = {
  getAwaitingLeadTurns: async () => ({ leadTurns: [] }),
  getChannelLeadTurns: async () => ({ leadTurns: [] }),
  getLeadTurnChildren: async () => ({ children: [] }),
  leadTurnEvents: () => undefined,
}

function mount(
  props: Partial<Parameters<typeof AgentTasks>[0]> & { tasks?: ReturnType<typeof source>['tasks'] }
) {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentTasks
        client={(props.client ?? quietClient) as never}
        workspaceId="w"
        channelId="c"
        onClose={() => undefined}
        {...props}
      />
    ),
    root
  )
}

test('tasks are grouped: what needs the person first, resolved folded away', async () => {
  const awaiting = {
    ...quietClient,
    getAwaitingLeadTurns: async () => ({ leadTurns: [{ channelId: 'c-ask' }] }),
  }
  const { tasks } = source([
    task({ id: 'work', title: 'Build the sidebar', objective: 'Port the list first' }),
    task({ id: 'review', lifecycleState: 'in_review' }),
    task({ id: 'hold', lifecycleState: 'queued' }),
    task({ id: 'ask' }),
    task({ id: 'done', lifecycleState: 'completed' }),
  ])
  mount({ client: awaiting as never, tasks })
  await until(() => row('ask')?.dataset.taskStatus === 'needs_input', 'the waiting task')
  const important = document.querySelector('[data-task-group="important"]')!
  expect(
    [...important.querySelectorAll<HTMLElement>('[data-task-row]')].map(
      (entry) => entry.dataset.taskRow
    )
  ).toEqual(['ask', 'review', 'work', 'hold'])
  expect(row('work')!.textContent).toContain('Working · Port the list first')
  expect(row('ask')!.textContent).toContain('Needs input · Waiting on you')
  // Resolved starts folded.
  expect(row('done')).toBeNull()
  buttonNamed('Resolved · 1')!.click()
  await until(() => row('done') !== null, 'the resolved task')
})

test('search narrows by title and the chips filter by status', async () => {
  const { tasks } = source([
    task({ id: 'a', title: 'Fix the tooltip' }),
    task({ id: 'b', title: 'Write release notes', lifecycleState: 'in_review' }),
  ])
  mount({ tasks })
  await until(() => row('a') !== null, 'the list')
  buttonNamed('Search tasks')!.click()
  const input = await (async () => {
    await until(() => document.querySelector('input[type="search"]') !== null, 'the search field')
    return document.querySelector<HTMLInputElement>('input[type="search"]')!
  })()
  expect(input.placeholder).toBe('Search tasks')
  input.value = 'release'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => row('a') === null && row('b') !== null, 'the search result')
  input.value = ''
  input.dispatchEvent(new Event('input', { bubbles: true }))
  const chips = document.querySelector('[aria-label="Filter by status"]')!
  ;[...chips.querySelectorAll('button')].find((chip) => chip.textContent === 'Working')!.click()
  await until(() => row('a') !== null && row('b') === null, 'the status filter')
  // Escape closes search and clears it.
  document
    .querySelector('aside[aria-label="Tasks"]')!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await until(() => document.querySelector('input[type="search"]') === null, 'search closed')
})

const steps = () =>
  [...document.querySelectorAll<HTMLElement>('[data-task-step-list] > li')].map(
    (step) => `${step.dataset.taskStep}:${step.textContent?.trim().split('\n')[0]}`
  )

test('a task opens in place of the list with its steps, and Back returns to the list', async () => {
  const { tasks } = source([task({ id: 'a', title: 'Ship it', objective: 'All the steps' })])
  const plan = {
    kind: 'plan.observed',
    seq: 1,
    payload: {
      items: [
        { id: 's1', title: 'Read the code', status: 'completed' },
        { id: 's2', title: 'Rename threads', status: 'completed' },
        {
          id: 's3',
          title: 'Build the list',
          status: 'in_progress',
          description: `Port the rows first. ${'Then the groups and the filters. '.repeat(6)}`,
        },
        { id: 's4', title: 'Mock it up', status: 'pending' },
      ],
    },
  }
  const client = {
    ...quietClient,
    getChannelLeadTurns: async () => ({
      leadTurns: [{ intentId: 'i1', state: 'running', dispatchId: 'd1', messageId: 'm1' }],
    }),
    leadTurnEvents: () => ({
      events: async () => ({ events: [plan], nextSeq: 1, complete: true }),
    }),
  }
  mount({ client: client as never, tasks })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(() => document.querySelector('[data-task-step-list] li') !== null, 'the steps')
  const list = document.querySelector<HTMLElement>('.workspace-tasks__list')!
  expect(list.hasAttribute('data-hidden')).toBe(true)
  expect(steps().map((step) => step.split(':')[0])).toEqual(['done', 'current', 'upcoming'])
  // A long step detail folds to two lines behind Show more.
  buttonNamed('Show more')!.click()
  await until(() => buttonNamed('Show less') !== undefined, 'the unfolded detail')
  buttonNamed('1 earlier step')!.click()
  await until(() => steps().length === 4, 'the earlier steps')
  buttonNamed('All tasks')!.click()
  await until(() => !list.hasAttribute('data-hidden'), 'the list again')
})

test('a finished task is marked done, and a reply goes to its conversation', async () => {
  const { tasks, calls } = source([task({ id: 'a', lifecycleState: 'in_review' })])
  mount({ tasks })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(() => buttonNamed('Mark as done') !== undefined, 'Mark as done')
  buttonNamed('Mark as done')!.click()
  await until(() => calls.completed.length === 1, 'the completion')
  const reply = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply to task"]')!
  reply.value = 'Looks good, ship it'
  reply.dispatchEvent(new Event('input', { bubbles: true }))
  await promisesSettled()
  reply.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await until(() => calls.replies.length === 1, 'the reply')
  expect(calls.replies).toEqual([['a', 'Looks good, ship it']])
})

test('Add a task creates one in the chosen project', async () => {
  const { tasks, calls } = source([], {
    projects: [
      { id: 'p1', name: 'adea' },
      { id: 'p2', name: 'ui' },
    ],
  })
  mount({ tasks })
  await shows('No tasks yet.')
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Add a task"]')!
  input.value = 'Polish the tooltips'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await promisesSettled()
  input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await until(() => calls.created.length === 1, 'the new task')
  expect(calls.created).toEqual([{ title: 'Polish the tooltips' }])
  await until(() => input.value === '', 'the cleared draft')
})

test('loading and unavailable reads say so, and Retry reads again', async () => {
  const { tasks, setState, calls } = source([], { state: 'loading' })
  mount({ tasks })
  await until(() => document.querySelector('[aria-label="Loading tasks"]') !== null, 'the skeleton')
  setState('unavailable')
  await shows('Tasks could not be read right now.')
  buttonNamed('Retry')!.click()
  expect(calls.refreshed).toBe(1)
})

test('the expand button switches to the full-size view and remembers it', async () => {
  const { tasks } = source([task({ id: 'a' })])
  mount({ tasks })
  await until(() => row('a') !== null, 'the list')
  const panel = document.querySelector<HTMLElement>('aside[aria-label="Tasks"]')!
  expect(panel.hasAttribute('data-expanded')).toBe(false)
  expect(document.querySelector('[role="separator"]')).not.toBeNull()
  buttonNamed('Expand tasks to full size')!.click()
  await until(() => panel.hasAttribute('data-expanded'), 'the full-size view')
  expect(window.localStorage.getItem('adea:agent-tasks-expanded:v1')).toBe('1')
  // Full size: no resize edge, and an empty detail beside the list until a task is picked.
  expect(document.querySelector('[role="separator"]')).toBeNull()
  await shows('Pick a task to see its steps.')
  row('a')!.click()
  await until(() => document.querySelector('[data-task-detail="a"]') !== null, 'the detail')
  expect(document.querySelector('.workspace-tasks__list')!.hasAttribute('data-hidden')).toBe(false)
})

test('a re-read list redraws a changed task and one whose turn moved on', async () => {
  const kept = task({ id: 'kept' })
  const { tasks, setList } = source([kept, task({ id: 'b', title: 'Before' })])
  mount({ tasks })
  await until(() => row('b') !== null, 'the list')
  const rows = [row('kept'), row('b')]
  setList([kept, task({ id: 'b', title: 'After' })])
  await until(() => row('b')!.textContent!.includes('After'), 'the changed row')
  expect([row('kept'), row('b')]).toEqual(rows)
  setList([{ ...kept, lifecycleState: 'in_review' }, task({ id: 'b', title: 'After' })])
  await until(() => row('kept')?.dataset.taskStatus === 'ready_for_review', 'the moved row')
})

test('a long list mounts a page of rows and adds the next as its end comes near', async () => {
  const ends: (() => void)[] = []
  const original = globalThis.IntersectionObserver
  globalThis.IntersectionObserver = class {
    constructor(notify: (entries: unknown[]) => void) {
      ends.push(() => notify([{ isIntersecting: true }]))
    }
    observe() {}
    disconnect() {}
  } as never
  try {
    const { tasks } = source(Array.from({ length: 90 }, (_, index) => task({ id: `t${index}` })))
    mount({ tasks })
    await until(() => rowCount() === 40 && ends.length === 1, 'the first page')
    // The count is the group's, not the page's.
    expect(text()).toContain('Important · 90')
    ends.at(-1)!()
    await until(() => rowCount() === 80 && ends.length === 2, 'the second page')
    ends.at(-1)!()
    await until(() => rowCount() === 90, 'the whole list')
    expect(document.querySelector('[data-task-group-end]')).toBeNull()
  } finally {
    globalThis.IntersectionObserver = original
  }
})

test('the conversation open in Agent view marks its task', async () => {
  const { tasks } = source([task({ id: 'a' }), task({ id: 'b', conversation: { channelId: 'c' } })])
  mount({ tasks })
  await until(() => row('b') !== null, 'the list')
  expect(row('b')!.getAttribute('aria-current')).toBe('true')
  expect(row('a')!.getAttribute('aria-current')).toBeNull()
})

test('approval requests and memory proposals sit above the tasks', async () => {
  const { tasks } = source([])
  mount({
    tasks,
    isOwner: true,
    approvals: {
      requests: [{ id: 'r', kind: 'device', name: 'Pixel 9', code: 'ABCD' }],
      onApprove: async () => undefined,
      onDeny: async () => undefined,
    },
  })
  await shows('No tasks yet.')
  const body = document.querySelector('[data-tasks-body]')!
  expect(body.firstElementChild?.getAttribute('aria-label')).toBe('Requests')
})

const { MachineNotConnectedError } = await import('@adea-ai/api-client')
const { LeadQuestionAnswerError } = await import('@adea-ai/api-client/relay-lead')

const REQUEST = 'pi-question:0123456789abcdef0123456789abcdef'
const questionEvent = {
  schemaVersion: 1,
  eventId: 'lead-q',
  runtimeSessionId: 'pi-lead:d1',
  harnessRunId: 'd1',
  generation: 1,
  seq: '1',
  occurredAt: '2026-10-31T10:00:00.000Z',
  receivedAt: '2026-10-31T10:00:00.000Z',
  source: 'native',
  sourceEventId: 'pi-1',
  confidence: 'authoritative',
  classification: 'workspace_private',
  kind: 'question.requested',
  payload: {
    schemaVersion: 1,
    requestId: REQUEST,
    eligibility: { eligible: true, command: 'pi-durable.lead.question-answer' },
    questions: [{ id: 'branch', prompt: 'Which branch?', required: true, kind: 'text' }],
  },
}

async function mountQuestion(answerLeadQuestion: (...args: unknown[]) => Promise<unknown>) {
  const client = {
    ...quietClient,
    getChannelLeadTurns: async () => ({
      leadTurns: [{ intentId: 'i1', state: 'running', dispatchId: 'd1', messageId: 'm1' }],
    }),
    leadTurnEvents: () => ({
      events: async () => ({ events: [questionEvent], nextSeq: 1, complete: true }),
    }),
    answerLeadQuestion,
  }
  const { tasks } = source([task({ id: 'a', conversation: { channelId: 'c' } })])
  mount({ client: client as never, tasks })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(
    () => document.querySelector('[data-slot="questionnaire"] textarea') !== null,
    'the questionnaire'
  )
  const form = document.querySelector('[data-slot="questionnaire"]')!
  const field = form.querySelector('textarea')!
  field.value = 'main'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  const submit = [...form.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Submit answer')
  )!
  return { form, submit }
}

test("the lead's question is answered on its machine for the task's turn", async () => {
  const calls: unknown[] = []
  const { form, submit } = await mountQuestion(async (...args) => {
    calls.push(args)
    return {}
  })
  // The step waiting on the person is the one the question hangs under.
  expect(form.closest('[data-task-step]')?.getAttribute('data-task-step')).toBe('waiting')
  submit.click()
  await until(() => calls.length === 1, 'the sent answer')
  expect(calls).toEqual([
    [
      'w',
      {
        dispatchId: 'd1',
        messageId: 'm1',
        requestId: REQUEST,
        answers: [{ questionId: 'branch', text: 'main' }],
        question: questionEvent.payload,
      },
    ],
  ])
})

for (const [label, error, words] of [
  [
    'not pending',
    new LeadQuestionAnswerError('PI_QUESTION_NOT_PENDING', 409),
    'This question was already answered or closed.',
  ],
  [
    'deadline expired',
    new LeadQuestionAnswerError('PI_LEAD_DEADLINE_EXPIRED', 409),
    'This turn ran out of time before it could take your answer.',
  ],
  [
    'conflict',
    new LeadQuestionAnswerError('PI_LEAD_COMMAND_CONFLICT', 409),
    'This question already has a different answer.',
  ],
  [
    'invalid',
    new LeadQuestionAnswerError('PI_QUESTION_ANSWER_INVALID', 0),
    'Check your answer and try again.',
  ],
  ['no machine', new MachineNotConnectedError(), 'Connect one of your machines to answer.'],
  ['anything else', new Error('socket closed'), 'Your answer could not be sent. Try again.'],
] as const) {
  test(`a refused answer (${label}) says what happened in plain words`, async () => {
    const { form, submit } = await mountQuestion(async () => {
      throw error
    })
    clearRecordedToasts()
    submit.click()
    // The refusal is a toast over the view, not a line pushing the form down.
    await until(() => recordedTitles().includes(words), 'the refusal')
    expect(form.querySelector('[role="alert"]')).toBeNull()
  })
}

test('the answer is sent once while it is sending', async () => {
  let calls = 0
  const { submit } = await mountQuestion(() => {
    calls += 1
    return new Promise(() => undefined)
  })
  submit.click()
  submit.click()
  await until(() => submit.disabled, 'the form closed while sending')
  submit.click()
  await promisesSettled()
  expect(submit.disabled).toBe(true)
  expect(calls).toBe(1)
})

const digest = `sha256:${'a'.repeat(64)}`
const approvalClient = (answered: unknown[], payload: object = {}, client: object = {}) =>
  ({
    ...quietClient,
    ...client,
    getChannelLeadTurns: async () => ({
      leadTurns: [
        {
          intentId: 'i1',
          state: 'awaiting_input',
          runtimeSessionId: 's1',
          dispatchId: `dispatch_${'b'.repeat(32)}`,
          messageId: 'm1',
        },
      ],
    }),
    getLeadTurnChildren: async () => ({ children: [], nextCursor: null }),
    leadTurnEvents: () => ({
      events: async () => ({
        events: [
          {
            kind: 'approval.requested',
            seq: 1,
            payload: {
              requestId: 'ap1',
              prompt: 'Push the release tag',
              effectDigest: digest,
              eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
              ...payload,
            },
          },
        ],
        nextSeq: 1,
        complete: true,
      }),
    }),
    answerLeadApproval: async (...args: unknown[]) => {
      answered.push(args)
      return { decision: 'approve' }
    },
  }) as never

test.each([
  ['the owner approves the task’s pending effect', true],
  ['a member sees the pending effect without controls', false],
])('%s', async (_name, isOwner) => {
  const answered: unknown[] = []
  const { tasks } = source([task({ id: 'a', conversation: { channelId: 'c' } })])
  mount({ client: approvalClient(answered), tasks, isOwner })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(
    () => document.querySelector('[aria-label="Waiting for approval"]') !== null,
    'the pending effect'
  )
  const waiting = document.querySelector('[aria-label="Waiting for approval"]')!
  expect(waiting.textContent).toContain('Push the release tag')
  const approve = waiting.querySelector<HTMLButtonElement>('button[aria-label^="Allow once"]')
  if (!isOwner) {
    expect(approve).toBeNull()
    expect(waiting.textContent).toContain('Waiting for the workspace owner to approve or deny.')
    return
  }
  approve!.click()
  await until(() => answered.length === 1, 'the approval')
  expect(answered).toEqual([
    [
      'w',
      {
        dispatchId: `dispatch_${'b'.repeat(32)}`,
        approvalId: 'ap1',
        effectDigest: digest,
        decision: 'approve',
      },
    ],
  ])
})

test.each(['timed_out', 'running'])(
  'an old request is cleared once its machine says the turn is %s',
  async (state) => {
    const { tasks } = source([task({ id: 'a', conversation: { channelId: 'c' } })])
    let reads = 0
    // Adea's record still says awaiting_input: nobody read the turn since its request ran out.
    mount({
      client: approvalClient(
        [],
        {},
        {
          getAwaitingLeadTurns: async () => ({ leadTurns: [{ channelId: 'c', intentId: 'i1' }] }),
          getLeadTurnStatus: async () => {
            reads += 1
            return {
              leadTurn: {
                intentId: 'i1',
                state,
                runtimeSessionId: 's1',
                dispatchId: `dispatch_${'b'.repeat(32)}`,
                messageId: 'm1',
              },
            }
          },
        }
      ),
      tasks,
      isOwner: true,
    })
    await until(() => row('a') !== null && reads > 0, 'the list, settled on its machine')
    row('a')!.click()
    await until(() => reads > 1, 'the turn read on its machine')
    await promisesSettled()
    expect(document.querySelector('[aria-label="Waiting for approval"]')).toBeNull()
    expect(document.querySelector('[data-task-step="waiting"]')).toBeNull()
  }
)

test('a request whose turn ran out of time is not asked any more', async () => {
  const { tasks } = source([task({ id: 'a', conversation: { channelId: 'c' } })])
  const ended = {
    getChannelLeadTurns: async () => ({
      leadTurns: [
        {
          intentId: 'i1',
          state: 'timed_out',
          runtimeSessionId: 's1',
          dispatchId: `dispatch_${'b'.repeat(32)}`,
          messageId: 'm1',
        },
      ],
    }),
  }
  let reads = 0
  const client = approvalClient([], {}, {}) as unknown as {
    leadTurnEvents: () => { events: () => Promise<unknown> }
  }
  const events = client.leadTurnEvents()
  mount({
    client: {
      ...client,
      ...ended,
      leadTurnEvents: () => ({
        events: () => {
          reads += 1
          return events.events()
        },
      }),
    } as never,
    tasks,
    isOwner: true,
  })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(() => reads > 0, 'the events')
  await promisesSettled()
  expect(document.querySelector('[aria-label="Waiting for approval"]')).toBeNull()
})

test('a machine change names its machine from the workspace’s machines', async () => {
  const answered: unknown[] = []
  const reads: string[] = []
  const { tasks } = source([task({ id: 'a', conversation: { channelId: 'c' } })])
  const client = approvalClient(
    answered,
    {
      prompt: 'Type into a terminal on a machine: "ls"',
      standingRule: {
        tool: 'octy-machines',
        action: 'peer.terminal.write',
        scope: 'machine:node_ab12',
        label: 'Type into a terminal on this machine',
        short: 'type into a terminal here',
      },
    },
    {
      listRuntimeNodes: async (workspaceId: string) => {
        reads.push(workspaceId)
        return {
          nodes: [
            {
              controlPlaneRuntimeNodeRefId: 'node_ab12',
              displayName: 'Studio Mac',
              pairingState: 'paired',
            },
          ],
        }
      },
    }
  )
  mount({ client, tasks, isOwner: true })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await shows('Type into a terminal on Studio Mac: "ls"')
  expect(text()).not.toContain('on a machine')
  expect(reads).toEqual(['w'])
  buttonNamed('Allow once: Type into a terminal on Studio Mac: "ls"')!.click()
  await until(() => answered.length === 1, 'the approval')
  expect(answered[0]).toMatchObject(['w', { approvalId: 'ap1', effectDigest: digest }])
})

const memoryProposal = (state: 'pending_approval' | 'reconciliation_required') =>
  ({
    record: {
      proposal: {
        contract_version: 'cortana.memory-proposal.v1',
        proposal_id: 'p1',
        mapping_ref: 'map_1',
        principal_ref: 'agent-a',
        project_ref: 'proj-a',
        idempotency_key: 'p1',
        content_type: 'semantic',
        title: 'Release host',
        content: 'The release deploy runs from the staging host.',
        provenance: {},
        acl: ['proj-a'],
        created_at: '2026-10-31T00:00:00Z',
        expires_at: '2026-11-02T00:00:00Z',
        proposal_digest: 'c'.repeat(64),
      },
      state: { state },
      updated_at: '2026-10-31T00:00:00Z',
    },
  }) as never

test.each([
  [true, 'Save memory: Release host'],
  [false, undefined],
] as const)(
  'Cortana memory proposals sit with the approvals while the add-on is active (owner %p)',
  async (isOwner, saveLabel) => {
    const decided: string[] = []
    const { tasks } = source([])
    mount({
      tasks,
      isOwner,
      approvals: {
        requests: [{ id: 'r', kind: 'machine', name: 'Pixel 9', code: 'ABCD' }],
        onApprove: async () => undefined,
        onDeny: async () => undefined,
      },
      memoryProposals: {
        proposals: [memoryProposal('pending_approval')],
        onDecide: async (_view, decision) => {
          decided.push(decision)
        },
        onReconcile: async () => undefined,
      },
    })
    await shows('No tasks yet.')
    const body = document.querySelector('[data-tasks-body]')!
    const sections = [...body.querySelectorAll(':scope > section')].map((section) =>
      section.getAttribute('aria-label')
    )
    expect(sections.slice(0, 2)).toEqual(['Requests', 'Memories to review'])
    const save = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Save memory: Release host"]'
    )
    if (saveLabel) {
      save!.click()
      await until(() => decided.length === 1, 'the saved memory')
      expect(decided).toEqual(['approved'])
    } else {
      expect(save).toBeNull()
      expect(body.textContent).toContain('Waiting for the workspace owner.')
      expect(body.textContent).not.toContain('Waiting for your approval')
    }
  }
)

test('without the Cortana add-on there is no memory review', async () => {
  mount({ tasks: source([]).tasks, isOwner: true })
  await shows('No tasks yet.')
  expect(document.querySelector('[aria-label="Memories to review"]')).toBeNull()
})

const mountAtWidth = (narrow: boolean) => {
  window.matchMedia = ((query: string) =>
    ({ matches: narrow && query === '(max-width: 48rem)' }) as MediaQueryList) as never
  let closed = 0
  mount({ tasks: source([]).tasks, onClose: () => (closed += 1) })
  return () => closed
}

test('over a narrow conversation Tasks takes focus and Escape closes it; docked it ignores Escape', async () => {
  const realMatchMedia = window.matchMedia
  try {
    const closedNarrow = mountAtWidth(true)
    await until(
      () => document.activeElement === document.querySelector('aside[aria-label="Tasks"]'),
      'the focused panel'
    )
    const panel = document.querySelector<HTMLElement>('aside[aria-label="Tasks"]')!
    panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(closedNarrow()).toBe(1)
    dispose?.()
    document.body.innerHTML = ''

    const closedWide = mountAtWidth(false)
    await shows('No tasks yet.')
    const docked = document.querySelector<HTMLElement>('aside[aria-label="Tasks"]')!
    expect(document.activeElement).not.toBe(docked)
    docked.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(closedWide()).toBe(0)
  } finally {
    window.matchMedia = realMatchMedia
  }
})

test('a hidden view does not poll for waiting tasks, and reads at once when shown', async () => {
  const { ViewActiveProvider } = await import('../../src/view-active')
  const polls = new Map<unknown, number>()
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  globalThis.setInterval = ((handler: () => void, ms?: number) => {
    const id = realSetInterval(handler, 1_000_000)
    polls.set(id, ms ?? 0)
    return id
  }) as typeof setInterval
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    polls.delete(id)
    realClearInterval(id)
  }) as typeof clearInterval
  const awaitingPolls = () => [...polls.values()].filter((ms) => ms === 15_000)
  let reads = 0
  const client = {
    ...quietClient,
    getAwaitingLeadTurns: async () => {
      reads += 1
      return { leadTurns: [] }
    },
  }
  const [active, setActive] = createSignal(true)
  const { tasks } = source([])
  const root = document.createElement('div')
  document.body.append(root)
  try {
    dispose = render(
      () => (
        <ViewActiveProvider value={active}>
          <AgentTasks
            client={client as never}
            workspaceId="w"
            channelId="c"
            tasks={tasks}
            onClose={() => undefined}
          />
        </ViewActiveProvider>
      ),
      root
    )
    await until(() => reads === 1 && awaitingPolls().length === 1, 'the first read and its poll')
    setActive(false)
    await until(() => awaitingPolls().length === 0, 'the poll stopped')
    expect(reads).toBe(1)
    setActive(true)
    await until(() => reads === 2 && awaitingPolls().length === 1, 'the read on showing')
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  }
})

// Feedback 2026-12-02: "I should be able to resize the thread sidebar just like any other."
test('Tasks is resized on its inner edge and keeps the width', async () => {
  window.localStorage.setItem('adea:agent-tasks-width', '360')
  mount({ tasks: source([]).tasks })
  await promisesSettled()
  const separator = document.querySelector<HTMLElement>('[role="separator"]')
  expect(separator?.getAttribute('aria-label')).toBe('Resize Tasks')
  expect(separator?.getAttribute('aria-valuenow')).toBe('360')
  const panel = document.querySelector<HTMLElement>('.workspace-tasks')!
  expect(panel.style.getPropertyValue('--workspace-tasks-width')).toBe('360px')
})

test('a re-read list keeps the open task, its read and its draft', async () => {
  let reads = 0
  const client = {
    ...quietClient,
    // The detail's read (the sidebar's own follow of In progress tasks reads one turn each).
    getChannelLeadTurns: async (_w: string, _c: string, options: { limit: number }) => {
      if (options.limit > 1) reads += 1
      return { leadTurns: [] }
    },
  }
  const { tasks, setList } = source([task({ id: 'a' })])
  mount({ client: client as never, tasks })
  await until(() => row('a') !== null, 'the list')
  row('a')!.click()
  await until(() => reads === 1, 'the task read')
  const reply = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply to task"]')!
  reply.value = 'half a thought'
  reply.dispatchEvent(new Event('input', { bubbles: true }))
  setList([task({ id: 'a', title: 'Renamed elsewhere' })])
  await until(() => text().includes('Renamed elsewhere'), 'the re-read title')
  await promisesSettled()
  expect(document.querySelector('textarea[aria-label="Reply to task"]')).toBe(reply)
  expect(reply.value).toBe('half a thought')
  expect(reads).toBe(1)
})

test('an In progress task whose latest turn finished reads Ready for review', async () => {
  const client = {
    ...quietClient,
    getChannelLeadTurns: async (_w: string, channel: string) => ({
      leadTurns: [{ intentId: 'i', state: channel === 'c-done' ? 'completed' : 'failed' }],
    }),
  }
  const { tasks } = source([task({ id: 'done' }), task({ id: 'stopped' })])
  mount({ client: client as never, tasks })
  await until(() => row('done')?.dataset.taskStatus === 'ready_for_review', 'the finished task')
  await until(() => row('stopped')?.dataset.taskStatus === 'needs_input', 'the stopped task')
})

test('a task waiting on its follow-up is On hold, and the follow-up shows and can be dropped', async () => {
  const dueAt = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString()
  const { tasks, calls } = source([
    task({
      id: 'held',
      title: 'Back up the tweet bot',
      lifecycleState: 'in_review',
      followUps: [
        {
          id: '0b5a3a52-8f3e-4a4c-9a55-0a4a7c8c2f10',
          title: 'Check the first backup in R2',
          dueAt,
          state: 'scheduled',
          author: 'agent',
          createdAt: new Date().toISOString(),
        },
      ],
    }),
  ])
  mount({ tasks })
  await until(() => row('held')?.dataset.taskStatus === 'on_hold', 'the held task')
  expect(row('held')?.textContent).toContain('Next check')
  row('held')!.click()
  await until(() => document.querySelector('[data-task-follow-up="scheduled"]'), 'its follow-up')
  expect(text()).toContain('set by the agent')
  buttonNamed('Cancel follow-up: Check the first backup in R2')!.click()
  await until(() => calls.followUps.length === 1, 'the cancel')
  expect(calls.followUps[0]).toEqual([
    'held',
    { op: 'cancel', followUpId: '0b5a3a52-8f3e-4a4c-9a55-0a4a7c8c2f10' },
  ])
})

// ---- Jobs the lead spun off ----------------------------------------------------------------------
const jobDelegation = `dlg_${'7'.repeat(26)}`
const jobTask = (state: NonNullable<TaskSummary['job']>['state'], lifecycleState = 'in_progress') =>
  task({
    id: 'job',
    title: 'Compare PDF libraries',
    lifecycleState: lifecycleState as TaskSummary['lifecycleState'],
    conversation: { channelId: 'c-main' },
    job: { intentId: 'i-main', delegationId: jobDelegation, role: 'researcher', state },
  })

test("a job's own state says where it stands, not the main chat's turn", async () => {
  const client = {
    ...quietClient,
    // The main chat waits on the person; that is the chat's business, not this job's.
    getAwaitingLeadTurns: async () => ({ leadTurns: [{ channelId: 'c-main' }] }),
    getChannelLeadTurns: async () => ({ leadTurns: [{ intentId: 'i-main', state: 'completed' }] }),
  }
  const { tasks, setList } = source([jobTask('running')])
  mount({ client: client as never, tasks })
  await until(() => row('job')?.dataset.taskStatus === 'working', 'the running job')
  await shows('Researcher · On it')
  setList([jobTask('awaiting_input')])
  await until(() => row('job')?.dataset.taskStatus === 'needs_input', 'the job waiting on you')
  await shows('Researcher · Waiting on you')
  setList([jobTask('completed', 'in_review')])
  await until(() => row('job')?.dataset.taskStatus === 'ready_for_review', 'the finished job')
  await shows('Researcher · Finished, outcome sent to the chat')
  setList([jobTask('completed', 'completed')])
  // Finished: it moves to the folded Resolved group.
  await until(() => row('job') === null && text().includes('Resolved · 1'), 'the finished job')
})

test('while Tasks shows, live turns have their jobs observed and the list re-read', async () => {
  const observed: string[] = []
  const client = {
    ...quietClient,
    getActiveLeadTurns: async () => ({
      leadTurns: [{ channelId: 'c-main', intentId: 'i-main', messageId: 'm', dispatchId: 'd' }],
    }),
    getLeadTurnChildren: async (_w: string, intentId: string) => {
      observed.push(intentId)
      return { childObservations: { availability: 'unavailable', reasonCode: 'NOT_DISPATCHED' } }
    },
  }
  const { tasks, calls } = source([])
  mount({ client: client as never, tasks })
  await until(() => observed.includes('i-main'), "the live turn's jobs")
  await until(() => calls.refreshed > 0, 'the re-read task list')
})

test('a job opens as the job itself, read through the turn that started it', async () => {
  const client = {
    ...quietClient,
    getLeadTurnStatus: async (_w: string, intentId: string) => ({
      leadTurn: { intentId, state: 'running', dispatchId: 'd-main', messageId: 'm-main' },
    }),
    getLeadTurnChildren: async () => ({
      childObservations: {
        availability: 'available',
        children: [
          {
            delegationId: jobDelegation,
            childExecutionId: `exe_${'8'.repeat(26)}`,
            role: 'researcher',
            state: 'running',
            awaitingInput: false,
            stopRequested: false,
            acceptedAt: '2026-12-19T10:00:00.000Z',
            updatedAt: '2026-12-19T10:00:00.000Z',
            revision: 1,
          },
        ],
        totalChildren: 1,
        complete: true,
      },
    }),
    leadTurnEvents: () => ({ events: async () => ({ events: [], nextSeq: 0, complete: true }) }),
    leadSessionEvents: () => ({ events: async () => ({ events: [], nextSeq: 0, complete: true }) }),
  }
  const { tasks } = source([jobTask('running')])
  mount({ client: client as never, tasks })
  await until(() => row('job') !== null, 'the job row')
  row('job')!.click()
  await until(
    () => document.querySelector('[aria-label="Subtask: researcher"]') !== null,
    "the job's own chat"
  )
  expect(document.querySelector('[data-task-job]')?.textContent).toContain('Compare PDF libraries')
  // No parent steps, no "Back to the task", and no reply to the main chat: the job has its own.
  expect(document.querySelector('[data-task-steps]')).toBeNull()
  expect(buttonNamed('Back to the task')).toBeUndefined()
  expect(document.querySelector('[aria-label="Reply to task"]')).toBeNull()
})

const workTabs = () => [...document.querySelectorAll('[aria-label="Agent work"] [role="tab"]')]

test('with automations the header is Tasks and Automations; Automations shows the agent’s own (adea#441)', async () => {
  const asked: string[] = []
  const service = {
    available: async (workspaceId: string) => {
      asked.push(`available:${workspaceId}`)
      return true
    },
    list: async () => [],
    runs: async () => [],
    stepWorker: async () => ({ enabled: false }),
    checkouts: async () => [],
  }
  mount({
    tasks: source([task({ id: 't1' })]).tasks,
    automations: {
      service: service as never,
      agent: { id: 'octy', name: 'Octy', ownsHostAutomations: true },
      header: <div data-pause-card="">Background work on</div>,
    },
  })
  await until(() => workTabs().length === 2, 'the tabs')
  expect(workTabs().map((tab) => tab.textContent)).toEqual(['Tasks', 'Automations'])
  expect(asked).toEqual([])
  ;(workTabs()[1] as HTMLElement).click()
  await until(() => document.querySelector('[data-agent-automations]') !== null, 'the panel')
  await shows('No automations yet.')
  expect(asked).toEqual(['available:w'])
  expect(document.querySelector('[data-pause-card]')).not.toBeNull()
  expect(document.querySelector<HTMLElement>('[data-tasks-body]')!.hidden).toBe(true)
  expect(document.querySelector('[data-task-add]')).toBeNull()
  expect(buttonNamed('Search tasks')).toBeUndefined()
  ;(workTabs()[0] as HTMLElement).click()
  await until(
    () => !document.querySelector<HTMLElement>('[data-tasks-body]')!.hidden,
    'Tasks again'
  )
  expect(row('t1')).not.toBeNull()
})

test('without automations the header is Tasks alone', async () => {
  mount({ tasks: source([]).tasks })
  await shows('No tasks yet.')
  expect(workTabs()).toEqual([])
  expect(document.querySelector('h2')?.textContent).toBe('Tasks')
})

function resultsPort(asked: string[], tasks: unknown[] = []) {
  return {
    listArtifactsPage: async (workspaceId: string) => {
      asked.push(`artifacts:${workspaceId}`)
      return { artifacts: [] }
    },
    listTasks: async (workspaceId: string) => {
      asked.push(`tasks:${workspaceId}`)
      return tasks
    },
    listProjects: async () => [],
  }
}

const quietAutomations = {
  service: {
    available: async () => true,
    list: async () => [],
    runs: async () => [],
    stepWorker: async () => ({ enabled: false }),
    checkouts: async () => [],
  } as never,
  agent: { id: 'octy', name: 'Octy', ownsHostAutomations: true },
}

test('Results is the third tab; it reads only when opened and hides the tasks (adea#447)', async () => {
  const asked: string[] = []
  mount({
    tasks: source([task({ id: 't1' })]).tasks,
    automations: quietAutomations,
    results: { port: resultsPort(asked) as never, agent: { id: 'octy', name: 'Octy' } },
  })
  await until(() => workTabs().length === 3, 'the tabs')
  expect(workTabs().map((tab) => tab.textContent)).toEqual(['Tasks', 'Automations', 'Results'])
  expect(asked).toEqual([])
  ;(workTabs()[2] as HTMLElement).click()
  await until(() => document.querySelector('[data-agent-results]') !== null, 'the panel')
  await shows('Octy has no results yet.')
  expect(asked.toSorted()).toEqual(['artifacts:w', 'tasks:w'])
  expect(document.querySelector<HTMLElement>('[data-tasks-body]')!.hidden).toBe(true)
})

const classes = (element: Element | null) => new Set(element?.getAttribute('class')?.split(/\s+/))

test('in a narrow sidebar the tab labels truncate and never run under the tools', async () => {
  // Found at 716×427 on Linux: "Results" overlapped Search and Sort and filter. happy-dom has no
  // layout, so this holds the flex rules that keep them apart: the strip may shrink below its
  // labels, each label truncates on one line, and the tools never shrink.
  mount({
    tasks: source([task({ id: 't1' })]).tasks,
    automations: quietAutomations,
    results: { port: resultsPort([]) as never, agent: { id: 'octy', name: 'Octy' } },
  })
  await until(() => workTabs().length === 3, 'the tabs')
  const strip = classes(document.querySelector('[data-tasks-tab-strip]'))
  for (const rule of ['min-w-0', 'max-w-full', 'shrink']) expect(strip.has(rule)).toBe(true)
  expect(strip.has('shrink-0')).toBe(false)
  for (const tab of workTabs()) {
    const tabClasses = classes(tab)
    expect(tabClasses.has('min-w-0') && tabClasses.has('shrink')).toBe(true)
    expect(tabClasses.has('shrink-0')).toBe(false)
    const label = classes(tab.querySelector('span'))
    expect(label.has('truncate') && label.has('min-w-0')).toBe(true)
  }
  const tools = document.querySelector('[data-tasks-header-tools]')
  expect(classes(tools).has('shrink-0')).toBe(true)
  expect(
    [...tools!.querySelectorAll('button')].map((button) => button.getAttribute('aria-label'))
  ).toEqual(['Search tasks', 'Sort and filter', expect.any(String)])
})

test('Automations shows the lead’s Background work card above its list (adea#442)', async () => {
  const service = {
    available: async () => true,
    list: async () => [],
    runs: async () => [],
    stepWorker: async () => ({ enabled: false }),
    checkouts: async () => [],
    background: async () => ({ state: 'running', revision: 0, lead: true, finishing: 0 }),
  }
  mount({
    tasks: source([]).tasks,
    automations: {
      service: service as never,
      agent: { id: 'octy', name: 'Octy', ownsHostAutomations: true },
    },
  })
  await until(() => workTabs().length === 2, 'the tabs')
  ;(workTabs()[1] as HTMLElement).click()
  await until(() => document.querySelector('[data-agent-automations]') !== null, 'the panel')
  await until(
    () => document.querySelector('[aria-label="Background work"]') !== null,
    'the Background work card'
  )
})

test('the lead’s suggested tasks sit above the task groups; Accept refreshes the list (adea#446)', async () => {
  const listed = source([task({ id: 't1' })])
  const suggestionMessage = {
    id: 'm1',
    channelId: 'octy-channel',
    sequence: 1,
    sender: { kind: 'system', systemId: 'octy.suggestion' },
    bodyText: encodeOctySuggestion({ title: 'Renew the certificate', why: 'It expires Friday' }),
    createdAt: '2026-12-19T10:00:00.000Z',
    updatedAt: '2026-12-19T10:00:00.000Z',
    deleted: false,
    version: 1,
    artifactIds: [],
    mentions: [],
  }
  const asked: string[] = []
  const client = {
    listMessages: async (_workspace: string, channelId: string) => {
      asked.push(channelId)
      return { messages: asked.length > 1 ? [] : [suggestionMessage] }
    },
    createTask: async () => ({ task: { id: 'task-2', version: 1, lifecycleState: 'created' } }),
    queueTask: async () => ({ task: { id: 'task-2', version: 2, lifecycleState: 'queued' } }),
    deleteMessage: async () => ({ message: {} }),
  }
  mount({
    tasks: listed.tasks,
    suggestions: {
      client: client as never,
      agent: { id: 'octy', name: 'Octy' },
      channelId: 'octy-channel',
    },
  })
  await shows('Renew the certificate')
  expect(asked).toEqual(['octy-channel'])
  const suggested = document.querySelector('section[aria-label="Suggested"]')!
  expect(
    suggested.compareDocumentPosition(row('t1')!) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy()
  const refreshed = listed.calls.refreshed
  ;[...suggested.querySelectorAll('button')]
    .find((b) => b.textContent?.trim() === 'Accept')!
    .click()
  await until(() => listed.calls.refreshed > refreshed, 'the refresh')
  await until(() => !text().includes('Renew the certificate'), 'the suggestion gone')
})

test('the Background work card gets the next start and full scope; a pause marks the tab (ChM6Pause)', async () => {
  const soon = new Date(Date.now() + 60 * 60 * 1000)
  const service = {
    available: async () => true,
    list: async () => [
      {
        automationId: 'uwf_checkins',
        version: 1,
        specDigest: 'sha256:x',
        updatedAt: '2026-12-15T10:00:00Z',
        spec: { name: 'Check-ins', inputs: [], steps: [], maxConcurrentRuns: 1 },
        builtIn: true,
        builtInKind: 'check-ins',
        nextRunAt: soon.toISOString(),
      },
    ],
    runs: async () => [],
    stepWorker: async () => ({ enabled: false }),
    checkouts: async () => [],
    background: async () => ({ state: 'running', revision: 0, lead: true, finishing: 0 }),
    setBackground: async () => ({
      state: 'paused',
      revision: 1,
      lead: true,
      finishing: 0,
      pausedAt: new Date().toISOString(),
    }),
  }
  mount({
    tasks: source([]).tasks,
    automations: {
      service: service as never,
      agent: { id: 'octy', name: 'Octy', ownsHostAutomations: true },
    },
  })
  await until(() => workTabs().length === 2, 'the tabs')
  ;(workTabs()[1] as HTMLElement).click()
  await shows('Next: Check-ins')
  buttonNamed('Pause')!.click()
  await until(
    () => document.querySelector('[aria-label="Pause background work"]') !== null,
    'the confirm'
  )
  const confirm = document.querySelector('[aria-label="Pause background work"]')!
  expect(confirm.textContent).toContain('Morning brief and check-ins')
  expect(confirm.textContent).toContain('Cards queued for Octy on Kanban')
  expect(confirm.textContent).toContain('Keeps going')
  ;[...confirm.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Pause')!.click()
  await until(
    () => document.querySelector('[data-tasks-automations-tab][data-background-paused]') !== null,
    'the paused mark'
  )
  expect(workTabs()[1]!.textContent).toContain('background work paused')
})

const aside = () => document.querySelector<HTMLElement>('aside.workspace-tasks')!

test('Automations opens full size from its own control and stays so across tab switches', async () => {
  mount({ tasks: source([task({ id: 't1' })]).tasks, automations: quietAutomations })
  await until(() => workTabs().length === 2, 'the tabs')
  ;(workTabs()[1] as HTMLElement).click()
  await until(() => document.querySelector('[data-agent-automations]') !== null, 'the panel')
  expect(aside().hasAttribute('data-expanded')).toBe(false)
  buttonNamed('Expand automations to full size')!.click()
  await until(() => aside().getAttribute('data-expanded-view') === 'automations', 'full size')
  await shows('Pick an automation to see its runs.')
  ;(workTabs()[0] as HTMLElement).click()
  await until(() => !aside().hasAttribute('data-expanded'), 'Tasks in the sidebar')
  ;(workTabs()[1] as HTMLElement).click()
  await until(() => aside().getAttribute('data-expanded-view') === 'automations', 'full size again')
  buttonNamed('Collapse automations to the sidebar')!.click()
  await until(() => !aside().hasAttribute('data-expanded'), 'back to the sidebar')
})

/** Picks a menu item the way a mouse does: press, release, then the click the release makes. */
const choose = (item: HTMLElement) => {
  for (const type of ['pointerdown', 'pointerup'])
    item.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse', button: 0 }))
  item.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }))
}
const menuItem = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (item) => item.textContent?.trim() === name
  )

test('a resolved task reopens from its options menu (adea#444)', async () => {
  const { tasks, calls } = source([task({ id: 'done', lifecycleState: 'completed' })])
  mount({ tasks })
  buttonNamed('Resolved · 1')!.click()
  await until(() => row('done') !== null, 'the resolved task')
  row('done')!.click()
  await until(() => buttonNamed('Task options') !== undefined, 'the options')
  for (const type of ['pointerdown', 'pointerup'])
    buttonNamed('Task options')!.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerType: 'mouse', button: 0 })
    )
  buttonNamed('Task options')!.click()
  await until(() => menuItem('Reopen') !== undefined, 'Reopen')
  expect(menuItem('Mark as done')).toBeUndefined()
  choose(menuItem('Reopen')!)
  await until(() => calls.reopened.length === 1, 'the reopen')
  expect(calls.reopened).toEqual(['done'])
})

const openMenu = (id: string) =>
  row(id)!.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })
  )

test('a row’s menu offers Reopen on a resolved task and Mark as done on an open one', async () => {
  const { tasks, calls } = source([
    task({ id: 'open', lifecycleState: 'in_review' }),
    task({ id: 'gone', lifecycleState: 'cancelled' }),
    task({ id: 'shelved', lifecycleState: 'archived' }),
  ])
  mount({ tasks })
  buttonNamed('Resolved · 2')!.click()
  await until(() => row('gone') !== null, 'the resolved tasks')
  openMenu('gone')
  await until(() => menuItem('Reopen') !== undefined, 'Reopen on the cancelled task')
  choose(menuItem('Reopen')!)
  await until(() => calls.reopened.length === 1, 'the reopen')
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await until(() => menuItem('Reopen') === undefined, 'the menu closed')
  openMenu('shelved')
  await until(() => menuItem('Open') !== undefined, 'the archived task menu')
  // An archived task stays archived.
  expect(menuItem('Reopen')).toBeUndefined()
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await until(() => menuItem('Open') === undefined, 'the menu closed')
  openMenu('open')
  await until(() => menuItem('Mark as done') !== undefined, 'Mark as done on the open task')
  choose(menuItem('Mark as done')!)
  await until(() => calls.completed.length === 1, 'the completion')
  expect(calls).toMatchObject({ reopened: ['gone'], completed: ['open'] })
})
