// adea#448, Dec 22 device round: Octy asked to type into a terminal, its host held the request, and
// no card appeared. The chat runs here on the events the pinned Pi host sends, opened by the app's
// own relay lead client, in a signed-in workspace and in one this machine serves.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { approvalClient, HOST_DISPATCH, HOST_MESSAGE, hostApproval, hostApprovalEvents } =
  await import('../../../api-client/tests/support/pi-host-approval')
const { ConversationSurface, LeadApprovalAuthorityProvider } =
  await import('../../src/conversation-surface')
const { LEAD_TURN_UNREADABLE_COPY } = await import('../../src/lead-turn-unreadable')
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

async function chat(
  mode: 'signed-in' | 'local',
  authority: LeadApprovalAuthority | undefined,
  events: () => readonly unknown[] = () => hostApprovalEvents.slice(0, 1)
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
  let state = turn.state
  const decided: unknown[] = []
  // Adea's own routes; the turn's events and everything that reads them stay the real client's.
  Object.assign(client, {
    listMessages: async () => ({ messages: [] }),
    getChannelLeadTurn: async () => ({ leadTurn: { ...turn, state } }),
    getLeadTurnStatus: async () => ({ leadTurn: { ...turn, state } }),
    getLeadTurnProgress: async () => ({
      leadTurn: { ...turn, state },
      availability: 'available',
      events: [],
      nextSequence: 0,
    }),
    getLeadTurnChildren: async () => ({ children: [], nextCursor: null }),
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
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <LeadApprovalAuthorityProvider value={() => authority}>
          <ConversationSurface
            agents={[lead]}
            artifacts={[]}
            channel={channel}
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
      </QueryClientProvider>
    ),
    document.body
  )
  return { client, decided, end: (ended = 'timed_out') => (state = ended) }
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
  test(`${mode}: the chat asks before Octy types, and only a press decides`, async () => {
    const granted: unknown[] = []
    const { decided } = await chat(mode, {
      canDecide: true,
      alwaysAllow: async (...args) => void granted.push(args),
    })
    await until(() => card()?.textContent?.includes(PROMPT) === true, 'the approval card')
    expect(decided).toEqual([])
    // It is asked in the conversation, which scrolls, not beside the composer.
    expect(card()!.closest('[role="log"]')).not.toBeNull()
    // One request, one card: the turn's work does not draw it again with its controls closed.
    expect(document.body.textContent!.split(PROMPT)).toHaveLength(2)
    button('Deny')!.click()
    await until(() => decided.length === 1, 'the denial')
    expect(decided[0]).toEqual(decision('deny'))
    await until(() => button('Allow once')?.disabled === false, 'the card again')
    button('Allow once')!.click()
    await until(() => decided.length === 2, 'the approval')
    expect(decided[1]).toEqual(decision('approve'))
    expect(granted).toEqual([])
    await until(
      () => button('Always allow type into any terminal on this machine')?.disabled === false,
      'the card once more'
    )
    button('Always allow type into any terminal on this machine')!.click()
    await until(() => decided.length === 3, 'the kept rule')
    expect(granted).toEqual([[hostApproval.standingRule, hostApproval.requestId]])
  })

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
