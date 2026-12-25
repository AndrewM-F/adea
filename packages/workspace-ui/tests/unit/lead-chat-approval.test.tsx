// adea#448, Dec 22 device round: Octy asked to type into a terminal, its host held the request, and
// no card appeared. The chat runs here on the events the pinned Pi host sends, opened by the app's
// own relay lead client, in a signed-in workspace and in one this machine serves.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { approvalClient, HOST_DISPATCH, HOST_MESSAGE, hostApproval, hostApprovalEvents } =
  await import('../../../api-client/tests/support/pi-host-approval')
const { ConversationSurface, LeadApprovalAuthorityProvider } =
  await import('../../src/conversation-surface')
const { LEAD_TURN_UNREADABLE_COPY } = await import('../../src/lead-turn-unreadable')
const { ViewActiveProvider } = await import('../../src/view-active')
const { until } = await import('./until')
type LeadApprovalAuthority = import('../../src/lead-approval-authority').LeadApprovalAuthority

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const noop = () => undefined
const settled = async () => undefined
const W = 'w-approval'
const lead = {
  id: 'agent-lead',
  workspaceId: W,
  name: 'Octy',
  lifecycleState: 'active',
  isWorkspaceLead: true,
  profile: { id: 'p', state: 'available', version: '1' },
} as unknown as AgentSummary
const channel = {
  createdAt: '2026-12-22T17:00:00.000Z',
  id: 'c-lead',
  kind: 'direct_agent',
  agentId: lead.id,
  lifecycleState: 'active',
  participants: [],
  title: 'Octy',
  updatedAt: '2026-12-22T17:00:00.000Z',
  version: 1,
  visibility: 'private',
  workspaceId: W,
} as unknown as ChannelSummary

const PROMPT = 'Type into a terminal on omarchy: "echo hi\\n"'
const card = () => document.querySelector('[aria-label="Waiting for approval"]')
const button = (name: string) =>
  [...(card()?.querySelectorAll('button') ?? [])].find((item) => item.textContent?.trim() === name)

/** Draws the chat on what the client answers. */
function open(
  client: Awaited<ReturnType<typeof approvalClient>>['client'],
  authority: LeadApprovalAuthority | undefined,
  shown: () => ChannelSummary = () => channel,
  queries = new QueryClient(),
  viewing: () => boolean = () => true
) {
  dispose = render(
    () => (
      <QueryClientProvider client={queries}>
        <ViewActiveProvider value={viewing}>
          <LeadApprovalAuthorityProvider value={() => authority}>
            <ConversationSurface
              agents={[lead]}
              artifacts={[]}
              channel={shown()}
              client={client}
              draft=""
              onDraftChange={noop}
              onOpenTask={noop}
              onMarkRead={settled}
              onMarkThreadRead={settled}
              onMarkThreadUnread={settled}
              onThreadDraftChange={noop}
              onThreadChange={noop}
              searchTargetMessageId={null}
              tasks={[]}
              threadDraft=""
              threadRootMessageId={null}
              workspaceId={W}
            />
          </LeadApprovalAuthorityProvider>
        </ViewActiveProvider>
      </QueryClientProvider>
    ),
    document.body
  )
}

async function chat(
  mode: 'signed-in' | 'local',
  authority: LeadApprovalAuthority | undefined,
  events: () => readonly unknown[] = () => hostApprovalEvents.slice(0, 1),
  initial = 'awaiting_input',
  children: readonly unknown[] = []
) {
  const { client } = await approvalClient({ workspaceId: W, mode, events })
  const turn = {
    schemaVersion: 'adea-lead-turn/v1',
    intentId: 'intent-1',
    messageId: HOST_MESSAGE,
    dispatchId: HOST_DISPATCH,
    state: 'awaiting_input',
    availability: 'available',
  }
  let state = initial
  const decided: unknown[] = []
  const [shown, setShown] = createSignal(channel)
  // Adea's own routes; the turn's events and everything that reads them stay the real client's.
  Object.assign(client, {
    listMessages: async () => ({ messages: [] }),
    getChannelLeadTurn: async (_workspace: string, channelId: string) => ({
      leadTurn: channelId === channel.id ? { ...turn, state } : null,
    }),
    getLeadTurnStatus: async () => ({ leadTurn: { ...turn, state } }),
    getLeadTurnProgress: async () => ({
      leadTurn: { ...turn, state },
      availability: 'available',
      events: [],
      nextSequence: 0,
    }),
    getLeadTurnChildren: async () =>
      children.length
        ? {
            leadTurn: { ...turn, state },
            childObservations: {
              availability: 'available',
              children,
              totalChildren: children.length,
              complete: true,
            },
          }
        : { children: [], nextCursor: null },
    getModelSelectionFunding: async () => ({ funding: { state: 'unavailable' } }),
    listRuntimeNodes: async () => ({
      nodes: [
        {
          controlPlaneRuntimeNodeRefId: 'RNR_Box',
          displayName: 'omarchy',
          pairingState: 'paired',
        },
      ],
    }),
    answerLeadApproval: async (...args: unknown[]) => void decided.push(args),
  })
  open(client, authority, shown)
  /** Opens another conversation with the same agent, which has no turn. */
  const leave = () => setShown({ ...channel, id: 'c-other', title: 'Another chat' })
  return { client, decided, leave, end: (ended = 'timed_out') => (state = ended) }
}

const decision = (value: 'approve' | 'deny') => [
  W,
  {
    dispatchId: HOST_DISPATCH,
    approvalId: hostApproval.requestId,
    effectDigest: hostApproval.effectDigest,
    decision: value,
  },
]

for (const mode of ['signed-in', 'local'] as const) {
  test.each(['Deny', 'Allow once', 'Always allow typing into any terminal on this machine'])(
    `${mode}: the chat asks before Octy types, and only a press decides: %s`,
    async (label) => {
      const granted: unknown[] = []
      const answered: string[] = []
      const { decided } = await chat(mode, {
        canDecide: true,
        onAnswered: (approvalId) => void answered.push(approvalId),
        alwaysAllow: async (...args) => void granted.push(args),
      })
      await until(() => card()?.textContent?.includes(PROMPT) === true, 'the approval card')
      expect(decided).toEqual([])
      // It is asked in the conversation, which scrolls, not beside the composer.
      expect(card()!.closest('[role="log"]')).not.toBeNull()
      // One request, one card: the turn's work does not draw it again with its controls closed.
      expect(document.body.textContent!.split(PROMPT)).toHaveLength(2)
      button(label)!.click()
      await until(() => decided.length === 1, 'the decision')
      expect(decided).toEqual([decision(label === 'Deny' ? 'deny' : 'approve')])
      expect(granted).toEqual(
        label.startsWith('Always') ? [[hostApproval.standingRule, hostApproval.requestId]] : []
      )
      // Taken: a turn read before the machine reports it offers no second answer.
      await until(() => card() === null, 'the card to go')
      expect(answered).toEqual([hostApproval.requestId])
    }
  )

  test(`${mode}: a request this build cannot read is logged and toasted, never approved`, async () => {
    const log = spyOn(console, 'error').mockImplementation(noop)
    try {
      const [asked] = hostApprovalEvents
      const { decided } = await chat(mode, { canDecide: true }, () => [
        { ...asked, payload: { ...asked!.payload, newField: 1 } },
      ])
      await until(() => recordedTitles().includes(LEAD_TURN_UNREADABLE_COPY), 'the toast')
      expect(card()).toBeNull()
      expect(decided).toEqual([])
      expect(log.mock.calls.flat()).toContain('ADEA lead turn: events could not be read')
    } finally {
      log.mockRestore()
    }
  })
}

test('someone who does not own the workspace sees the request without controls', async () => {
  await chat('signed-in', undefined)
  await until(() => card()?.textContent?.includes(PROMPT) === true, 'the approval card')
  expect(card()!.querySelectorAll('button')).toHaveLength(0)
})

test('a settled request leaves no card', async () => {
  await chat('signed-in', { canDecide: true }, () => hostApprovalEvents)
  await until(
    () => document.querySelector('[data-lead-turn-work]') !== null,
    'the work of the turn'
  )
  expect(card()).toBeNull()
  expect(document.body.textContent).not.toContain(PROMPT)
})

test.each(['timed_out', 'running'])(
  'a request its machine let run out leaves no card (turn %s)',
  async (ended) => {
    // The machine sends no expiry event: the turn's own state is what says it.
    const { end } = await chat('signed-in', { canDecide: true })
    await until(() => card() !== null, 'the approval card')
    end(ended)
    document.querySelector<HTMLButtonElement>('button[aria-label="Refresh status"]')!.click()
    await until(() => card() === null, 'the card to go')
    // Nor does the turn's work draw the unanswered request as one still to decide.
    await until(() => !document.body.textContent!.includes(PROMPT), 'the old request to go')
  }
)

test.each([
  ['signed-in', Object.assign(new Error('refused'), { code: 'PI_APPROVAL_NOT_PENDING' })],
  // This computer's own agent host keeps only the message.
  ['local', new Error('PI_APPROVAL_NOT_PENDING')],
] as const)('%s: an answer that comes too late takes the card away', async (mode, refusal) => {
  const { client } = await chat(mode, { canDecide: true })
  Object.assign(client, {
    answerLeadApproval: async () => {
      throw refusal
    },
  })
  await until(() => button('Deny') !== undefined, 'the approval card')
  button('Deny')!.click()
  await until(() => card() === null, 'the card to go')
  expect(recordedTitles()).toContain('This request was already decided or has expired.')
})

test('Always allow reaches the turn it was pressed in when another chat is opened meanwhile', async () => {
  let saved!: () => void
  const { decided, leave } = await chat('signed-in', {
    canDecide: true,
    alwaysAllow: () => new Promise<void>((resolve) => (saved = resolve)),
  })
  await until(() => card() !== null, 'the approval card')
  button('Always allow typing into any terminal on this machine')!.click()
  await until(
    () => button('Deny')?.getAttribute('aria-disabled') === 'true',
    'the rule being saved'
  )
  leave()
  await until(() => card() === null, 'the other chat')
  saved()
  await until(() => decided.length === 1, 'the approval')
  expect(decided[0]).toEqual(decision('approve'))
  expect(recordedTitles()).not.toContain('That did not work. Nothing was approved. Try again.')
})

const questionEvent = {
  ...hostApprovalEvents[0],
  kind: 'question.requested',
  payload: {
    schemaVersion: 1,
    requestId: 'pi-question:0123456789abcdef0123456789abcdef',
    eligibility: { eligible: true, command: 'pi-durable.lead.question-answer' },
    questions: [{ id: 'branch', prompt: 'Which branch?', required: true, kind: 'text' }],
  },
}

const questionField = () =>
  document.querySelector<HTMLTextAreaElement>('[data-slot="questionnaire"] textarea')

/** The chat once a message was sent while its turn waited: the machine holds the follow-up. */
async function queuedChat(
  mode: 'signed-in' | 'local',
  events?: () => readonly unknown[],
  reasonCode = 'CONVERSATION_BUSY',
  watch: Readonly<{ viewing?: () => boolean; onList?: () => void; onStatus?: () => void }> = {}
) {
  const { client, decided } = await chat(mode, { canDecide: true }, events, 'running')
  // The turn the chat shows now is the follow-up's; the one it waits for is asking the person.
  const waiting = {
    schemaVersion: 'adea-lead-turn/v1',
    intentId: 'intent-1',
    messageId: HOST_MESSAGE,
    dispatchId: HOST_DISPATCH,
    state: 'awaiting_input',
    availability: 'available',
  }
  const held = {
    schemaVersion: 'adea-lead-turn/v1',
    intentId: 'intent-2',
    messageId: 'message-2',
    state: 'blocked',
    availability: 'unavailable',
    reasonCode,
  }
  dispose?.()
  document.body.innerHTML = ''
  Object.assign(client, {
    getChannelLeadTurn: async () => ({ leadTurn: held }),
    getChannelLeadTurns: async () => {
      watch.onList?.()
      return { leadTurns: [held, { ...waiting, state: 'running' }] }
    },
    getLeadTurnStatus: async (_workspace: string, intentId: string) => {
      if (intentId === 'intent-1') watch.onStatus?.()
      return { leadTurn: intentId === 'intent-1' ? waiting : held }
    },
  })
  open(client, { canDecide: true }, undefined, undefined, watch.viewing)
  return { client, decided }
}

test('a question can be answered as soon as it shows, not at the next look at the turn', async () => {
  let asking = false
  const { end } = await chat(
    'local',
    { canDecide: true },
    () => {
      if (!asking) return []
      return [questionEvent]
    },
    'running'
  )
  await until(() => document.body.textContent!.includes('Running'), 'the running turn')
  await new Promise((resolve) => setTimeout(resolve, 50))
  // The machine asks after the turn was last read as running.
  end('awaiting_input')
  asking = true
  await until(() => questionField() !== null, 'the question')
  await until(() => questionField()?.disabled === false, 'the question to take an answer')
})

test('a message queued behind a waiting turn keeps that turn’s approval in the chat', async () => {
  const { decided } = await queuedChat('signed-in')
  await until(() => document.body.textContent!.includes('Queued'), 'the queued follow-up')
  await until(() => card()?.textContent?.includes(PROMPT) === true, 'the earlier turn’s request')
  button('Deny')!.click()
  await until(() => decided.length === 1, 'the denial')
  expect(decided[0]).toEqual(decision('deny'))
})

test('a message queued behind a waiting turn keeps that turn’s question in the chat', async () => {
  await queuedChat('local', () => [questionEvent])
  await until(() => document.body.textContent!.includes('Queued'), 'the queued follow-up')
  await until(() => questionField()?.disabled === false, 'the earlier turn’s question')
})

// A signed-in machine refuses the follow-up instead of holding it, and Adea records only that the
// turn was not prepared.
test('a message the machine refused behind a waiting turn keeps that turn’s approval', async () => {
  await queuedChat('signed-in', undefined, 'EXECUTION_UNAVAILABLE')
  await until(() => card()?.textContent?.includes(PROMPT) === true, 'the earlier turn’s request')
})

const turnOf = (intentId: string, messageId: string, state: string) => ({
  schemaVersion: 'adea-lead-turn/v1',
  intentId,
  messageId,
  dispatchId: intentId === 'intent-1' ? HOST_DISPATCH : `dispatch_${'e'.repeat(32)}`,
  state,
  availability: 'available',
})

const userMessage = (id: string, sequence: number) => ({
  id,
  channelId: channel.id,
  workspaceId: W,
  sender: { kind: 'user', userId: 'u' },
  bodyText: `Message ${sequence}`,
  artifactIds: [],
  mentions: [],
  deleted: false,
  sequence,
  version: 1,
  createdAt: '2026-12-25T00:00:00.000Z',
  updatedAt: '2026-12-25T00:00:00.000Z',
})

test('a turn started on another device shows its request in the open chat', async () => {
  const { client } = await chat('signed-in', { canDecide: true })
  dispose?.()
  document.body.innerHTML = ''
  const done = turnOf('intent-0', 'message-0', 'completed')
  const asking = turnOf('intent-1', HOST_MESSAGE, 'awaiting_input')
  let elsewhere = false
  let latestReads = 0
  const byIntent = (_workspace: string, intentId: string) =>
    intentId === 'intent-1' ? asking : done
  Object.assign(client, {
    listMessages: async () => ({
      messages: [userMessage('message-0', 1), ...(elsewhere ? [userMessage(HOST_MESSAGE, 2)] : [])],
    }),
    getChannelLeadTurn: async () => {
      latestReads += 1
      return { leadTurn: elsewhere ? asking : done }
    },
    getLeadTurnStatus: async (workspace: string, intentId: string) => ({
      leadTurn: byIntent(workspace, intentId),
    }),
    getLeadTurnProgress: async (workspace: string, intentId: string) => ({
      leadTurn: byIntent(workspace, intentId),
      availability: 'available',
      events: [],
      nextSequence: 0,
    }),
  })
  const queries = new QueryClient()
  open(client, { canDecide: true }, undefined, queries)
  await until(() => document.body.textContent!.includes('Message 1'), 'the chat')
  await until(() => latestReads === 1, 'its latest turn')
  // The other device's message reaches this window the way every live message does.
  elsewhere = true
  // Not awaited: reads this client does not answer retry for seconds.
  void queries.invalidateQueries()
  await until(() => document.body.textContent!.includes('Message 2'), 'the message sent elsewhere')
  await until(() => card()?.textContent?.includes(PROMPT) === true, 'its turn’s request')
  expect(latestReads).toBe(2)
})

test('a queued follow-up finds the turn it waits behind once, then reads only that turn', async () => {
  const lists: number[] = []
  const native = { set: globalThis.setInterval, clear: globalThis.clearInterval }
  const ticks = new Map<unknown, () => void>()
  globalThis.setInterval = ((run: () => void, ms: number) => {
    const handle = native.set(() => undefined, 1_000_000)
    if (ms === 5_000) ticks.set(handle, run)
    return handle
  }) as typeof setInterval
  globalThis.clearInterval = ((handle: Parameters<typeof clearInterval>[0]) => {
    ticks.delete(handle)
    native.clear(handle)
  }) as typeof clearInterval
  const [viewing, setViewing] = createSignal(true)
  try {
    let statuses = 0
    await queuedChat('signed-in', undefined, undefined, {
      viewing,
      onList: () => void lists.push(1),
      onStatus: () => void (statuses += 1),
    })
    await until(() => card() !== null, 'the earlier turn’s request')
    const listed = lists.length
    const tick = async () => {
      for (const run of ticks.values()) run()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const before = statuses
    await tick()
    await tick()
    expect(statuses).toBe(before + 2)
    expect(lists.length).toBe(listed)
    // Another view is on screen: nothing is read for this one.
    setViewing(false)
    await new Promise((resolve) => setTimeout(resolve, 20))
    await tick()
    expect(statuses).toBe(before + 2)
    setViewing(true)
    await until(() => statuses === before + 3, 'the turn to be read when the view is back')
  } finally {
    globalThis.setInterval = native.set
    globalThis.clearInterval = native.clear
  }
})

const answer = {
  ...userMessage('answer-1', 2),
  sender: { kind: 'agent', agentId: lead.id },
  bodyText: 'Which is why I asked.',
}

for (const [how, press] of [
  ['its turn is read', () => button('Deny')!.click()],
  [
    'the queued message starts',
    () => document.querySelector<HTMLButtonElement>('[aria-label="Refresh status"]')!.click(),
  ],
] as const)
  test(`the answer a queued message waited for shows once ${how}`, async () => {
    const { client } = await queuedChat('signed-in')
    const before = client as unknown as Record<string, (...args: string[]) => Promise<any>>
    const { getLeadTurnStatus } = before
    let over = false
    let posted = false
    Object.assign(client, {
      listMessages: async () => ({
        messages: [userMessage(HOST_MESSAGE, 1), ...(posted ? [answer] : [])],
      }),
      getLeadTurnStatus: async (workspace: string, intentId: string) => {
        const { leadTurn } = await getLeadTurnStatus!(workspace, intentId)
        if (!over) return { leadTurn }
        if (intentId !== 'intent-1') return { leadTurn: { ...leadTurn, state: 'prepared' } }
        // The read that sees the turn finished posts its answer.
        posted = true
        return { leadTurn: { ...leadTurn, state: 'completed', publishedMessageId: answer.id } }
      },
    })
    await until(() => card() !== null, 'the earlier turn’s request')
    over = true
    press()
    await until(() => document.body.textContent!.includes(answer.bodyText), 'the answer')
  })

const openInDev = () =>
  document.querySelector<HTMLButtonElement>('[aria-label="Open in Dev: Reviewer"]')

test('a child job of the chat’s turn opens in Dev where the host has one', async () => {
  const opened: string[] = []
  const child = {
    delegationId: 'dlg_1',
    childExecutionId: 'exe_1',
    runtimeSessionId: 'ses_1',
    role: 'Reviewer',
    state: 'running',
    awaitingInput: false,
    stopRequested: false,
    acceptedAt: '2026-12-22T17:00:00.000Z',
    updatedAt: '2026-12-22T17:00:00.000Z',
    revision: 1,
  }
  await chat(
    'signed-in',
    { canDecide: true, openSession: (session) => void opened.push(session) },
    undefined,
    undefined,
    [child]
  )
  await until(() => openInDev() !== null, 'the child job')
  openInDev()!.click()
  expect(opened).toEqual(['ses_1'])
})

const stop = () =>
  document.querySelector<HTMLButtonElement>('[aria-label="Stop the current reply"]')

// Nothing but the queued message was on show, so a stuck reply held the chat until its deadline.
for (const state of ['running', 'unknown'])
  test(`a queued message leaves a Stop for the ${state} reply it waits behind`, async () => {
    const { client } = await queuedChat('local', () => [])
    dispose?.()
    document.body.innerHTML = ''
    const { getLeadTurnStatus } = client as unknown as Record<string, (...args: string[]) => any>
    const stopped: string[] = []
    const earlier = () =>
      turnOf('intent-1', HOST_MESSAGE, stopped.length ? 'cancelling' : state) as never
    Object.assign(client, {
      getChannelLeadTurns: async () => ({
        leadTurns: [
          { ...turnOf('intent-2', 'message-2', 'blocked'), dispatchId: undefined },
          earlier(),
        ],
      }),
      getLeadTurnStatus: async (workspace: string, intentId: string) =>
        intentId === 'intent-1' ? { leadTurn: earlier() } : getLeadTurnStatus!(workspace, intentId),
      cancelLeadTurn: async (_workspace: string, intentId: string) => {
        stopped.push(intentId)
        return { leadTurn: earlier() }
      },
    })
    open(client, { canDecide: true })
    await until(() => document.body.textContent!.includes('Queued'), 'the queued follow-up')
    await until(() => stop() !== null, 'the Stop of the earlier turn')
    stop()!.click()
    await until(() => stopped.length > 0, 'the stop')
    expect(stopped).toEqual(['intent-1'])
  })

test('an undecided reply a message waits behind is read rarely: it asks the person nothing', async () => {
  const native = { set: globalThis.setInterval, clear: globalThis.clearInterval }
  const ticks = new Map<unknown, () => void>()
  globalThis.setInterval = ((run: () => void, ms: number) => {
    const handle = native.set(() => undefined, 1_000_000)
    if (ms === 5_000) ticks.set(handle, run)
    return handle
  }) as typeof setInterval
  globalThis.clearInterval = ((handle: Parameters<typeof clearInterval>[0]) => {
    ticks.delete(handle)
    native.clear(handle)
  }) as typeof clearInterval
  const now = Date.now
  try {
    const { client } = await queuedChat('signed-in', undefined, 'EXECUTION_UNAVAILABLE')
    dispose?.()
    document.body.innerHTML = ''
    ticks.clear()
    const { getLeadTurnStatus } = client as unknown as Record<string, (...args: string[]) => any>
    const undecided = turnOf('intent-1', HOST_MESSAGE, 'unknown') as never
    let reads = 0
    Object.assign(client, {
      getChannelLeadTurns: async () => ({ leadTurns: [undecided] }),
      getLeadTurnStatus: async (workspace: string, intentId: string) => {
        if (intentId !== 'intent-1') return getLeadTurnStatus!(workspace, intentId)
        reads += 1
        return { leadTurn: undecided }
      },
      cancelLeadTurn: async () => ({ leadTurn: turnOf('intent-1', HOST_MESSAGE, 'cancelling') }),
    })
    open(client, { canDecide: true })
    await until(() => stop() !== null, 'the Stop of the undecided reply')
    const before = reads
    const tick = async () => {
      for (const run of ticks.values()) run()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    for (let count = 0; count < 5; count += 1) await tick()
    expect(reads).toBe(before)
    Date.now = () => now() + 31_000
    await tick()
    expect(reads).toBe(before + 1)
    // Once stopped it ends soon, and the message behind it goes: it is read at the usual pace.
    stop()!.click()
    await new Promise((resolve) => setTimeout(resolve, 20))
    await tick()
    expect(reads).toBe(before + 2)
  } finally {
    Date.now = now
    globalThis.setInterval = native.set
    globalThis.clearInterval = native.clear
  }
})
