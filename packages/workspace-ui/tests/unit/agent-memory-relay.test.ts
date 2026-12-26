import { describe, expect, test } from 'bun:test'
import type { ApiAgentModelProfile } from '@adea-ai/api-client'
import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'

import {
  agentMemoryInstructions,
  fileAgentMemoryProposals,
  turnAgentOf,
  withAgentMemoryContext,
  type AgentMemoryRelayClient,
} from '../../src/agent-memory-relay'
import { withAgentModelProfile } from '../../src/agent-model-profile-choice'
import { agentProfileOptions, selectedAgentProfileOption } from '../../src/agent-profile-options'

type Channel = Parameters<typeof turnAgentOf>[0]

const direct = { id: 'ch_direct', kind: 'direct', agentId: 'agt_1', participants: [] }
const group = {
  id: 'ch_group',
  kind: 'group',
  agentId: null,
  participants: [
    { kind: 'user', userId: 'usr_1' },
    { kind: 'agent', agentId: 'agt_2' },
  ],
}

function fakeClient(
  channel: object,
  memory: { text: string; unreadable?: boolean }[] = [],
  calls: unknown[][] = [],
  agents: object[] = []
) {
  return {
    getMessage: async (_workspaceId: string, messageId: string) => ({
      message: { id: messageId, channelId: (channel as Channel).id, sender: { kind: 'user' } },
    }),
    getChannel: async () => ({ channel }),
    listAgents: async () => {
      calls.push(['agents'])
      return agents
    },
    listAddressedTurns: async () => ({
      nextAfter: null,
      turns: [{ agentId: 'agt_3', leadTurnIntentId: 'int_asked' }],
    }),
    listAgentMemory: async (_workspaceId: string, agentId: string) => {
      calls.push(['list', agentId])
      return { memory, proposals: [] }
    },
    proposeAgentMemory: async (...args: unknown[]) => {
      calls.push(['propose', ...args])
      return 1
    },
  } as unknown as AgentMemoryRelayClient
}

/** The instructions the direct chat of `agent` carries. */
async function instructionsFor(agent: object, calls: unknown[][]) {
  const context = await withAgentMemoryContext({
    client: fakeClient({ ...direct, agentId: 'agt_named' }, [], calls, [agent]),
    workspaceId: 'ws_1',
  })({ messageId: 'msg_1' } as never)
  return context && (JSON.parse(context) as { instructions: string }).instructions
}

test('only the first message of a chat of one’s own says that the chat starts there', async () => {
  const messages = [{ id: 'msg_a' }, { id: 'msg_b' }].map((message, index) => ({
    ...message,
    sequence: 40 + index,
    channelId: 'ch_new',
    sender: { kind: 'user' },
  }))
  let reads = 0
  const contextOf = async (id: string, channel: object) => {
    const base = fakeClient(channel)
    const source = withAgentMemoryContext({
      client: {
        ...base,
        getMessage: async () => ({ message: messages.find((message) => message.id === id) }),
        listMessages: async (_ws: string, _ch: string, page: { beforeSequence: number }) => {
          reads += 1
          return { messages: messages.filter(({ sequence }) => sequence < page.beforeSequence) }
        },
      } as unknown as AgentMemoryRelayClient,
      workspaceId: 'ws_1',
    })
    const text = await source({ messageId: id } as never)
    return text && (JSON.parse(text) as { context?: string }).context
  }
  const chat = { ...direct, id: 'ch_new', kind: 'direct_agent' }
  expect(await contextOf('msg_a', chat)).toBe('\n')
  expect(await contextOf('msg_b', chat)).toBeUndefined()
  expect(await contextOf('msg_a', chat)).toBe('\n')
  expect(reads).toBe(1)
  expect(await contextOf('msg_b', { ...chat, id: 'ch_older' })).toBeUndefined()
  // A project's channel is read by others.
  expect(await contextOf('msg_a', { ...chat, id: 'ch_p', kind: 'project' })).toBeUndefined()
  const users = [1, 2].map((user) => ({ kind: 'user', userId: `usr_${user}` }))
  expect(await contextOf('msg_a', { ...chat, id: 'ch_two', participants: users })).toBeUndefined()
})

describe('signed-in Agent memory on the relay (adea#440)', () => {
  test("a turn's Agent is the direct chat's, or a group's only Agent", () => {
    expect(turnAgentOf(direct as unknown as Channel)).toBe('agt_1')
    expect(turnAgentOf(group as unknown as Channel)).toBe('agt_2')
  })

  test('instructions keep facts oldest first, within the budget', () => {
    expect(agentMemoryInstructions([' ', ''])).toBeUndefined()
    const text = agentMemoryInstructions(['Prefers tea', 'Lives in Lisbon'])!
    expect(text.split('\n').slice(1)).toEqual(['- Prefers tea', '- Lives in Lisbon'])
    const many = agentMemoryInstructions(Array.from({ length: 10 }, () => 'x'.repeat(1_500)))!
    expect(many).toContain('more not shown')
    expect(many.length).toBeLessThan(9_000)
  })

  test("a person's direct chat carries their saved facts; a group never does", async () => {
    const calls: unknown[][] = []
    const source = withAgentMemoryContext({
      client: fakeClient(direct, [{ text: 'Prefers tea' }, { text: '', unreadable: true }], calls),
      workspaceId: 'ws_1',
    })
    const context = JSON.parse((await source({ messageId: 'msg_1' } as never))!)
    expect(context.schemaVersion).toBe('lead-context/v1')
    expect(context.instructions).toContain('- Prefers tea')
    expect(calls).toEqual([['agents'], ['list', 'agt_1']])

    const groupCalls: unknown[][] = []
    const inGroup = withAgentMemoryContext({
      client: fakeClient(group, [{ text: 'Prefers tea' }], groupCalls),
      workspaceId: 'ws_1',
    })
    expect(await inGroup({ messageId: 'msg_2' } as never)).toBeUndefined()
    expect(groupCalls).toEqual([])
  })

  test('an Agent the person created is told its name; the lead is read once and told nothing', async () => {
    expect(await instructionsFor({ id: 'agt_named', name: ' Ada\n' }, [])).toBe(
      'You are Ada, an agent the person created in ADEA. Answer as Ada.'
    )
    const lead = { id: 'agt_named', name: 'Octy', isWorkspaceLead: true }
    const calls: unknown[][] = []
    expect(await instructionsFor(lead, calls)).toBeUndefined()
    expect(await instructionsFor(lead, calls)).toBeUndefined()
    expect(calls.filter(([name]) => name === 'agents')).toHaveLength(1)
  })

  test('what a group’s other Agent proposed is filed for it, from the message that asked', async () => {
    const calls: unknown[][] = []
    const read: string[] = []
    const client = fakeClient({ ...group, agentId: 'agt_2' }, [], calls)
    const filed = await fileAgentMemoryProposals({
      client: {
        ...client,
        getMessage: async (workspaceId, messageId) => {
          read.push(messageId)
          return client.getMessage(workspaceId, messageId)
        },
      },
      workspaceId: 'ws_files',
      content: { openField: async () => JSON.stringify([{ key: 'tea', text: 'Prefers tea' }]) },
      intentId: 'int_asked',
      messageId: 'msg_host',
      triggerMessageId: 'msg_asked_by',
      seal: { ckv: 1, nonce: 'n', ciphertext: 'c' },
    })
    expect(filed).toBe(1)
    expect(read).toEqual(['msg_asked_by'])
    expect(calls[0]!.slice(0, 3)).toEqual(['propose', 'ws_files', 'agt_3'])
  })

  test('a completed turn files its opened proposals once', async () => {
    const calls: unknown[][] = []
    const opened: string[] = []
    const input = {
      client: fakeClient(direct, [], calls),
      workspaceId: 'ws_files',
      content: {
        openField: async (messageId: string, field: string) => {
          opened.push(`${messageId}:${field}`)
          return JSON.stringify([{ key: 'tea', text: 'Prefers tea' }])
        },
      },
      intentId: 'int_1',
      messageId: 'msg_1',
      seal: { ckv: 1, nonce: 'n', ciphertext: 'c' },
    }
    expect(await fileAgentMemoryProposals(input)).toBe(1)
    expect(await fileAgentMemoryProposals(input)).toBe(0)
    expect(opened).toEqual(['msg_1:memory-proposals'])
    expect(calls).toEqual([
      ['propose', 'ws_files', 'agt_1', 'int_1', [{ key: 'tea', text: 'Prefers tea' }]],
    ])
  })
})

const fast: ApiAgentModelProfile = {
  id: 'mp_1',
  name: 'Fast',
  connectionRef: 'conn_1',
  providerModel: 'deepseek-v4.1-flash',
  thinkingLevel: 'low',
  revision: 1,
  agentCount: 1,
  updatedAt: '2026-12-20T00:00:00.000Z',
}

describe('named model profiles (adea#437)', () => {
  test('the pickers list each named profile after Octy and select the Agent’s own', () => {
    const options = agentProfileOptions(undefined, { profiles: [fast], state: 'ready' })
    expect(options.map((option) => option.label)).toEqual(['Octy', 'Fast'])
    expect(options[0]!.modelProfileId).toBeNull()
    expect(options[1]).toMatchObject({
      value: 'model:mp_1',
      modelProfileId: 'mp_1',
      profileId: DEVICE_LEAD_PROFILE_PIN.profileId,
    })
    expect(options[1]!.detail).toContain('Low')
    expect(selectedAgentProfileOption(options, undefined, 'mp_1')).toBe(options[1]!)
    expect(selectedAgentProfileOption(options, undefined, 'mp_gone')).toBe(options[0]!)
  })

  test("a turn asks for the Agent's profile model unless the person chose one", async () => {
    const client = { listAgentModelProfiles: async () => [fast] }
    expect(await withAgentModelProfile(client, 'ws_1', { modelProfileId: 'mp_1' }, {})).toEqual({
      lead: { connectionRef: 'conn_1', providerModel: 'deepseek-v4.1-flash', thinkingLevel: 'low' },
    })
    const chosen = { lead: { connectionRef: 'c', providerModel: 'm' } }
    expect(await withAgentModelProfile(client, 'ws_1', { modelProfileId: 'mp_1' }, chosen)).toBe(
      chosen
    )
    expect(await withAgentModelProfile(client, 'ws_1', { modelProfileId: 'mp_gone' }, {})).toEqual(
      {}
    )
    expect(await withAgentModelProfile(client, 'ws_1', {}, {})).toEqual({})
  })
})
