import { expect, test } from 'bun:test'
import {
  generateContentKey,
  importContentKey,
  openContent,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import type { RelayDeviceAnswer } from '../../src/relay-device-fetch'
import { createRelayContent } from '../../src/relay-content'
import { createRelayLeadClient, leadMessageRequestIdFor } from '../../src/relay-lead'

const workspaceId = `wsp_${'0'.repeat(26)}`
const dispatchId = `dispatch_${'a'.repeat(32)}`
const messageId = 'message-1'

async function setup() {
  const raw = await generateContentKey(3)
  const key = await importContentKey(raw.ckv, raw.raw)
  const content = createRelayContent({ session: { contentKeys: async () => [key] }, workspaceId })
  const machine = (page: (body: Record<string, unknown>) => unknown) => {
    const seen: { path: string; body: Record<string, unknown> }[] = []
    const call = async (request: { path: string; body?: unknown }): Promise<RelayDeviceAnswer> => {
      const body = request.body as Record<string, unknown>
      seen.push({ path: request.path, body })
      return {
        status: 200,
        body: { requestId: body.requestId, correlation: body.correlation, data: page(body) },
        attestation: { result: {}, plaintext: 'p' },
      }
    }
    return { seen, lead: createRelayLeadClient({ call, workspaceId, content }) }
  }
  return { key, machine }
}

test('a follow-up id is stable per sent message and distinct between messages', async () => {
  const first = await leadMessageRequestIdFor('send-1')
  expect(first).toMatch(/^pi-lead-message:[0-9a-f]{32}$/)
  expect(await leadMessageRequestIdFor('send-1')).toBe(first)
  expect(await leadMessageRequestIdFor('send-2')).not.toBe(first)
})

test('a follow-up is sealed for the machine under the turn, and a retry repeats the same command', async () => {
  const { key, machine } = await setup()
  const requestId = await leadMessageRequestIdFor('send-1')
  const answers = [
    () => {
      throw Object.assign(new Error('offline'), { code: 'RELAY_UNAVAILABLE' })
    },
    (body: Record<string, unknown>) => ({
      schemaVersion: 'pi-lead-dispatch/v1',
      dispatchId,
      requestId: (body.payload as Record<string, unknown>).requestId,
      outcome: 'delivered',
    }),
  ]
  const { seen, lead } = machine((body) => answers.shift()!(body))
  const request = { dispatchId, messageId, requestId, text: '  Use the blue one. ' }
  await expect(lead.messageLead(request)).rejects.toThrow('offline')
  expect(await lead.messageLead(request)).toEqual({ outcome: 'delivered', requestId })
  expect(seen[0]!.path).toBe('/v3/pi-durable/lead-dispatches/message')
  const [first, second] = seen.map((entry) => entry.body)
  expect(first).toMatchObject({
    operation: 'pi-durable.lead.message',
    idempotencyKey: `lead-message:${dispatchId}:${requestId}`,
  })
  expect(second!.commandId).toBe(first!.commandId)
  expect(second!.payload).toEqual(first!.payload)
  const payload = first!.payload as Record<string, unknown>
  expect(Object.keys(payload).toSorted()).toEqual([
    'dispatchId',
    'messageId',
    'requestId',
    'sealedText',
  ])
  expect(
    await openContent(
      key,
      { workspaceId, messageId, field: `lead-message:${requestId}` },
      payload.sealedText
    )
  ).toBe('Use the blue one.')
})

test('a follow-up outside the contract is refused unsent, and a foreign answer is refused', async () => {
  const { machine } = await setup()
  const { seen, lead } = machine(() => ({}))
  const requestId = await leadMessageRequestIdFor('send-1')
  const valid = { dispatchId, messageId, requestId, text: 'hi' }
  for (const request of [
    { ...valid, text: '   ' },
    { ...valid, text: 'x'.repeat(8193) },
    { ...valid, requestId: 'pi-lead-message:nope' },
    { ...valid, dispatchId: 'dispatch_1' },
    { ...valid, messageId: '' },
  ])
    await expect(lead.messageLead(request)).rejects.toMatchObject({
      code: 'LEAD_MESSAGE_REQUEST_INVALID',
    })
  expect(seen).toEqual([])
  const wrong = machine(() => ({
    dispatchId: `dispatch_${'b'.repeat(32)}`,
    requestId,
    outcome: 'delivered',
  }))
  await expect(wrong.lead.messageLead(valid)).rejects.toMatchObject({
    code: 'RELAY_LEAD_RESPONSE_INVALID',
  })
})
