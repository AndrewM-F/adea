import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedToasts, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { AgentTasks } = await import('../../src/agent-tasks')
const { childHandoff } = await import('../../src/agent-subtask-handoff')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const { promisesSettled, until } = await import('./until')
const dispatchId = `dispatch_${'a'.repeat(32)}`
const delegationId = `dlg_${'1'.repeat(26)}`
const runtimeSessionId = `ses_${'2'.repeat(26)}`

const leadEvent = (seq: number, kind: string, payload: Record<string, unknown>) =>
  ({
    schemaVersion: 1,
    eventId: `evt-${seq}`,
    runtimeSessionId: `pi-lead:${dispatchId}`,
    harnessRunId: dispatchId,
    generation: 1,
    seq: String(seq),
    occurredAt: '2026-11-11T10:00:00.000Z',
    receivedAt: '2026-11-11T10:00:00.000Z',
    source: 'native',
    sourceEventId: `pi-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_private',
    kind,
    payload,
  }) as never

const call = (callId: string, phase: string, extra: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  callId,
  phase,
  permissionEligibility: 'unknown',
  name: 'delegate_child',
  ...extra,
})

const SHORT_OBJECTIVE = 'Review the settings page for layout bugs.'
/** What the lead's delegate call asks; a test sets a long brief to see it clamped. */
let objective = SHORT_OBJECTIVE
afterEach(() => {
  objective = SHORT_OBJECTIVE
})

const leadEventsFor = (text: string) => [
  leadEvent(
    1,
    'tool.requested',
    call('toolu_delegate', 'requested', {
      input: { type: 'inline', value: { objective: text, justification: 'UI' } },
    })
  ),
  leadEvent(
    2,
    'subagent.observed',
    call(`subagent:${delegationId}`, 'started', { parentCallId: 'toolu_delegate' })
  ),
]
const leadEvents = leadEventsFor(SHORT_OBJECTIVE)

const child = (state: string) => ({
  delegationId,
  childExecutionId: `exe_${'3'.repeat(26)}`,
  runtimeSessionId,
  role: 'reviewer',
  state,
  awaitingInput: false,
  stopRequested: false,
  acceptedAt: '2026-11-11T10:00:00.000Z',
  updatedAt: '2026-11-11T10:00:00.000Z',
  revision: 1,
})

let childReads = 0

/** The task whose conversation the lead's turn runs in. */
const task = {
  id: 'task-1',
  title: 'Review the settings page',
  objective: '',
  lifecycleState: 'in_progress',
  priority: 'normal',
  conversation: { channelId: 'c' },
  createdAt: '2026-11-11T10:00:00.000Z',
  updatedAt: '2026-11-11T10:00:00.000Z',
  version: 1,
} as never

/** The chat's recent lead turns, newest first; a test adds one to start another turn. */
const firstTurn = { intentId: 'i1', state: 'running', dispatchId, messageId: 'm1' }
let turns: Record<string, unknown>[] = [firstTurn]
/** The job's state once a test moves it on from the one it mounted with. */
let laterState: string | undefined
/** What the machine answers a cancel of the job. */
let cancelAnswer: () => Promise<unknown> = async () => ({})
afterEach(() => {
  turns = [firstTurn]
  laterState = undefined
  cancelAnswer = async () => ({})
})

function harness(state: string, reply?: (request: unknown) => Promise<unknown>) {
  const calls: unknown[] = []
  const client = {
    getAwaitingLeadTurns: async () => ({ leadTurns: [] }),
    getChannelLeadTurns: async () => ({
      leadTurns: turns,
    }),
    getLeadTurnChildren: async (_workspaceId: string, intentId: string) => {
      childReads += 1
      const children = intentId === 'i1' ? [child(laterState ?? state)] : []
      return {
        childObservations: {
          availability: 'available',
          children,
          totalChildren: children.length,
          complete: true,
        },
      }
    },
    cancelLeadTurnChild: () => cancelAnswer(),
    leadTurnEvents: () => ({
      events: async () => ({ events: leadEventsFor(objective), nextSeq: 2, complete: true }),
    }),
    leadSessionEvents: (workspaceId: string, session: unknown) => {
      calls.push(['session', workspaceId, session])
      return { events: async () => ({ events: [], nextSeq: 0, complete: true }) }
    },
    messageLeadChild: async (workspaceId: string, request: unknown) => {
      calls.push(['reply', workspaceId, request])
      return reply ? reply(request) : { outcome: 'delivered' }
    },
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentTasks
        client={client as never}
        workspaceId="w"
        channelId="c"
        tasks={{
          state: () => 'ready',
          list: () => [task],
          refresh: () => undefined,
          complete: async () => undefined,
          reply: async () => undefined,
        }}
        onClose={() => {}}
      />
    ),
    root
  )
  return calls
}

const subtaskNamed = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[data-task-subtasks] button')].find((item) =>
    item.textContent?.includes(name)
  )

/** Opens the task, then the child job's subtask once the task lists it, and waits for its chat. */
const openTab = async (name: string) => {
  await until(() => document.querySelector('[data-task-row="task-1"]') !== null, 'the task')
  if (!document.querySelector('[data-task-detail]'))
    document.querySelector<HTMLButtonElement>('[data-task-row="task-1"]')!.click()
  await until(() => subtaskNamed(name) !== undefined, `the ${name} subtask`)
  subtaskNamed(name)!.click()
  await until(
    () => document.querySelector(`[aria-label="Subtask: ${name}"]`) !== null,
    `the ${name} subtask chat`
  )
}

// Runs every poll the panel has set up (the turn list and the child jobs), as if 5 seconds passed.
const pollNow = async (polls: Array<() => void>) => {
  const before = childReads
  for (const poll of polls.slice()) poll()
  await until(() => childReads > before, 'the polled child jobs')
  // The fakes answer through promises alone, so the poll's whole update has run after this.
  await promisesSettled()
}

const replyIds = (calls: unknown[]) =>
  calls
    .filter((entry) => (entry as unknown[])[0] === 'reply')
    .map((entry) => ((entry as unknown[])[2] as { requestId: string }).requestId)
/** A refused reply is a toast, so the reply box keeps its place. */
const alertText = () => recordedToasts.filter((entry) => entry.tone === 'error').at(-1)?.title
const draft = () => (document.querySelector('textarea') as HTMLTextAreaElement | null)?.value
/** Types a reply and waits until the box offers to send it. */
const typeReply = async (text: string) => {
  type(text)
  await until(
    () => document.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled === false,
    'Send offered'
  )
}

const capturePolls = () => {
  const polls: Array<() => void> = []
  const original = globalThis.setInterval
  globalThis.setInterval = ((handler: () => void) => {
    polls.push(handler)
    return original(() => {}, 1_000_000)
  }) as typeof setInterval
  return { polls, restore: () => void (globalThis.setInterval = original) }
}

const submit = () => (document.querySelector('button[type="submit"]') as HTMLButtonElement).click()

const type = (text: string) => {
  const input = document.querySelector('textarea[aria-label="Reply to reviewer"]')!
  ;(input as HTMLTextAreaElement).value = text
  input.dispatchEvent(new InputEvent('input', { bubbles: true }))
}

test("the lead's handoff is read from the delegate call its subagent link names", () => {
  expect(childHandoff(leadEvents, delegationId)).toBe('Review the settings page for layout bugs.')
  expect(childHandoff(leadEvents, `dlg_${'9'.repeat(26)}`)).toBeUndefined()
  expect(childHandoff(leadEvents.slice(1), delegationId)).toBeUndefined()
  // Pi Roam names the words by the tool: the task of a new subagent, the message to one it has.
  for (const value of [{ task: 'Look for tea' }, { message: 'Look for tea' }]) {
    const input = { type: 'inline', value }
    const asked = leadEvent(1, 'tool.requested', call('toolu_delegate', 'requested', { input }))
    expect(childHandoff([asked, leadEvents[1]!], delegationId)).toBe('Look for tea')
  }
})

test("a child job's tab is its own chat: the handoff, its own run, and a reply box", async () => {
  const calls = harness('running')
  await openTab('reviewer')
  const thread = document.querySelector('[aria-label="Subtask: reviewer"]')!
  expect(thread.querySelector('[aria-label="Handoff from Octy"]')!.textContent).toBe(
    'Octy asked reviewerReview the settings page for layout bugs.'
  )
  // The child's own run is read on the machine, sealed under the lead turn's prompt message.
  expect(calls).toContainEqual(['session', 'w', { runtimeSessionId, messageId: 'm1' }])

  await typeReply('Also check the narrow layout.')
  ;(thread.querySelector('button[type="submit"]') as HTMLButtonElement).click()
  await until(() => replyIds(calls).length === 1 && draft() === '', 'the sent reply')
  const replies = calls.filter((entry) => (entry as unknown[])[0] === 'reply') as unknown[][]
  expect(replies).toHaveLength(1)
  expect(replies[0]![2]).toMatchObject({
    dispatchId,
    delegationId,
    messageId: 'm1',
    text: 'Also check the narrow layout.',
  })
  expect((replies[0]![2] as { requestId: string }).requestId).toMatch(
    /^pi-child-message:[0-9a-f]{32}$/
  )
  // A sent reply clears the draft.
  expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe('')
})

test('a refused reply says why, keeps the draft, and a retry repeats the same request', async () => {
  let refuse = true
  const calls = harness('running', async () => {
    if (refuse) throw Object.assign(new Error('refused'), { code: 'RELAY_UNAVAILABLE' })
    return { outcome: 'delivered' }
  })
  await openTab('reviewer')
  await typeReply('Ship it')
  submit()
  await until(() => alertText() !== undefined, 'the refusal')
  expect(alertText()).toBe('Your reply could not be sent. Try again.')
  expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Ship it')
  refuse = false
  await until(
    () => document.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled === false,
    'Send offered again'
  )
  submit()
  await until(() => replyIds(calls).length === 2, 'the retried reply')
  const ids = replyIds(calls)
  expect(ids[1]).toBe(ids[0]!)
})

test('text typed while a reply is on its way stays for the next one', async () => {
  const answer = Promise.withResolvers<unknown>()
  const calls = harness('running', () => answer.promise)
  await openTab('reviewer')
  await typeReply('Ship it')
  submit()
  await until(() => replyIds(calls).length === 1, 'the reply on its way')
  type('Ship it, and tell the team')
  answer.resolve({ outcome: 'delivered' })
  await promisesSettled()
  expect(draft()).toBe('Ship it, and tell the team')
})

test('a finished child keeps its thread but takes no reply and offers no cancel', async () => {
  harness('completed')
  await openTab('reviewer')
  const thread = document.querySelector('[aria-label="Subtask: reviewer"]')!
  expect(thread.querySelector('textarea')).toBeNull()
  // The state badge says it finished; no line explains replies, and no dead Cancel job shows.
  expect(thread.textContent).not.toContain('Replies reach')
  expect(thread.querySelector('[aria-label="Cancel job: reviewer"]')).toBeNull()
})

test('a running child offers Cancel job in its thread', async () => {
  harness('running')
  await openTab('reviewer')
  const thread = document.querySelector('[aria-label="Subtask: reviewer"]')!
  expect(thread.querySelector('[aria-label="Cancel job: reviewer"]')).not.toBeNull()
})

test('a short brief shows whole, with no toggle', async () => {
  harness('running')
  await openTab('reviewer')
  const handoff = document.querySelector('[aria-label="Handoff from Octy"]')!
  expect(handoff.querySelector('blockquote')!.hasAttribute('data-clamped')).toBe(false)
  expect(handoff.querySelector('button')).toBeNull()
})

test('a long brief is a small quote held to four lines, opened with Show more', async () => {
  objective = Array.from(
    { length: 12 },
    (_, line) => `Step ${line + 1}: read the checkout code and note what could go wrong.`
  ).join('\n')
  harness('running')
  await openTab('reviewer')
  const handoff = document.querySelector('[aria-label="Handoff from Octy"]')!
  const quote = handoff.querySelector('blockquote')!
  expect(quote.hasAttribute('data-clamped')).toBe(true)
  expect(quote.className).toContain('line-clamp-4')
  expect(quote.className).toContain('text-xs')
  const toggle = handoff.querySelector('button')!
  expect(toggle.textContent).toBe('Show more')
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  toggle.click()
  await until(() => toggle.textContent === 'Show less', 'the opened brief')
  expect(quote.hasAttribute('data-clamped')).toBe(false)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  toggle.click()
  await until(() => toggle.textContent === 'Show more', 'the closed brief')
  expect(quote.hasAttribute('data-clamped')).toBe(true)
})

test('a poll that re-reads the same child keeps its tab, its draft and its retry id', async () => {
  const { polls, restore } = capturePolls()
  try {
    let refuse = true
    const calls = harness('running', async () => {
      if (refuse) throw Object.assign(new Error('refused'), { code: 'RELAY_UNAVAILABLE' })
      return { outcome: 'delivered' }
    })
    await openTab('reviewer')
    await typeReply('Ship it')
    submit()
    await until(() => alertText() !== undefined, 'the refusal')
    const textarea = document.querySelector('textarea')
    await pollNow(polls)
    await pollNow(polls)
    // The same thread is still open, with the same reply box and draft.
    expect(document.querySelector('[aria-label="Subtask: reviewer"]')).not.toBeNull()
    expect(document.querySelector('textarea')).toBe(textarea)
    expect((textarea as HTMLTextAreaElement).value).toBe('Ship it')
    refuse = false
    submit()
    await until(() => replyIds(calls).length === 2, 'the retried reply')
    const ids = replyIds(calls)
    expect(ids[1]).toBe(ids[0]!)
    // The child's own run is opened once, not again on every poll.
    expect(calls.filter((entry) => (entry as unknown[])[0] === 'session')).toHaveLength(1)
  } finally {
    restore()
  }
})

test("a job's chat stays with its own turn when the conversation starts another", async () => {
  const { polls, restore } = capturePolls()
  try {
    const calls = harness('running')
    await openTab('reviewer')
    await typeReply('Check the footer too')
    turns = [
      {
        intentId: 'i2',
        state: 'running',
        dispatchId: `dispatch_${'b'.repeat(32)}`,
        messageId: 'm2',
      },
      { ...firstTurn, state: 'completed' },
    ]
    await pollNow(polls)
    submit()
    await until(() => replyIds(calls).length === 1, 'the sent reply')
    const [sent] = calls.filter((entry) => (entry as unknown[])[0] === 'reply') as unknown[][]
    expect(sent![2]).toMatchObject({ dispatchId, delegationId, messageId: 'm1' })
    // Its run is not opened again under the new turn's message, and its brief stays.
    expect(calls.filter((entry) => (entry as unknown[])[0] === 'session')).toHaveLength(1)
    const chat = document.querySelector('[aria-label="Subtask: reviewer"]')!
    expect(chat.querySelector('[aria-label="Handoff from Octy"]')).not.toBeNull()
    // The job is still followed, so its end shows here.
    laterState = 'completed'
    await pollNow(polls)
    expect(chat.textContent).toContain('completed')
  } finally {
    restore()
  }
})

test('a reply being typed when its job finishes stays, and sending it says why it cannot go', async () => {
  const { polls, restore } = capturePolls()
  try {
    harness('running', async () => {
      throw Object.assign(new Error('ended'), { code: 'PI_CHILD_NOT_RUNNING' })
    })
    await openTab('reviewer')
    await typeReply('Check the footer too')
    laterState = 'completed'
    await pollNow(polls)
    expect(document.querySelector('[aria-label="Subtask: reviewer"]')!.textContent).toContain(
      'completed'
    )
    expect(draft()).toBe('Check the footer too')
    submit()
    await until(() => alertText() !== undefined, 'the refusal')
    expect(alertText()).toBe(
      "reviewer has finished, so it can't take a reply. Ask Octy in the conversation instead."
    )
    expect(draft()).toBe('Check the footer too')
  } finally {
    restore()
  }
})

test('a cancel of a job that did not go through says so', async () => {
  cancelAnswer = async () => {
    throw new Error('offline')
  }
  harness('running')
  await openTab('reviewer')
  document.querySelector<HTMLButtonElement>('[aria-label="Cancel job: reviewer"]')!.click()
  await until(() => recordedToasts.length > 0, 'the outcome')
  expect(recordedToasts.at(-1)?.title).toBe(
    'The cancel request for reviewer may have taken effect. Refresh the jobs before asking again.'
  )
})
