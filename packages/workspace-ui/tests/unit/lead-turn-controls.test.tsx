// The lead turn's card as its 5 s poll re-reads the turn: what it follows, and what it keeps shown.
import { afterAll, afterEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { ApiClientError, type ApiLeadTurnStatus } from '@adea-ai/api-client'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { publishMachineSelection } = await import('../../src/machine-selection')
const { LeadTurnControls } = await import('../../src/lead-turn-controls')
const { fixtureEvent } = await import('../../../dev-view/src/chat/visual-fixture-data')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  jest.useRealTimers()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const running = {
  schemaVersion: 'adea-lead-turn/v1',
  intentId: 'intent-1',
  messageId: 'message-1',
  state: 'running',
  availability: 'available',
  dispatchId: `dispatch_${'a'.repeat(32)}`,
  executionId: `exe_${'0'.repeat(26)}`,
  attemptId: `att_${'0'.repeat(26)}`,
  selectionRef: `msel_${'a'.repeat(32)}`,
  selectionRevision: 1,
} as ApiLeadTurnStatus

const funding = {
  schemaVersion: 'model-funding-display/v1',
  workspaceId: 'w-controls',
  executionId: running.executionId,
  attemptId: running.attemptId,
  selectionRef: running.selectionRef,
  selectionRevision: 1,
  state: 'ready',
  provider: 'provider',
  providerModel: 'model-one',
  accountRef: 'account',
  authKind: 'api_key',
  fundingSource: 'byo_api',
  fundingOwner: { ownerRef: 'payer', kind: 'provider_account', displayName: 'Payer', revision: 1 },
  authorityRevision: 1,
  expiresAt: '2026-10-08T11:00:00Z',
}

async function land() {
  for (let turn = 0; turn < 40; turn += 1) await Promise.resolve()
  flush()
}
async function advance(ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 1_000) {
    jest.advanceTimersByTime(1_000)
    await land()
  }
}

async function mount(
  status: () => Promise<{ leadTurn: ApiLeadTurnStatus }>,
  extra: Record<string, unknown> = {},
  answered: () => string | undefined = () => undefined
) {
  jest.useFakeTimers()
  jest.setSystemTime(Date.parse('2026-10-08T10:00:00Z'))
  const seen = { reads: 0, timeline: 0 }
  let latest = running
  const read = async () => {
    seen.reads += 1
    const answer = await status()
    latest = answer.leadTurn
    return answer
  }
  const client = {
    getChannelLeadTurn: async () => ({ leadTurn: running }),
    getLeadTurnStatus: read,
    getLeadTurnProgress: async () => ({ leadTurn: latest, events: [], nextSequence: 0 }),
    getModelSelectionFunding: async () => ({ funding }),
    getLeadTurnChildren: async () => ({
      leadTurn: latest,
      childObservations: {
        availability: 'available',
        children: [],
        totalChildren: 0,
        complete: true,
      },
    }),
    localAgentPort: () => undefined,
    hasLocalAgent: () => false,
    ...extra,
  }
  dispose = render(
    () => (
      <LeadTurnControls
        client={client as never}
        workspaceId="w-controls"
        channelId="c-controls"
        audienceEpoch={0}
        answeredMessageId={answered()}
        onTimelineChange={() => {
          seen.timeline += 1
        }}
      />
    ),
    document.body
  )
  await land()
  return seen
}

test('a turn whose answer is not posted yet is followed until it is', async () => {
  let answer: ApiLeadTurnStatus = running
  const seen = await mount(async () => ({ leadTurn: answer }))
  // The run is done; posting its answer was held back for now, and the next read posts it.
  answer = {
    ...running,
    state: 'completed',
    availability: 'unavailable',
    reasonCode: 'PUBLICATION_WITHHELD',
  }
  await advance(5_000)
  expect(document.body.textContent).toContain('Completed')
  expect(seen.timeline).toBe(0)
  answer = { ...running, state: 'completed', publishedMessageId: 'message-2' }
  await advance(5_000)
  expect(seen.timeline).toBe(1)
  // Then nothing is left to follow.
  const reads = seen.reads
  await advance(30_000)
  expect(seen.reads).toBe(reads)
})

test('an answer refused for good, or never posted, is not asked for without end', async () => {
  const withheld: ApiLeadTurnStatus = {
    ...running,
    state: 'completed',
    availability: 'unavailable',
    reasonCode: 'PUBLICATION_WITHHELD',
  }
  let answer = running
  const seen = await mount(async () => ({ leadTurn: answer }))
  answer = {
    ...withheld,
    publicationRefusal: {
      code: 'PI_LEAD_PUBLICATION_REFUSED',
      reasonCode: 'RESULT_NOT_PUBLISHABLE',
      refusalId: 'refusal',
    },
  }
  await advance(5_000)
  let reads = seen.reads
  await advance(30_000)
  expect(seen.reads).toBe(reads)

  dispose!()
  answer = withheld
  const again = await mount(async () => ({ leadTurn: answer }))
  await advance(6 * 60_000)
  reads = again.reads
  await advance(60_000)
  expect(again.reads).toBe(reads)
})

test('a turn not started yet is read again after its reads failed, until one succeeds', async () => {
  // Its machine's connection dropped: before, nothing asked again and the page stayed on
  // "Status unavailable" until the person refreshed it.
  const blocked = {
    schemaVersion: 'adea-lead-turn/v1',
    intentId: running.intentId,
    messageId: running.messageId,
    state: 'blocked',
    availability: 'unavailable',
  } as ApiLeadTurnStatus
  let down = false
  const seen = await mount(
    async () => {
      if (down) throw new Error('RELAY_UNAVAILABLE')
      return { leadTurn: blocked }
    },
    { getChannelLeadTurn: async () => ({ leadTurn: blocked }) }
  )
  down = true
  const refresh = [...document.querySelectorAll('button')].find((button) =>
    /refresh/iu.test(button.getAttribute('aria-label') ?? button.textContent ?? '')
  )
  // Two failed reads in a row say so.
  refresh!.click()
  await land()
  refresh!.click()
  await land()
  await advance(60_000)
  const reads = seen.reads
  await advance(35_000)
  expect(seen.reads).toBeGreaterThan(reads)
  // Further and further apart: every five seconds was seven reads.
  expect(seen.reads - reads).toBeLessThan(3)
  down = false
  // One good read ends it: past the short wait after a send, a turn nobody started is not followed.
  await advance(60_000)
  const after = seen.reads
  await advance(30_000)
  expect(seen.reads).toBe(after)
})

test('a turn that is not there any more is not asked for without end', async () => {
  let gone = false
  const seen = await mount(async () => {
    if (gone) throw new ApiClientError('Not found', 404)
    return { leadTurn: running }
  })
  gone = true
  await advance(15_000)
  expect(shown()).toContain('Status unavailable')
  const { reads } = seen
  await advance(5 * 60_000)
  expect(seen.reads).toBe(reads)
  // The person may still ask.
  gone = false
  ;[...document.querySelectorAll('button')]
    .find((button) =>
      /refresh/iu.test(button.getAttribute('aria-label') ?? button.textContent ?? '')
    )!
    .click()
  await land()
  expect(shown()).not.toContain('Status unavailable')
  await advance(10_000)
  expect(seen.reads).toBeGreaterThan(reads + 1)
})

const shown = () => document.body.textContent ?? ''

test('a payer its machine gave no answer about is read again until the turn can be started', async () => {
  const prepared = {
    ...running,
    state: 'prepared',
    dispatchId: undefined,
    preparationRef: `prep_${'a'.repeat(32)}`,
    preparationExpiresAt: '2026-10-08T10:30:00Z',
  } as ApiLeadTurnStatus
  let down = true
  let payerReads = 0
  await mount(async () => ({ leadTurn: prepared }), {
    getChannelLeadTurn: async () => ({ leadTurn: prepared }),
    getModelSelectionFunding: async () => {
      payerReads += 1
      if (down) throw Object.assign(new Error('RELAY_DEVICE_OFFLINE'), { status: 409 })
      return { funding }
    },
  })
  expect(shown()).toContain('Payer authorization unavailable')
  await advance(60_000)
  const reads = payerReads
  await advance(10_000)
  expect(payerReads).toBeGreaterThan(reads)
  expect(shown()).toContain('Payer authorization unavailable')
  down = false
  await advance(30_000)
  expect(shown()).not.toContain('Payer authorization unavailable')
  expect(shown()).toMatch(/confirm payer/iu)
  // One answer ends it.
  const after = payerReads
  await advance(20_000)
  expect(payerReads).toBe(after)
})

const model = () => document.querySelector('[aria-label="Current model and payer"]')?.textContent

test('the model of a running turn stays shown while the turn is re-read', async () => {
  let release: (() => void) | undefined
  let hold = false
  await mount(async () => {
    if (hold) await new Promise<void>((resolve) => (release = resolve))
    return { leadTurn: running }
  })
  expect(model()).toContain('Model One')
  hold = true
  await advance(5_000)
  expect(release).toBeDefined()
  expect(model()).toContain('Model One')
  release!()
  await land()
  expect(model()).toContain('Model One')
})

test('the work of a finished turn is read once its machine connects', async () => {
  // A chat opened as the app starts reads its last turn before the machine's drivers are in place;
  // a finished turn is not read again by itself.
  let connected = false
  const reads: number[] = []
  const done: ApiLeadTurnStatus = {
    ...running,
    state: 'completed',
    publishedMessageId: 'message-2',
  }
  await mount(async () => ({ leadTurn: done }), {
    leadTurnEvents: () =>
      connected
        ? {
            events: async (afterSeq: number) => {
              reads.push(afterSeq)
              return { events: [], nextSeq: afterSeq, complete: true }
            },
          }
        : undefined,
  })
  await advance(2_000)
  expect(reads).toEqual([])
  connected = true
  publishMachineSelection('w-controls', { machines: [], choice: null })
  await advance(2_000)
  expect(reads).toEqual([0])
})

/** The chat once a follow-up took the place of a turn still under way, which holds it. */
async function mountHeldFollowUp(earlierState: () => Promise<ApiLeadTurnStatus['state']>) {
  jest.useFakeTimers()
  jest.setSystemTime(Date.parse('2026-10-08T10:00:00Z'))
  const held = {
    schemaVersion: 'adea-lead-turn/v1',
    intentId: 'intent-2',
    messageId: 'message-2',
    state: 'blocked',
    availability: 'unavailable',
    reasonCode: 'CONVERSATION_BUSY',
  } as ApiLeadTurnStatus
  const machineQueue = {
    state: 'queued',
    reason: 'conversation',
    expiresAt: '2026-10-09T10:00:00Z',
  }
  const seen = { earlier: 0, timeline: 0 }
  let following = false
  const status = async (_workspaceId: string, intentId: string) => {
    if (intentId === held.intentId) return { leadTurn: held, machineQueue }
    if (!following) return { leadTurn: running }
    seen.earlier += 1
    return { leadTurn: { ...running, state: await earlierState() } }
  }
  const client = {
    getChannelLeadTurn: async () => ({ leadTurn: running }),
    getChannelLeadTurns: async () => ({ leadTurns: [held, running] }),
    getLeadTurnStatus: status,
    prepareLeadTurn: async () => ({ leadTurn: held, machineQueue }),
    getLeadTurnProgress: async () => ({ leadTurn: running, events: [], nextSequence: 0 }),
    getModelSelectionFunding: async () => ({ funding }),
    getLeadTurnChildren: async () => ({ leadTurn: running, childObservations: null }),
    leadTurnEvents: () => undefined,
    localAgentPort: () => undefined,
    hasLocalAgent: () => false,
  }
  const [receipt, setReceipt] = createSignal<ApiLeadTurnStatus | null>(null)
  dispose = render(
    () => (
      <LeadTurnControls
        client={client as never}
        workspaceId="w-controls"
        channelId="c-controls"
        audienceEpoch={0}
        receipt={receipt()}
        sent={receipt() !== null}
        onTimelineChange={() => {
          seen.timeline += 1
        }}
      />
    ),
    document.body
  )
  await land()
  following = true
  setReceipt(held)
  await land()
  expect(document.body.textContent).toContain('Queued')
  return seen
}

test('the turn a follow-up waits behind is read once each poll, and its answer still arrives', async () => {
  let state: ApiLeadTurnStatus['state'] = 'running'
  const seen = await mountHeldFollowUp(async () => state)
  await advance(5_000)
  const before = seen.earlier
  await advance(20_000)
  expect(seen.earlier - before).toBe(4)
  state = 'completed'
  await advance(10_000)
  expect(seen.timeline).toBe(1)
})

test('a slow machine is not asked again for the earlier turn while it still answers', async () => {
  const seen = await mountHeldFollowUp(() => new Promise(() => undefined))
  await advance(25_000)
  expect(seen.earlier).toBe(1)
})

test('what a stopped turn had written stays readable; a posted answer is not drawn twice', async () => {
  await import('@adea-ai/dev-view/chat/lead-turn-transcript')
  const events = [
    {
      ...fixtureEvent(
        '1',
        'turn.assistant_delta',
        { text: 'Half an answer', messageId: 'reply', deltaIndex: 0 },
        'lead-1'
      ),
      runtimeSessionId: `pi-lead:${running.dispatchId}`,
      generation: 1,
      classification: 'workspace_metadata',
    },
  ]
  const show = async (ended: ApiLeadTurnStatus) => {
    await mount(async () => ({ leadTurn: ended }), {
      leadTurnEvents: () => ({
        events: async (afterSeq: number) => ({
          events: afterSeq === 0 ? events : [],
          nextSeq: 1,
          complete: true,
        }),
      }),
    })
    await advance(6_000)
    // The transcript's module loads on its own time.
    jest.useRealTimers()
    await new Promise((resolve) => setTimeout(resolve, 50))
    flush()
    expect(document.querySelector('[data-lead-turn-transcript]')).not.toBeNull()
    return document.body.textContent
  }
  for (const state of ['failed', 'cancelled', 'timed_out'] as const) {
    expect(await show({ ...running, state })).toContain('Half an answer')
    dispose!()
  }
  expect(
    await show({ ...running, state: 'completed', publishedMessageId: 'message-2' })
  ).not.toContain('Half an answer')
})

test('a turn reads as finished as soon as its events end, not at the next poll', async () => {
  let answer: ApiLeadTurnStatus = running
  let finish: (() => void) | undefined
  const seen = await mount(async () => ({ leadTurn: answer }), {
    leadTurnEvents: () => ({
      events: async (afterSeq: number) => {
        await new Promise<void>((resolve) => (finish = resolve))
        return { events: [], nextSeq: afterSeq, complete: true }
      },
    }),
  })
  expect(finish).toBeDefined()
  expect(document.body.textContent).not.toContain('Completed')
  const reads = seen.reads
  answer = { ...running, state: 'completed', publishedMessageId: 'message-2' }
  finish!()
  await land()
  expect(document.body.textContent).toContain('Completed')
  expect(seen.timeline).toBe(1)
  // It takes the place of the poll's read: the finished turn is not read again.
  await advance(30_000)
  expect(seen.reads).toBe(reads + 1)
})

const event = (seq: number, kind: RuntimeEvent['kind'], payload: object) => ({
  ...fixtureEvent(String(seq), kind, { schemaVersion: 1, ...payload }, `event-${seq}`),
  classification: 'workspace_private',
})
const question = (requestId: string, prompt: string) => ({
  requestId,
  eligibility: { eligible: true, command: 'pi-durable.lead.question-answer' },
  questions: [
    {
      id: 'q',
      prompt,
      required: true,
      kind: 'choice',
      multiple: false,
      options: [
        { id: 'one', label: 'One' },
        { id: 'two', label: 'Two' },
      ],
    },
  ],
})

test('a question the turn was stopped on no longer shows a form nobody can fill in', async () => {
  await import('@adea-ai/dev-view/chat/lead-turn-transcript')
  const asked = event(1, 'question.requested', question('answered', 'Which season?'))
  // As the host answers after a stop: the question it was asked last is never resolved.
  const events = [
    asked,
    event(2, 'question.resolved', {
      requestId: 'answered',
      requestEventId: asked.eventId,
      decision: 'answered',
      answers: [{ questionId: 'q', optionIds: ['one'] }],
    }),
    event(3, 'question.requested', question('open', 'Which island?')),
  ]
  let state: ApiLeadTurnStatus['state'] = 'awaiting_input'
  await mount(async () => ({ leadTurn: { ...running, state } }), {
    hasLocalAgent: () => true,
    leadTurnEvents: () => ({
      events: async (afterSeq: number) => ({
        events: events.slice(afterSeq),
        nextSeq: 3,
        complete: state === 'cancelled',
      }),
    }),
  })
  await advance(2_000)
  expect(document.body.textContent).toContain('Which island?')
  state = 'cancelled'
  await advance(6_000)
  expect(document.body.textContent).toContain('Cancelled')
  expect(document.body.textContent).not.toContain('Which island?')
  expect(document.body.textContent).toContain('Which season?')
})

test('a turn whose model provider stopped answering is not drawn as still working', async () => {
  await import('@adea-ai/dev-view/chat/lead-turn-transcript')
  const stopped = { ...running, state: 'unknown' } as const
  await mount(async () => ({ leadTurn: stopped }), {
    getLeadTurnProgress: async () => ({
      leadTurn: stopped,
      events: [
        { sequence: 1, type: 'status', state: 'unknown', causeCode: 'provider_error' },
      ] as never,
      nextSequence: 1,
      availability: 'available',
    }),
    // The host closes the events only when the run reaches its deadline.
    leadTurnEvents: () => ({
      events: async (afterSeq: number) => ({
        events:
          afterSeq === 0
            ? [
                {
                  ...fixtureEvent(
                    '1',
                    'turn.assistant_delta',
                    { text: 'Half an answer', messageId: 'reply', deltaIndex: 0 },
                    'lead-1'
                  ),
                  runtimeSessionId: `pi-lead:${running.dispatchId}`,
                  generation: 1,
                  classification: 'workspace_metadata',
                },
              ]
            : [],
        nextSeq: 1,
        complete: false,
      }),
    }),
  })
  await advance(6_000)
  jest.useRealTimers()
  await new Promise((resolve) => setTimeout(resolve, 50))
  flush()
  const text = document.body.textContent
  expect(text).toContain('Nothing more will run.')
  expect(text).toContain('Half an answer')
  expect(document.querySelector('[data-lead-turn-transcript]')!.textContent).not.toContain(
    'Working'
  )
})

test('a prepared turn whose payer could not be read once can still be started', async () => {
  const prepared = {
    ...running,
    dispatchId: undefined,
    state: 'prepared',
    preparationRef: `prep_${'c'.repeat(32)}`,
    preparationExpiresAt: '2026-10-08T10:30:00Z',
  } as unknown as ApiLeadTurnStatus
  let reads = 0
  await mount(async () => ({ leadTurn: prepared }), {
    getModelSelectionFunding: async () => {
      reads += 1
      if (reads === 1) throw new Error('Failed to fetch')
      return { funding }
    },
  })
  await advance(1_000)
  expect(document.body.textContent).not.toContain('Confirm payer')
  await advance(6_000)
  expect(document.body.textContent).toContain('Confirm payer')
  // Once it is read, a turn that waits for the person is not polled.
  await advance(20_000)
  expect(reads).toBe(2)
})

/** The chat while a turn runs in it, then the turn of a newer message on show. */
async function mountReplaced(how: 'sent here' | 'read for a newer message', first = running) {
  jest.useFakeTimers()
  jest.setSystemTime(Date.parse('2026-10-08T10:00:00Z'))
  const next = {
    ...running,
    intentId: 'intent-2',
    messageId: 'message-2',
    dispatchId: `dispatch_${'b'.repeat(32)}`,
  } as ApiLeadTurnStatus
  const seen = { earlier: first, earlierReads: 0, timeline: 0 }
  let latest = first
  const status = async (_workspaceId: string, intentId: string) => {
    if (intentId === next.intentId) return { leadTurn: next }
    seen.earlierReads += 1
    return { leadTurn: seen.earlier }
  }
  const client = {
    getChannelLeadTurn: async () => ({ leadTurn: latest }),
    getLeadTurnStatus: status,
    getLeadTurnProgress: async (workspaceId: string, intentId: string) => ({
      ...(await status(workspaceId, intentId)),
      events: [],
      nextSequence: 0,
    }),
    getModelSelectionFunding: async () => ({ funding }),
    getLeadTurnChildren: async () => ({ leadTurn: next, childObservations: null }),
    leadTurnEvents: () => undefined,
    localAgentPort: () => undefined,
    hasLocalAgent: () => false,
  }
  const [receipt, setReceipt] = createSignal<ApiLeadTurnStatus | null>(null)
  const [newest, setNewest] = createSignal(first.messageId)
  dispose = render(
    () => (
      <LeadTurnControls
        client={client as never}
        workspaceId="w-controls"
        channelId="c-controls"
        audienceEpoch={0}
        receipt={receipt()}
        newestUserMessageId={newest()}
        onTimelineChange={() => {
          seen.timeline += 1
        }}
      />
    ),
    document.body
  )
  await land()
  latest = next
  if (how === 'sent here') setReceipt(next)
  setNewest(next.messageId)
  await land()
  return seen
}

test('the answer of a running turn still arrives after a newer message’s turn was read', async () => {
  const seen = await mountReplaced('read for a newer message')
  expect(seen.timeline).toBe(0)
  seen.earlier = { ...running, state: 'completed', publishedMessageId: 'message-answer' }
  await advance(5_000)
  expect(seen.timeline).toBe(1)
})

test('a replaced turn is followed until its answer is posted', async () => {
  const seen = await mountReplaced('sent here')
  const withheld = { ...running, state: 'completed' } as ApiLeadTurnStatus
  seen.earlier = withheld
  await advance(5_000)
  const before = seen.timeline
  seen.earlier = { ...withheld, publishedMessageId: 'message-answer' }
  await advance(5_000)
  expect(seen.timeline).toBe(before + 1)
  const reads = seen.earlierReads
  await advance(30_000)
  expect(seen.earlierReads).toBe(reads)
})

test('a finished turn replaced before its answer was posted is still followed', async () => {
  const withheld = { ...running, state: 'completed' } as ApiLeadTurnStatus
  const seen = await mountReplaced('sent here', withheld)
  await advance(5_000)
  const before = seen.timeline
  seen.earlier = { ...withheld, publishedMessageId: 'message-answer' }
  await advance(5_000)
  expect(seen.timeline).toBe(before + 1)
})

const start = () =>
  [...document.querySelectorAll('button')].find(({ textContent }) => textContent?.includes('Start'))

test('a turn started in another window reads as finished once its answer is here', async () => {
  const waiting = {
    ...running,
    state: 'prepared',
    dispatchId: undefined,
    preparationRef: `prep_${'a'.repeat(32)}`,
    preparationExpiresAt: '2026-10-08T11:00:00Z',
  } as ApiLeadTurnStatus
  let turn = waiting
  const [answered, setAnswered] = createSignal<string>()
  const seen = await mount(
    async () => ({ leadTurn: turn }),
    { getChannelLeadTurn: async () => ({ leadTurn: turn }) },
    answered
  )
  expect(start()).toBeDefined()
  // Started, run and answered from the other window; only the answer's message reaches this one.
  turn = { ...running, state: 'completed', publishedMessageId: 'message-answer' }
  await advance(30_000)
  const reads = seen.reads
  setAnswered('message-of-another-turn')
  await land()
  expect(seen.reads).toBe(reads)
  setAnswered(waiting.messageId)
  await land()
  expect(start()).toBeUndefined()
  expect(document.body.textContent).toContain('Completed')
  await advance(30_000)
  expect(seen.reads).toBe(reads + 1)
})
