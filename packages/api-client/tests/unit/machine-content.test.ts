import { expect, test } from 'bun:test'
import { AgentHqApiClient } from '../../src/index'

const sealed = (messageId: string, text: string, field: 'body' | 'prompt' = 'prompt') => ({
  workspaceId: 'wsp',
  messageId,
  field,
  ckv: 1,
  nonce: 'n'.repeat(16),
  ciphertext: Buffer.from(text).toString('base64url'),
})

const content = {
  seal: async (messageId: string, field: 'body' | 'prompt', text: string) =>
    sealed(messageId, text, field),
  open: async (body: { ciphertext: string }) =>
    Buffer.from(body.ciphertext, 'base64url').toString(),
} as unknown as Parameters<AgentHqApiClient['useMachineContent']>[1]

test('every body is sealed here for the message id it names, and sealed messages open here', async () => {
  const sent: Record<string, unknown>[] = []
  const client = new AgentHqApiClient({
    baseUrl: 'https://adea.test/api',
    fetchImpl: async (_input, init) => {
      if (init?.method === 'POST' || init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body))
        sent.push(body)
        return Response.json({
          message: { id: body.messageId ?? 'm1', bodySealed: body.bodySealed },
        })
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
  // An ordinary message is sealed as a body, and so is an edit, for the message it changes.
  await client.createMessage('one', 'channel', { idempotencyKey: 'k2', bodyText: 'hello' })
  expect(sent[1]).not.toHaveProperty('bodyText')
  expect(sent[1]!.bodySealed).toEqual(sealed(sent[1]!.messageId as string, 'hello', 'body'))
  const edited = await client.editMessage('one', 'm1', { bodyText: 'hello again' }, 1)
  expect(sent[2]).toEqual({ bodySealed: sealed('m1', 'hello again', 'body') })
  expect(edited.message.bodyText).toBe('hello again')
  // A workspace this session holds no content key for sends what it has.
  await client.createMessage('two', 'channel', {
    idempotencyKey: 'k3',
    leadTurn: true,
    bodyText: 'hi',
  })
  expect(sent[3]!.bodyText).toBe('hi')
})

const childStatus = (state: string) => ({ kind: 'lead_child', role: 'researcher', state })

test("a child's recorded status reads as words, with or without a content key", async () => {
  const client = new AgentHqApiClient({
    baseUrl: 'https://adea.test/api',
    fetchImpl: async () =>
      Response.json({
        messages: [
          { id: 'm1', bodyStatus: childStatus('completed') },
          { id: 'm2', bodyStatus: childStatus('failed') },
          { id: 'm3', bodyStatus: childStatus('cancelled') },
        ],
      }),
  })
  const expected = [
    'Child researcher completed.',
    'Child researcher failed.',
    'Child researcher was cancelled.',
  ]
  for (const workspaceId of ['one', 'two']) {
    if (workspaceId === 'one') client.useMachineContent('one', content)
    const page = await client.listMessages(workspaceId, 'channel')
    expect(page.messages.map((message) => message.bodyText)).toEqual(expected)
  }
})
