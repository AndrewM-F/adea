import { expect, test } from 'bun:test'
import {
  EXTERNAL_AGENT_CLAIM,
  EXTERNAL_AGENT_TOKEN,
  externalAgentConversationRef,
  newExternalAgentClaim,
  newExternalAgentRecipientKeyPair,
  newExternalAgentToken,
  openExternalAgentReply,
  sealExternalAgentReply,
  sha256Hex,
} from '../../src/external-agents'

const reply = {
  schemaVersion: 'external-agent-reply/v1' as const,
  text: 'Here is the plan.',
  replyId: 'r-1',
  receivedAt: '2026-12-14T07:00:00.000Z',
}

test('tokens and claims are random, and only their hashes are kept', async () => {
  const token = newExternalAgentToken()
  const claim = newExternalAgentClaim()
  expect(token).toMatch(EXTERNAL_AGENT_TOKEN)
  expect(claim).toMatch(EXTERNAL_AGENT_CLAIM)
  expect(newExternalAgentClaim()).not.toBe(claim)
  expect(await sha256Hex(claim)).toMatch(/^[0-9a-f]{64}$/)
})

test('a chat reference is the one the Pi host keys its session on', async () => {
  expect(await externalAgentConversationRef('w', 'c')).toBe(
    `conv_${await sha256Hex('adea-conversation:w:c')}`
  )
})

test('a reply sealed to the device opens only there, for that link, delivery and reply', async () => {
  const device = await newExternalAgentRecipientKeyPair()
  expect(device.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/)
  const sealed = await sealExternalAgentReply({
    recipientKey: device.publicKey,
    connectionId: 'link-1',
    deliveryKey: 'm-1',
    reply,
  })
  expect(JSON.stringify(sealed)).not.toContain('Here is the plan')
  const opened = await openExternalAgentReply({
    privateKey: device.privateKey,
    connectionId: 'link-1',
    reply: { deliveryKey: 'm-1', replyId: 'r-1', sealed },
  })
  expect(opened).toEqual(reply)

  // Moved to another link, delivery or reply id, or opened by another device: refused.
  const other = await newExternalAgentRecipientKeyPair()
  for (const attempt of [
    {
      privateKey: device.privateKey,
      connectionId: 'link-2',
      reply: { deliveryKey: 'm-1', replyId: 'r-1', sealed },
    },
    {
      privateKey: device.privateKey,
      connectionId: 'link-1',
      reply: { deliveryKey: 'm-2', replyId: 'r-1', sealed },
    },
    {
      privateKey: device.privateKey,
      connectionId: 'link-1',
      reply: { deliveryKey: 'm-1', replyId: 'r-2', sealed },
    },
    {
      privateKey: other.privateKey,
      connectionId: 'link-1',
      reply: { deliveryKey: 'm-1', replyId: 'r-1', sealed },
    },
  ])
    await expect(openExternalAgentReply(attempt)).rejects.toThrow()
})
