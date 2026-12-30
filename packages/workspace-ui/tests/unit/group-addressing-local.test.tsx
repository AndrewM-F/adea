// #388: a group on this machine with several Agents. Its @ list offers the group's own Agents and
// picking one addresses it, the recipient picker says every addressed Agent answers, the roster says
// which Agent keeps one memory across chats, and a new conversation can start as a group.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ApiAddressedTurn } from '@adea-ai/api-client'
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createMemo, createSignal } = await import('solid-js')
const { MessageComposer } = await import('../../src/message-composer')
const { GroupRecipientPicker, GroupRoster, MessageTurns } =
  await import('../../src/group-addressing')
const { groupMentionAgents, groupMentions } = await import('../../src/group-mentions')
const { addressingMode, qualifyAgent, qualifyContext, turnPresentation } =
  await import('../../src/addressed-turn-model')
const { groupStartSubmission, newConversationGroupAgents } =
  await import('../../src/new-conversation-model')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const HOME = 'wrk_home'
const agent = (id: string, name: string, extra: Partial<AgentSummary> = {}) =>
  ({ id, name, workspaceId: HOME, lifecycleState: 'active', ...extra }) as AgentSummary
const octy = agent('octy', 'Octy', { isWorkspaceLead: true })
const researcher = agent('researcher', 'Researcher')
const grok = agent('grok', 'Grok Bot', {
  external: {
    provider: 'grok_bot',
    state: 'ready',
    webhookSet: true,
    sharedContext: true,
    groups: true,
  },
})
const outsider = agent('outsider', 'Outsider')
const agents = [octy, researcher, grok, outsider]

const group = {
  id: 'group-1',
  kind: 'group',
  groupTurns: 'every_addressed_agent',
  lifecycleState: 'active',
  participants: [
    { kind: 'user', userId: 'me' },
    { kind: 'agent', agentId: 'octy' },
    { kind: 'agent', agentId: 'researcher' },
    { kind: 'agent', agentId: 'grok' },
  ],
  title: 'Launch plan',
  visibility: 'participants',
  workspaceId: HOME,
} as unknown as ChannelSummary

describe('@mentions in a group', () => {
  test("offer only the group's Agents and address only them, once each", () => {
    expect(groupMentionAgents(group, agents).map(({ id }) => id)).toEqual([
      'octy',
      'researcher',
      'grok',
    ])
    expect(
      groupMentions(group, [
        { kind: 'agent', agentId: 'grok' },
        { kind: 'agent', agentId: 'outsider' },
        { kind: 'user', userId: 'me' },
        { kind: 'agent', agentId: 'grok' },
        { kind: 'agent', agentId: 'octy' },
      ])
    ).toEqual(['grok', 'octy'])
  })
})

/** A group's addressing as the controller hands it over, for this machine's own Home. */
function fakeAddressing() {
  const [chosen, setChosen] = createSignal<readonly string[]>([])
  const context = qualifyContext(agents, [])
  const roster = ['octy', 'researcher', 'grok'].map((id) => qualifyAgent(id, HOME, context))
  const recipients = () => chosen()
  const mode = createMemo(() => addressingMode(roster.filter((a) => chosen().includes(a.agentId))))
  return {
    roster: () => roster,
    recipients,
    setRecipients: setChosen,
    addRecipient: (id: string) =>
      setChosen((current) => (current.includes(id) ? current : [...current, id])),
    mentionAgents: () => groupMentionAgents(group, agents),
    mentionsIn: () => [],
    ambiguousMentions: () => [],
    mode,
    canRunLead: () => true,
    offersOwnMachine: () => false,
    askedHere: () => false,
    everyAgentRuns: () => true,
    canAsk: () => true,
    silentReason: () => null,
    sharesMemory: (id: string) => id === 'grok',
    humans: () => [{ key: 'me', label: 'You', self: true }],
    agentAvatar: () => undefined,
    audience: () => 'Participants only',
    personLabel: () => undefined,
    failed: () => false,
    unavailable: () => false,
    stale: () => false,
    loaded: () => true,
    complete: () => true,
    refresh: () => undefined,
  } as never as import('../../src/group-addressing').GroupAddressing & {
    recipients: () => readonly string[]
  }
}

describe('addressing a group on this machine', () => {
  test('picking an Agent from the @ list addresses it, beside the picker', async () => {
    const addressing = fakeAddressing()
    const root = document.createElement('div')
    document.body.append(root)
    const [draft, setDraft] = createSignal('')
    dispose = render(
      () => (
        <>
          <GroupRecipientPicker addressing={addressing} />
          <MessageComposer
            agents={groupMentionAgents(group, agents)}
            artifacts={[]}
            channelId="group-1"
            draft={draft()}
            onDraftChange={setDraft}
            onMention={(picked) => addressing.addRecipient(picked.id)}
            onSubmit={async () => undefined}
          />
        </>
      ),
      root
    )
    expect(root.textContent).toContain('No Agent addressed')
    expect(root.textContent).toContain('Pick them here or type @ and a name.')
    // Every Agent of the group is a choice; one outside it never is.
    const toggles = () => [
      ...root.querySelectorAll('[aria-label="Agents your next message addresses"] button'),
    ]
    expect(toggles().map((button) => button.textContent)).toEqual([
      'Octy',
      'Researcher',
      'Grok Bot',
    ])

    const field = root.querySelector('textarea')!
    for (const character of 'Ask @Gro') {
      field.value += character
      field.dispatchEvent(new InputEvent('input', { bubbles: true, data: character }))
    }
    const suggestion = () =>
      [...root.querySelectorAll<HTMLElement>('[role="option"]')].find((option) =>
        option.textContent?.includes('Grok Bot')
      )
    await until(() => suggestion() !== undefined, 'the mention suggestion')
    expect(
      [...root.querySelectorAll('[role="option"]')].some(
        (option) => option.textContent === 'Outsider'
      )
    ).toBe(false)
    suggestion()!.click()
    await until(() => draft() === 'Ask @Grok Bot ', 'the picked mention')
    expect(addressing.recipients()).toEqual(['grok'])
    await until(() => root.textContent?.includes('Addressing Grok Bot') === true, 'the address')
    expect(root.textContent).toContain('Each addressed Agent answers once, as itself.')
    expect(root.textContent).not.toContain('Only the group’s lead runs turns')
  })

  test('a name several Agents share says that none of them is asked yet', () => {
    const addressing = { ...fakeAddressing(), ambiguousMentions: () => ['Rhea'] }
    const root = document.createElement('div')
    document.body.append(root)
    dispose = render(() => <GroupRecipientPicker addressing={addressing} />, root)
    expect(root.querySelector('[data-group-ambiguous]')?.textContent).toBe(
      'More than one Agent is called Rhea, so none of them is asked yet. Pick the one you mean here or from the @ list.'
    )
  })

  test('a signed-in group offers a linked agent only to whoever linked it', () => {
    const addressing = {
      ...fakeAddressing(),
      canAsk: (id: string) => id !== 'grok',
      silentReason: (id: string) => (id === 'researcher' ? 'It can’t answer here.' : null),
      everyAgentRuns: () => false,
      mode: () => ({ kind: 'single' as const, label: 'Addressing Octy' }),
    }
    const root = document.createElement('div')
    document.body.append(root)
    dispose = render(() => <GroupRecipientPicker addressing={addressing} />, root)
    const toggle = (name: string) =>
      [...root.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === name
      )!
    expect(toggle('Grok Bot').getAttribute('aria-disabled')).toBe('true')
    expect(toggle('Octy').getAttribute('aria-disabled')).not.toBe('true')
    expect(root.textContent).toContain(
      'Grok Bot: Only the person who linked this agent can ask it.'
    )
    expect(root.querySelector('[data-group-silent]')?.textContent).toBe(
      'Researcher: It can’t answer here.'
    )
    expect(root.textContent).toContain('Each addressed Agent answers once, as itself.')
  })

  test('a plain member is told who can ask, and addresses no one', () => {
    const addressing = { ...fakeAddressing(), canRunLead: () => false }
    const root = document.createElement('div')
    document.body.append(root)
    dispose = render(() => <GroupRecipientPicker addressing={addressing} />, root)
    expect(root.textContent).toContain(
      'Only workspace owners and admins can ask Agents here. Your messages still reach everyone in the conversation.'
    )
    expect(root.querySelector('[aria-label="Agents your next message addresses"]')).toBeNull()
  })

  test('a member who could connect a computer of their own is offered to, and addresses no one', () => {
    const addressing = {
      ...fakeAddressing(),
      canRunLead: () => false,
      offersOwnMachine: () => true,
    }
    const root = document.createElement('div')
    document.body.append(root)
    dispose = render(() => <GroupRecipientPicker addressing={addressing} />, root)
    expect(root.textContent).toContain('Connect your computer to ask Agents here.')
    expect(root.textContent).not.toContain('Only workspace owners')
    expect(root.querySelector('[aria-label="Agents your next message addresses"]')).toBeNull()
    const connect = [...root.querySelectorAll('button')].find(
      (button) => button.textContent === 'Connect'
    )!
    connect.click()
    expect(globalThis.location.hash).toBe('#settings/machines')
    globalThis.location.hash = ''
  })

  test("the roster names the group's Agents and the one that shares one memory, with no grant management", () => {
    const root = document.createElement('div')
    document.body.append(root)
    dispose = render(() => <GroupRoster addressing={fakeAddressing()} />, root)
    expect(root.textContent).toContain('Grok Bot: Shares one memory across chats')
    expect(root.textContent).not.toContain('Researcher: Shares')
    expect(root.textContent).not.toContain('Manage group')
    // This machine's own Agents read by name alone, not as "Another workspace".
    const labels = [...root.querySelectorAll('li[aria-label]')].map((item) =>
      item.getAttribute('aria-label')
    )
    expect(labels).toEqual(['You', 'Octy', 'Researcher', 'Grok Bot'])
  })
})

const turn = (extra: Partial<ApiAddressedTurn>) =>
  ({
    id: 't',
    causalId: 't',
    channelId: 'group-1',
    triggerMessageId: 'm',
    agentId: 'grok',
    addressedLabel: `${HOME}:grok`,
    addresserUserId: 'me',
    dispatchRevision: 1,
    parentTurnId: null,
    depth: 0,
    budget: { maxDepth: 0, maxTurns: 8 },
    state: 'dispatching',
    dispatched: true,
    leadTurnIntentId: null,
    responseMessageId: null,
    createdAt: '',
    updatedAt: '',
    ...extra,
  }) as ApiAddressedTurn

describe('turn states', () => {
  test('an external Agent reads as far as its message got, never as answered early', () => {
    const external = (delivery: 'queued' | 'sent' | 'failed' | 'answered', failureCode = null) =>
      turnPresentation(
        turn({
          state:
            delivery === 'answered'
              ? 'responded'
              : delivery === 'failed'
                ? 'failed'
                : 'dispatching',
          external: { delivery, failureCode, late: false },
        })
      )
    expect(external('queued')).toMatchObject({ label: 'Sending', live: true })
    expect(external('sent')).toMatchObject({
      label: 'Sent',
      detail: 'Sent. Waiting for an answer.',
      live: true,
    })
    expect(external('answered')).toMatchObject({ label: 'Answered', tone: 'success' })
    expect(
      turnPresentation(
        turn({
          state: 'failed',
          external: { delivery: 'failed', failureCode: 'RATE_LIMITED' as never, late: false },
        })
      )
    ).toMatchObject({
      label: 'Not delivered',
      detail: 'Not delivered: the provider is limiting runs right now',
    })
  })

  test('a cancelled external turn reads cancelled, not as a delivery', () => {
    expect(
      turnPresentation(
        turn({ state: 'cancelled', external: { delivery: 'sent', failureCode: null, late: false } })
      )
    ).toMatchObject({ label: 'Cancelled', live: false })
  })

  test("a Pi Agent's failed turn says so", () => {
    expect(turnPresentation(turn({ state: 'failed', agentId: 'octy' }))).toMatchObject({
      label: 'Failed',
      live: false,
    })
  })
})

describe('starting a group from New conversation', () => {
  test('offers only Agents that can join a group, and addresses them all', () => {
    const unlinked = agent('old', 'Old Bot', {
      external: {
        provider: 'grok_bot',
        state: 'revoked',
        webhookSet: true,
        sharedContext: true,
        groups: true,
      },
    })
    const noGroups = agent('solo', 'Solo Bot', {
      external: { provider: 'grok_bot', state: 'ready', webhookSet: true, sharedContext: true },
    })
    expect(
      newConversationGroupAgents([octy, researcher, grok, unlinked, noGroups]).map(({ id }) => id)
    ).toEqual(['octy', 'researcher', 'grok'])
    const submission = groupStartSubmission(
      {
        artifactIds: [],
        bodyText: 'Plan @Grok Bot',
        idempotencyKey: 'k',
        mentions: [{ kind: 'agent', agentId: 'grok' }],
      },
      ['octy', 'grok', 'researcher']
    )
    expect(submission.idempotencyKey).toBe('k')
    expect(submission.mentions).toEqual([
      { kind: 'agent', agentId: 'octy' },
      { kind: 'agent', agentId: 'grok' },
      { kind: 'agent', agentId: 'researcher' },
    ])
  })
})

test("a refresh keeps an Agent's row, and what the person confirmed in it", async () => {
  const addressed = {
    id: 'turn-1',
    agentId: 'octy',
    triggerMessageId: 'msg-1',
    dispatchRevision: 1,
    parentTurnId: null,
    state: 'claimed',
  } as unknown as ApiAddressedTurn
  const [turns, setTurns] = createSignal<readonly ApiAddressedTurn[]>([addressed])
  const addressing = {
    ...fakeAddressing(),
    audienceEpoch: () => 1,
    requestRevision: () => 0,
    turns,
    intents: () => [],
    cancelStates: () => ({}),
    currentUserId: () => 'me',
    qualify: () => ({ label: 'Octy' }),
  } as never as import('../../src/group-addressing').GroupAddressing
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => <MessageTurns addressing={addressing} messageId="msg-1" />, root)
  const row = root.querySelector('[data-addressed-turn]')
  expect(row).not.toBeNull()
  setTurns([{ ...addressed, state: 'failed' } as ApiAddressedTurn])
  await until(() => root.querySelector('[data-addressed-turn="failed"]') !== null)
  expect(root.querySelector('[data-addressed-turn]')).toBe(row)
})

const intentOf = (agentId: string) => ({
  key: agentId,
  agentId,
  dispatchRevision: 1,
  triggerMessageId: 'm-1',
  status: 'failed',
  failure: { text: 'Not delivered.', retryable: true },
})
const buttons = (text: string) =>
  [...document.querySelectorAll('button')].filter((entry) => entry.textContent?.trim() === text)

test('dismissing an undelivered request keeps the keyboard among the rows left', async () => {
  const [intents, setIntents] = createSignal([intentOf('octy'), intentOf('grok')])
  const addressing = {
    ...fakeAddressing(),
    audienceEpoch: () => 1,
    cancelStates: () => ({}),
    turns: () => [],
    intents,
    qualifyIntent: ({ agentId }: { agentId: string }) => ({ label: agentId }),
    dismiss: (key: string) => setIntents((all) => all.filter((intent) => intent.key !== key)),
  } as never as import('../../src/group-addressing').GroupAddressing
  dispose = render(() => <MessageTurns addressing={addressing} messageId="m-1" />, document.body)
  await until(() => buttons('Dismiss').length === 2, 'both requests')
  buttons('Dismiss')[0]!.focus()
  buttons('Dismiss')[0]!.click()
  await until(() => buttons('Dismiss').length === 1, 'one request left')
  expect(document.activeElement === buttons('Retry')[0]).toBe(true)
})
