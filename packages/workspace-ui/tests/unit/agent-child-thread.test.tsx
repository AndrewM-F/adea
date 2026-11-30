import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { AgentThreads } = await import('../../src/agent-threads')
const { childHandoff } = await import('../../src/agent-thread-handoff')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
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

const leadEvents = [
  leadEvent(
    1,
    'tool.requested',
    call('toolu_delegate', 'requested', {
      input: {
        type: 'inline',
        value: { objective: 'Review the settings page for layout bugs.', justification: 'UI' },
      },
    })
  ),
  leadEvent(
    2,
    'subagent.observed',
    call(`subagent:${delegationId}`, 'started', { parentCallId: 'toolu_delegate' })
  ),
]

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

function harness(state: string, reply?: (request: unknown) => Promise<unknown>) {
  const calls: unknown[] = []
  const client = {
    getChannelLeadTurns: async () => ({
      leadTurns: [{ intentId: 'i1', state: 'running', dispatchId, messageId: 'm1' }],
    }),
    getLeadTurnChildren: async () => {
      childReads += 1
      return {
        childObservations: {
          availability: 'available',
          children: [child(state)],
          totalChildren: 1,
          complete: true,
        },
      }
    },
    leadTurnEvents: () => ({
      events: async () => ({ events: leadEvents, nextSeq: 2, complete: true }),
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
      <AgentThreads client={client as never} workspaceId="w" channelId="c" onClose={() => {}} />
    ),
    root
  )
  return calls
}

const tabNamed = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((item) =>
    item.textContent?.includes(name)
  )

/** Opens a child's tab once the panel lists it, and waits for its thread. */
const openTab = async (name: string) => {
  await until(() => tabNamed(name) !== undefined, `the ${name} tab`)
  const tab = tabNamed(name)!
  tab.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
  tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
  tab.click()
  await until(
    () => document.querySelector(`[aria-label="Thread: ${name}"]`) !== null,
    `the ${name} thread`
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
const alertText = () => document.querySelector('[role="alert"]')?.textContent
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
})

test("a child job's tab is its own chat: the handoff, its own run, and a reply box", async () => {
  const calls = harness('running')
  await openTab('reviewer')
  const thread = document.querySelector('[aria-label="Thread: reviewer"]')!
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

test('a finished child keeps its thread but takes no reply', async () => {
  harness('completed')
  await openTab('reviewer')
  const thread = document.querySelector('[aria-label="Thread: reviewer"]')!
  expect(thread.querySelector('textarea')).toBeNull()
  expect(thread.textContent).toContain(
    'reviewer is completed. Replies reach a job only while it runs.'
  )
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
    expect(document.querySelector('[aria-label="Thread: reviewer"]')).not.toBeNull()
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
