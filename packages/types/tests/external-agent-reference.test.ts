import { expect, test } from 'bun:test'

import {
  externalAgentConversationRef,
  externalAgentGroupConversationRef,
  externalAgentGroupDeliveryKey,
  sha256Hex,
} from '../src/external-agent-reference'

test('uses the canonical SHA-256 hex representation', async () => {
  expect(await sha256Hex('abc')).toBe(
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  )
})

test('conversation references are stable and scoped to both workspace and channel', async () => {
  const reference = await externalAgentConversationRef('workspace-a', 'channel-b')
  expect(reference).toBe('conv_d42ee3edab83a082088d213821585eadabfe820862a0b9b71fc11e1b60b46d16')
  expect(await externalAgentConversationRef('workspace-a', 'channel-b')).toBe(reference)
  expect(await externalAgentConversationRef('workspace-c', 'channel-b')).not.toBe(reference)
  expect(await externalAgentConversationRef('workspace-a', 'channel-c')).not.toBe(reference)
})

test("a group is a conversation of its own for each agent, apart from the agent's direct chats", async () => {
  const first = await externalAgentGroupConversationRef('workspace-a', 'group-b', 'agent-c')
  expect(first).toMatch(/^conv_[0-9a-f]{64}$/)
  expect(await externalAgentGroupConversationRef('workspace-a', 'group-b', 'agent-d')).not.toBe(
    first
  )
  expect(await externalAgentConversationRef('workspace-a', 'group-b')).not.toBe(first)
  expect(externalAgentGroupDeliveryKey('message-e', 'agent-c')).toBe('group:message-e:agent-c')
})
