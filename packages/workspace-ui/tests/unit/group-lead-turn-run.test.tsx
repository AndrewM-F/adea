// #388: a turn its addresser just asked for in a signed-in group starts by itself, as in a 1:1 chat.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentHqApiClient, ApiAddressedTurn, ApiLeadTurnStatus } from '@adea-ai/api-client'
import type { GroupAddressing } from '../../src/group-addressing'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { MessageTurns } = await import('../../src/group-addressing')
const { GroupLeadTurnRun } = await import('../../src/group-lead-turn-run')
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

const admitted = {
  schemaVersion: 'adea-lead-turn/v1',
  intentId: 'intent-1',
  messageId: 'message-1',
  state: 'blocked',
  reasonCode: 'ADMISSION_SERVICE_UNAVAILABLE',
  availability: 'available',
} as unknown as ApiLeadTurnStatus

/** Renders the addresser's admitted turn and says which intents were prepared. */
function open(sent: boolean) {
  const prepared: string[] = []
  const client = {
    getLeadTurnStatus: async () => ({ leadTurn: admitted }),
    getChannelLeadTurn: async () => ({ leadTurn: admitted }),
    getLeadTurnProgress: async () => ({ events: [], nextCursor: null }),
    prepareLeadTurn: async (_workspaceId: string, intentId: string) => {
      prepared.push(intentId)
      return { leadTurn: { ...admitted, state: 'prepared' } }
    },
  } as unknown as AgentHqApiClient
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <GroupLeadTurnRun
        client={client}
        workspaceId="workspace-1"
        channelId="channel-1"
        audienceEpoch={1}
        intentId="intent-1"
        sent={sent}
        agentLabel="Octy"
        onTimelineChange={() => undefined}
      />
    ),
    root
  )
  return { prepared, root }
}

test('a group turn asked from this view prepares by itself, once', async () => {
  const { prepared } = open(true)
  await until(() => prepared.length > 0, 'the turn to prepare')
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(prepared).toEqual(['intent-1'])
})

test('a group turn read back later waits for the person', async () => {
  const { prepared, root } = open(false)
  await until(() => root.querySelector('button') !== null, 'the turn controls')
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(root.querySelector('button')).not.toBeNull()
  expect(prepared).toEqual([])
})

test('a group turn asked long ago says it waits for the person, not that it is preparing', async () => {
  const addressing = {
    askedHere: () => false,
    audienceEpoch: () => 1,
    cancelStates: () => ({}),
    currentUserId: () => 'me',
    intents: () => [],
    leadTurnHost: {
      channelId: () => 'channel-1',
      client: { getLeadTurnStatus: async () => ({ leadTurn: admitted }) },
      workspaceId: 'workspace-1',
    },
    qualify: () => ({ label: 'Octy' }),
    readAddressRequest: async () => ({
      outcomes: [{ agentId: 'octy', status: 'admitted', turnId: 'turn-1' }],
    }),
    refresh: () => undefined,
    requestRevision: () => 0,
    turns: () => [
      {
        addresserUserId: 'me',
        agentId: 'octy',
        causalId: 'turn:message-1',
        createdAt: new Date(Date.now() - 60 * 60_000).toISOString(),
        dispatched: true,
        dispatchRevision: 1,
        id: 'turn-1',
        leadTurnIntentId: 'intent-1',
        parentTurnId: null,
        state: 'dispatching',
        triggerMessageId: 'message-1',
      } as unknown as ApiAddressedTurn,
    ],
    unavailable: () => false,
  } as unknown as GroupAddressing
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => <MessageTurns addressing={addressing} hasRequest messageId="message-1" />,
    root
  )
  const run = () => root.querySelector('[data-group-lead-turn]')
  await until(() => Boolean(run()?.querySelector('button')), 'the turn controls')
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(run()?.textContent).not.toContain('Preparing')
  expect(run()?.textContent).toContain('Review to try again')
})

test('a re-read of the group’s turns keeps the controls the person is using', async () => {
  const turn = {
    addresserUserId: 'me',
    agentId: 'octy',
    causalId: 'turn:message-1',
    createdAt: '2026-12-25T10:00:00.000Z',
    dispatched: true,
    dispatchRevision: 1,
    id: 'turn-1',
    leadTurnIntentId: 'intent-1',
    parentTurnId: null,
    state: 'dispatching',
    triggerMessageId: 'message-1',
  } as unknown as ApiAddressedTurn
  const [turns, setTurns] = createSignal<readonly ApiAddressedTurn[]>([turn])
  const [revision, setRevision] = createSignal(0)
  let reads = 0
  const addressing = {
    askedHere: () => false,
    audienceEpoch: () => 1,
    cancelStates: () => ({}),
    currentUserId: () => 'me',
    intents: () => [],
    leadTurnHost: {
      channelId: () => 'channel-1',
      client: { getLeadTurnStatus: async () => ({ leadTurn: admitted }) },
      workspaceId: 'workspace-1',
    },
    qualify: () => ({ label: 'Octy' }),
    readAddressRequest: async () => {
      reads += 1
      return {
        outcomes: [
          { agentId: 'octy', status: 'admitted', turnId: 'turn-1' },
          // Still pending, so the next poll reads the request again.
          { agentId: 'other', status: 'pending', turnId: 'turn-2' },
        ],
      }
    },
    refresh: () => undefined,
    requestRevision: revision,
    turns,
    unavailable: () => false,
  } as unknown as GroupAddressing
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => <MessageTurns addressing={addressing} hasRequest messageId="message-1" />,
    root
  )
  const controls = () => root.querySelector('[data-group-lead-turn] button')
  await until(() => controls() !== null, 'the turn controls')
  await until(() => reads === 1, 'the first read of the request')
  await new Promise((resolve) => setTimeout(resolve, 50))
  const shown = controls()

  setTurns([{ ...turn }])
  setRevision(1)
  await until(() => reads === 2, 'the re-read of the request')
  expect(root.textContent).not.toContain('Loading addressing status')
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(controls()).toBe(shown)
})

test('a poll of the group’s turns reads a message’s request only until none of its agents is pending', async () => {
  const [polls, setPolls] = createSignal(0)
  let status = 'pending'
  let reads = 0
  const addressing = {
    askedHere: () => false,
    audienceEpoch: () => 1,
    cancelStates: () => ({}),
    currentUserId: () => 'me',
    intents: () => [],
    qualify: () => ({ label: 'Octy' }),
    readAddressRequest: async () => {
      reads += 1
      return {
        outcomes: [
          { agentId: 'octy', status, turnId: 'turn-1' },
          { agentId: 'other', status: 'not_lead', turnId: 'turn-2' },
        ],
      }
    },
    refresh: () => undefined,
    // Another message's request changes this too.
    requestRevision: polls,
    turns: () => [],
    // Every poll hands over a new page, which this reads.
    unavailable: () => polls() < 0,
  } as unknown as GroupAddressing
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => <MessageTurns addressing={addressing} hasRequest messageId="message-1" />,
    root
  )
  const poll = async () => {
    setPolls((count) => count + 1)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  await until(() => reads === 1, 'the first read of the request')
  status = 'admitted'
  await poll()
  expect(reads).toBe(2)
  await poll()
  await poll()
  expect(reads).toBe(2)
})

const running = (intentId: string) =>
  ({
    ...admitted,
    dispatchId: `dispatch_${intentId}`,
    intentId,
    state: 'running',
  }) as unknown as ApiLeadTurnStatus
const runOf = (intentId: string) => document.querySelector(`[data-group-lead-turn="${intentId}"]`)!

test('two Agents answering at once each show their own picture, never Octy’s for both', async () => {
  const client = {
    getLeadTurnProgress: async (_workspaceId: string, intentId: string) => ({
      events: [],
      leadTurn: running(intentId),
      nextSequence: 0,
    }),
    getLeadTurnStatus: async (_workspaceId: string, intentId: string) => ({
      leadTurn: running(intentId),
    }),
    hasLocalAgent: () => false,
    leadTurnEvents: () => undefined,
    localAgentPort: () => undefined,
  } as unknown as AgentHqApiClient
  const run = (intentId: string, agentLabel: string, agentAvatar?: string) => (
    <GroupLeadTurnRun
      client={client}
      workspaceId="workspace-1"
      channelId="channel-1"
      audienceEpoch={1}
      intentId={intentId}
      sent={false}
      agentLabel={agentLabel}
      agentAvatar={agentAvatar}
      onTimelineChange={() => undefined}
    />
  )
  dispose = render(
    () => (
      <>
        {run('intent-1', 'Octy', '/octy.png')}
        {run('intent-2', 'Rhea')}
      </>
    ),
    document.body
  )
  await until(
    () => ['intent-1', 'intent-2'].every((id) => runOf(id).textContent?.includes('Thinking')),
    'both Agents at work'
  )
  expect(runOf('intent-1').querySelector('img')?.getAttribute('src')).toBe('/octy.png')
  expect(runOf('intent-2').querySelector('img')).toBeNull()
})
