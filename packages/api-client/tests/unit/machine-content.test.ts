import { expect, test } from 'bun:test'
import { AgentHqApiClient, MachineNotConnectedError } from '../../src/index'
import { machineContent as content, sealed } from '../fixtures/machine-content'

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
  // Text a server sends alongside is never shown: only what this device opened is a body.
  expect(page.messages.map((message) => message.bodyText)).toEqual(['canary answer', undefined])
  // An ordinary message is sealed as a body, and so is an edit, for the message it changes.
  await client.createMessage('one', 'channel', { idempotencyKey: 'k2', bodyText: 'hello' })
  expect(sent[1]).not.toHaveProperty('bodyText')
  expect(sent[1]!.bodySealed).toEqual(sealed(sent[1]!.messageId as string, 'hello', 'body'))
  const edited = await client.editMessage('one', 'm1', { bodyText: 'hello again' }, 1)
  expect(sent[2]).toEqual({ bodySealed: sealed('m1', 'hello again', 'body') })
  expect(edited.message.bodyText).toBe('hello again')
  // A workspace this session holds no content key for sends nothing: Adea takes no plain text.
  await expect(
    client.createMessage('two', 'channel', { idempotencyKey: 'k3', leadTurn: true, bodyText: 'hi' })
  ).rejects.toBeInstanceOf(MachineNotConnectedError)
  await expect(client.editMessage('two', 'm1', { bodyText: 'hi' }, 1)).rejects.toBeInstanceOf(
    MachineNotConnectedError
  )
  expect(sent).toHaveLength(3)
})

test('a retried send after a lost ack carries the first seal, and an acknowledged key seals afresh', async () => {
  const sent: Record<string, unknown>[] = []
  let dropAck = true
  const client = new AgentHqApiClient({
    baseUrl: 'https://adea.test/api',
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body))
      sent.push(body)
      if (dropAck) {
        dropAck = false
        throw new TypeError('network connection lost')
      }
      return Response.json({ message: { id: body.messageId, bodySealed: body.bodySealed } })
    },
  })
  client.useMachineContent('one', content)
  const send = () => client.createMessage('one', 'channel', { idempotencyKey: 'k', bodyText: 'hi' })
  await expect(send()).rejects.toThrow()
  await send()
  expect(sent[1]).toEqual(sent[0])
  // Changed text under the same key is a new seal, and so is any send after the ack.
  await client.createMessage('one', 'channel', { idempotencyKey: 'k', bodyText: 'hi there' })
  await send()
  expect(sent[2]!.messageId).not.toBe(sent[0]!.messageId)
  expect(sent[3]!.messageId).not.toBe(sent[0]!.messageId)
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
