import { expect, test } from 'bun:test'

import { externalAgentConversationRef, sha256Hex } from '../src/external-agent-reference'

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
