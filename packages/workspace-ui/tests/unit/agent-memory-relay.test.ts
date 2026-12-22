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
  calls: unknown[][] = []
) {
  return {
    getMessage: async (_workspaceId: string, messageId: string) => ({
      message: { id: messageId, channelId: (channel as Channel).id, sender: { kind: 'user' } },
    }),
    getChannel: async () => ({ channel }),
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
    expect(calls).toEqual([['list', 'agt_1']])

    const groupCalls: unknown[][] = []
    const inGroup = withAgentMemoryContext({
      client: fakeClient(group, [{ text: 'Prefers tea' }], groupCalls),
      workspaceId: 'ws_1',
    })
    expect(await inGroup({ messageId: 'msg_2' } as never)).toBeUndefined()
    expect(groupCalls).toEqual([])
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
