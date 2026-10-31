import { expect, test } from 'bun:test'
import { AgentHqApiClient } from '../../src/index'

const sealed = (messageId: string, text: string) => ({
  workspaceId: 'wsp',
  messageId,
  field: 'prompt' as const,
  ckv: 1,
  nonce: 'n'.repeat(16),
  ciphertext: Buffer.from(text).toString('base64url'),
})

const content = {
  sealPrompt: async (messageId: string, text: string) => sealed(messageId, text),
  open: async (body: { ciphertext: string }) =>
    Buffer.from(body.ciphertext, 'base64url').toString(),
} as unknown as Parameters<AgentHqApiClient['useMachineContent']>[1]

test('an Octy prompt is sealed here for the message id it names, and sealed messages open here', async () => {
  const sent: Record<string, unknown>[] = []
  const client = new AgentHqApiClient({
    baseUrl: 'https://adea.test/api',
    fetchImpl: async (_input, init) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body))
        sent.push(body)
        return Response.json({ message: { id: body.messageId, bodySealed: body.bodySealed } })
      }
      return Response.json({
        messages: [
          { id: 'm1', bodySealed: sealed('m1', 'canary answer') },
          { id: 'm2', bodyText: 'plain' },
        ],
      })
    },
  })
  client.useMachineContent('one', content)
  const posted = await client.createMessage('one', 'channel', {
    idempotencyKey: 'k',
    leadTurn: true,
    bodyText: 'canary prompt',
  })
  expect(sent[0]).not.toHaveProperty('bodyText')
  expect(JSON.stringify(sent[0])).not.toContain('canary prompt')
  expect(sent[0]!.bodySealed).toEqual(sealed(sent[0]!.messageId as string, 'canary prompt'))
  expect(posted.message.bodyText).toBe('canary prompt')
  const page = await client.listMessages('one', 'channel')
  expect(page.messages.map((message) => message.bodyText)).toEqual(['canary answer', 'plain'])
  // An ordinary message, and any message in a workspace this session does not reach, stay as sent.
  await client.createMessage('one', 'channel', { idempotencyKey: 'k2', bodyText: 'hello' })
  await client.createMessage('two', 'channel', {
    idempotencyKey: 'k3',
    leadTurn: true,
    bodyText: 'hi',
  })
  expect(sent.slice(1).map((body) => body.bodyText)).toEqual(['hello', 'hi'])
})
