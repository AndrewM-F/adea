import { expect, test } from 'bun:test'
import {
  generateContentKey,
  importContentKey,
  openContent,
  sealContent,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import type { RelayDeviceAnswer } from '../../src/relay-device-fetch'
import { createRelayContent } from '../../src/relay-content'
import {
  createRelayLeadClient,
  newLeadChildMessageRequestId,
  RelayLeadError,
} from '../../src/relay-lead'

const workspaceId = `wsp_${'0'.repeat(26)}`
const dispatchId = `dispatch_${'a'.repeat(32)}`
const delegationId = `dlg_${'1'.repeat(26)}`
const runtimeSessionId = `ses_${'2'.repeat(26)}`
const messageId = 'message-1'

function event(seq: number, kind: string, payload: unknown, over: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    eventId: `evt-${seq}`,
    runtimeSessionId,
    harnessRunId: 'run-1',
    generation: 1,
    seq: String(seq),
    occurredAt: '2026-11-11T10:00:00.000Z',
    receivedAt: '2026-11-11T10:00:00.000Z',
    source: 'native',
    sourceEventId: `pi-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_private',
    kind,
    payload,
    ...over,
  }
}

const childRun = [
  event(1, 'turn.assistant_delta', { messageId: 'm1', deltaIndex: 0, text: 'Reviewing' }),
  event(2, 'turn.user_input', {
    text: 'Also check the narrow layout.',
    requestId: `pi-child-message:${'c'.repeat(32)}`,
  }),
]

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

test("a child's own thread opens here, sealed to that child and the first seq", async () => {
  const { key, machine } = await setup()
  const sealed = await sealContent(
    key,
    { workspaceId, messageId, field: `session-events:${runtimeSessionId}:1` },
    JSON.stringify(childRun)
  )
  const page = { contractVersion: 1, runtimeSessionId, events: sealed, nextSeq: 2, complete: false }
  const { seen, lead } = machine(() => page)
  const opened = await lead.sessionEvents({
    runtimeSessionId,
    messageId,
    afterSeq: 0,
    waitMs: 7000,
  })
  expect(opened).toEqual({
    contractVersion: 1,
    runtimeSessionId,
    events: childRun,
    nextSeq: 2,
    complete: false,
  })
  expect(seen[0]!.path).toBe('/v3/pi-durable/lead-dispatches/session-events')
  expect(seen[0]!.body).toMatchObject({
    operation: 'pi-durable.lead.session-events',
    parameters: { runtimeSessionId, messageId, afterSeq: 0, waitMs: 7000 },
  })

  // A page sealed for another seq, or holding another session's events, is refused whole.
  const replayed = machine(() => page)
  await expect(
    replayed.lead.sessionEvents({ runtimeSessionId, messageId, afterSeq: 1, waitMs: 0 })
  ).rejects.toMatchObject({ code: 'LEAD_TURN_EVENTS_INVALID' })
  const other = `ses_${'3'.repeat(26)}`
  const foreign = await sealContent(
    key,
    { workspaceId, messageId, field: `session-events:${other}:1` },
    JSON.stringify(childRun)
  )
  const mixed = machine(() => ({ ...page, runtimeSessionId: other, events: foreign }))
  await expect(
    mixed.lead.sessionEvents({ runtimeSessionId: other, messageId, afterSeq: 0, waitMs: 0 })
  ).rejects.toMatchObject({ code: 'LEAD_TURN_EVENTS_INVALID' })
  // An unsealed page from an older machine is refused rather than shown.
  const plain = machine(() => ({ ...page, events: childRun }))
  await expect(
    plain.lead.sessionEvents({ runtimeSessionId, messageId, afterSeq: 0, waitMs: 0 })
  ).rejects.toMatchObject({ code: 'LEAD_TURN_EVENTS_INVALID' })
})

test('a reply to a child is sealed for the machine, and a retry repeats the same command', async () => {
  const { key, machine } = await setup()
  const requestId = newLeadChildMessageRequestId()
  expect(requestId).toMatch(/^pi-child-message:[0-9a-f]{32}$/)
  const answers = [
    () => {
      throw Object.assign(new Error('offline'), { code: 'RELAY_UNAVAILABLE' })
    },
    (body: Record<string, unknown>) => ({
      schemaVersion: 'pi-lead-dispatch/v1',
      dispatchId,
      requestId: (body.payload as Record<string, unknown>).requestId,
      outcome: 'delivered',
      child: { delegationId, state: 'running' },
    }),
  ]
  const { seen, lead } = machine((body) => answers.shift()!(body))
  const request = { dispatchId, delegationId, messageId, requestId, text: '  Check mobile too. ' }
  await expect(lead.messageChild(request)).rejects.toThrow('offline')
  const result = await lead.messageChild(request)
  expect(result).toEqual({
    outcome: 'delivered',
    requestId,
    child: { delegationId, state: 'running' },
  })
  expect(seen[0]!.path).toBe('/v3/pi-durable/lead-dispatches/child-message')
  const [first, second] = seen.map((entry) => entry.body)
  expect(first).toMatchObject({
    operation: 'pi-durable.lead.child-message',
    idempotencyKey: `lead-child-message:${dispatchId}:${requestId}`,
  })
  // The retry is the very same command: same instant, command id and sealed bytes.
  expect(second!.commandId).toBe(first!.commandId)
  expect(second!.issuedAt).toBe(first!.issuedAt)
  expect(second!.payload).toEqual(first!.payload)
  const payload = first!.payload as Record<string, unknown>
  expect(Object.keys(payload).toSorted()).toEqual([
    'delegationId',
    'dispatchId',
    'messageId',
    'requestId',
    'sealedText',
  ])
  // Only the machine opens the text, bound to the turn's message and this request.
  expect(
    await openContent(
      key,
      { workspaceId, messageId, field: `child-message:${requestId}` },
      payload.sealedText
    )
  ).toBe('Check mobile too.')
})

test('a reply outside the contract is refused unsent, and an answer for another child is refused', async () => {
  const { machine } = await setup()
  const { seen, lead } = machine(() => ({}))
  const requestId = newLeadChildMessageRequestId()
  const valid = { dispatchId, delegationId, messageId, requestId, text: 'hi' }
  for (const request of [
    { ...valid, text: '   ' },
    { ...valid, text: 'x'.repeat(8193) },
    { ...valid, requestId: 'pi-child-message:nope' },
    { ...valid, delegationId: 'dlg_1' },
    { ...valid, messageId: '' },
  ])
    await expect(lead.messageChild(request)).rejects.toMatchObject({
      code: 'LEAD_CHILD_MESSAGE_REQUEST_INVALID',
    })
  expect(seen).toEqual([])

  const wrong = machine(() => ({
    dispatchId,
    requestId,
    outcome: 'delivered',
    child: { delegationId: `dlg_${'9'.repeat(26)}`, state: 'running' },
  }))
  const refused = await wrong.lead.messageChild(valid).catch((error: unknown) => error)
  expect(refused).toBeInstanceOf(RelayLeadError)
  expect(refused).toMatchObject({ code: 'RELAY_LEAD_RESPONSE_INVALID' })
})
