import { describe, expect, test } from 'bun:test'
import {
  EXTERNAL_AGENT_CLAIM,
  EXTERNAL_AGENT_EVENT_NAME,
  isWebhookSigningSecret,
  mcpEventHeaders,
  openExternalAgentSubscription,
  sealExternalAgentSubscription,
  standardWebhookSignature,
  EXTERNAL_AGENT_TOKEN,
  externalAgentConversationRef,
  newExternalAgentClaim,
  newExternalAgentRecipientKeyPair,
  newExternalAgentToken,
  formatExternalAgentReplyBody,
  openExternalAgentReply,
  parseExternalAgentAttachments,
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

describe('MCP Events signing and subscription seals (OpenAI dots)', () => {
  test('signs like Standard Webhooks (the published test vector)', async () => {
    expect(
      await standardWebhookSignature({
        secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
        id: 'msg_p5jXN8AQM9LWM0D4loKWxJek',
        timestamp: 1614265330,
        body: '{"test": 2432232314}',
      })
    ).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=')
  })

  test('accepts only whsec_ secrets of 24 to 64 bytes', () => {
    expect(isWebhookSigningSecret('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw')).toBe(true)
    expect(isWebhookSigningSecret(`whsec_${btoa('x'.repeat(23))}`)).toBe(false)
    expect(isWebhookSigningSecret(`whsec_${btoa('x'.repeat(65))}`)).toBe(false)
    expect(isWebhookSigningSecret('MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw')).toBe(false)
    expect(isWebhookSigningSecret('whsec_not base64!')).toBe(false)
  })

  test('headers carry the id, timestamp, signature and subscription', async () => {
    const headers = await mcpEventHeaders({
      secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
      id: 'msg_p5jXN8AQM9LWM0D4loKWxJek',
      subscriptionId: 'sub_1',
      body: '{"test": 2432232314}',
      now: new Date(1614265330_000),
    })
    expect(headers).toEqual({
      'content-type': 'application/json',
      'webhook-id': 'msg_p5jXN8AQM9LWM0D4loKWxJek',
      'webhook-timestamp': '1614265330',
      'webhook-signature': 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
      'x-mcp-subscription-id': 'sub_1',
    })
  })

  test('a subscription seal opens only for its link and subscription', async () => {
    const keys = await newExternalAgentRecipientKeyPair()
    const subscription = {
      schemaVersion: 'external-agent-subscription/v1',
      subscriptionId: `sub_${'a'.repeat(40)}`,
      eventName: EXTERNAL_AGENT_EVENT_NAME,
      url: 'https://chatgpt.com/mcp-events/callback_1',
      secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
    } as const
    const sealed = await sealExternalAgentSubscription({
      recipientKey: keys.publicKey,
      connectionId: 'conn-1',
      subscription,
    })
    expect(JSON.stringify(sealed)).not.toContain('chatgpt.com')
    expect(
      await openExternalAgentSubscription({
        privateKey: keys.privateKey,
        connectionId: 'conn-1',
        subscription: { id: subscription.subscriptionId, sealed },
      })
    ).toEqual(subscription)
    await expect(
      openExternalAgentSubscription({
        privateKey: keys.privateKey,
        connectionId: 'conn-2',
        subscription: { id: subscription.subscriptionId, sealed },
      })
    ).rejects.toThrow()
    await expect(
      openExternalAgentSubscription({
        privateKey: keys.privateKey,
        connectionId: 'conn-1',
        subscription: { id: `sub_${'b'.repeat(40)}`, sealed },
      })
    ).rejects.toThrow()
  })
})

test('parseExternalAgentAttachments accepts https links, rejects non-https, and formats Markdown safely', () => {
  const valid = parseExternalAgentAttachments([
    { url: 'https://example.com/chart.png', name: 'Chart', mimeType: 'image/png' },
    { url: 'https://example.com/report.pdf', name: 'Report' },
  ])
  expect(valid.ok).toBe(true)
  if (valid.ok) {
    expect(formatExternalAgentReplyBody('Here are the files:', valid.attachments)).toBe(
      'Here are the files:\n\n![Chart](https://example.com/chart.png)\n[Report](https://example.com/report.pdf)'
    )
    expect(
      formatExternalAgentReplyBody('See https://example.com/report.pdf', [valid.attachments![1]!])
    ).toBe('See https://example.com/report.pdf')
  }
  expect(parseExternalAgentAttachments([{ url: 'javascript:alert(1)' }]).ok).toBe(false)
  expect(parseExternalAgentAttachments([{ url: 'http://insecure.test/a.png' }]).ok).toBe(false)
})
