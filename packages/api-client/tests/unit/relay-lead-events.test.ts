import { expect, test } from 'bun:test'
import {
  generateContentKey,
  importContentKey,
  sealContent,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import type { RelayDeviceAnswer } from '../../src/relay-device-fetch'
import { createRelayContent } from '../../src/relay-content'
import {
  approvalClient,
  HOST_DISPATCH,
  HOST_MESSAGE,
  hostApprovalEvents,
} from '../support/pi-host-approval'
import { createRelayLeadClient, LeadTurnEventsError, RelayLeadError } from '../../src/relay-lead'

const workspaceId = `wsp_${'0'.repeat(26)}`
const dispatchId = 'dsp_1'
const messageId = 'message-1'

function event(seq: number, kind: string, payload: unknown, over: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    eventId: `evt-${seq}`,
    runtimeSessionId: `pi-lead:${dispatchId}`,
    harnessRunId: dispatchId,
    generation: 1,
    seq: String(seq),
    occurredAt: '2026-10-31T10:00:00.000Z',
    receivedAt: '2026-10-31T10:00:00.000Z',
    source: 'native',
    sourceEventId: `pi-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_private',
    kind,
    payload,
    ...over,
  }
}

const turn = [
  event(1, 'turn.assistant_delta', { messageId: 'm1', deltaIndex: 0, text: 'Looking' }),
  event(2, 'tool.started', {
    schemaVersion: 1,
    callId: 'toolu_1',
    phase: 'started',
    permissionEligibility: 'unknown',
    name: 'read',
  }),
  event(3, 'usage.observed', {
    schemaVersion: 1,
    model: { providerId: 'anthropic', modelId: 'claude' },
    generation: 1,
    context: { used: null, total: null },
    breakdown: { output: 12 },
    cost: { amount: '0.0012', currency: 'USD' },
  }),
  event(4, 'turn.result', { messageId: 'm1' }),
]

const badEvent = (index: number, over: Record<string, unknown>) =>
  turn.map((item, at) => (at === index ? { ...item, ...over } : item))

async function setup() {
  const raw = await generateContentKey(3)
  const key = await importContentKey(raw.ckv, raw.raw)
  const content = createRelayContent({ session: { contentKeys: async () => [key] }, workspaceId })
  const seal = (afterSeq: number, events: unknown, binding: Record<string, string> = {}) =>
    sealContent(
      key,
      { workspaceId, messageId, field: `events:${afterSeq + 1}`, ...binding },
      JSON.stringify(events)
    )
  /** A machine that answers the events read with whatever page the test hands it. */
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
  return { seal, machine }
}

test('a sealed events page opens here and decodes into runtime events, in seq order', async () => {
  const { seal, machine } = await setup()
  const sealed = await seal(0, turn)
  const { seen, lead } = machine(() => ({
    contractVersion: 1,
    dispatchId,
    events: sealed,
    nextSeq: 4,
    complete: true,
  }))
  const page = await lead.leadTurnEvents({ dispatchId, messageId, afterSeq: 0, waitMs: 7000 })
  expect(page).toEqual({ contractVersion: 1, dispatchId, events: turn, nextSeq: 4, complete: true })
  expect(page.events.map((item) => item.kind)).toEqual([
    'turn.assistant_delta',
    'tool.started',
    'usage.observed',
    'turn.result',
  ])
  // A read straight to the machine, as a Control Plane envelope; no lead-turn route.
  expect(seen[0]!.path).toBe('/v3/pi-durable/lead-dispatches/events')
  expect(seen[0]!.body).toMatchObject({
    operation: 'pi-durable.lead.events',
    parameters: { dispatchId, messageId, afterSeq: 0, waitMs: 7000 },
    workspaceId,
  })

  // A later page covers the seqs after the cursor, and an empty one leaves the cursor where it was.
  const later = await seal(2, turn.slice(2))
  const empty = await seal(4, [])
  const pages = [
    { contractVersion: 1, dispatchId, events: later, nextSeq: 4, complete: false },
    { contractVersion: 1, dispatchId, events: empty, nextSeq: 4, complete: true },
  ]
  const next = machine(() => pages.shift())
  expect(
    (await next.lead.leadTurnEvents({ dispatchId, messageId, afterSeq: 2, waitMs: 0, limit: 2 }))
      .events
  ).toEqual(turn.slice(2))
  expect(await next.lead.leadTurnEvents({ dispatchId, messageId, afterSeq: 4, waitMs: 0 })).toEqual(
    { contractVersion: 1, dispatchId, events: [], nextSeq: 4, complete: true }
  )
  expect(next.seen[0]!.body.parameters).toEqual({
    dispatchId,
    messageId,
    afterSeq: 2,
    waitMs: 0,
    limit: 2,
  })
})

test('a wrong contract version is refused', async () => {
  const { seal, machine } = await setup()
  const sealed = await seal(0, turn)
  for (const contractVersion of [2, 0, '1', undefined]) {
    const { lead } = machine(() => ({
      contractVersion,
      dispatchId,
      events: sealed,
      nextSeq: 4,
      complete: true,
    }))
    const error = await lead
      .leadTurnEvents({ dispatchId, messageId, afterSeq: 0, waitMs: 0 })
      .catch((value: unknown) => value)
    expect(error).toBeInstanceOf(LeadTurnEventsError)
    expect(error).toBeInstanceOf(RelayLeadError)
    expect(error).toMatchObject({ code: 'LEAD_TURN_EVENTS_INVALID' })
  }
})

test('a malformed page is refused whole, never kept in part', async () => {
  const { seal, machine } = await setup()
  const good = { contractVersion: 1, dispatchId, nextSeq: 4, complete: true }
  const cases: [string, () => Promise<unknown>][] = [
    ['a page with no events', async () => ({ ...good })],
    ['an extra key', async () => ({ ...good, events: await seal(0, turn), extra: 1 })],
    ['plaintext events', async () => ({ ...good, events: turn })],
    [
      'another dispatch',
      async () => ({ ...good, dispatchId: 'dsp_2', events: await seal(0, turn) }),
    ],
    [
      'a non-boolean complete',
      async () => ({ ...good, complete: 'yes', events: await seal(0, turn) }),
    ],
    ['a wrong nextSeq', async () => ({ ...good, nextSeq: 5, events: await seal(0, turn) })],
    // Sealed for another seq, so it cannot be replayed as this page.
    ['a seal for another page', async () => ({ ...good, events: await seal(1, turn) })],
    [
      'a seal for another message',
      async () => ({ ...good, events: await seal(0, turn, { messageId: 'message-2' }) }),
    ],
    ['a tampered seal', async () => ({ ...good, events: { ...(await seal(0, turn)), ckv: 9 } })],
    ['events that are not a list', async () => ({ ...good, events: await seal(0, { turn }) })],
    ['a gap in seq', async () => ({ ...good, events: await seal(0, badEvent(1, { seq: '3' })) })],
    [
      'another runtime session',
      async () => ({ ...good, events: await seal(0, badEvent(0, { runtimeSessionId: 'other' })) }),
    ],
    [
      'another generation',
      async () => ({ ...good, events: await seal(0, badEvent(0, { generation: 2 })) }),
    ],
    [
      'an unknown kind',
      async () => ({ ...good, events: await seal(0, badEvent(3, { kind: 'turn.made_up' })) }),
    ],
    [
      'a usage figure reported as zero-or-garbage',
      async () => ({
        ...good,
        events: await seal(
          0,
          badEvent(2, {
            payload: { ...turn[2]!.payload, cost: { amount: '1e-7', currency: 'USD' } },
          })
        ),
      }),
    ],
    [
      'a call payload with an unknown field',
      async () => ({
        ...good,
        events: await seal(0, badEvent(1, { payload: { ...turn[1]!.payload, truncated: true } })),
      }),
    ],
  ]
  for (const [name, page] of cases) {
    const data = await page()
    const { lead } = machine(() => data)
    const error = await lead
      .leadTurnEvents({ dispatchId, messageId, afterSeq: 0, waitMs: 0 })
      .then(() => undefined)
      .catch((value: unknown) => value)
    expect({ name, error: error instanceof LeadTurnEventsError }).toEqual({ name, error: true })
  }
  // More events than asked for is refused too.
  const { lead } = machine(async () => ({ ...good, events: await seal(0, turn) }))
  await expect(
    lead.leadTurnEvents({ dispatchId, messageId, afterSeq: 0, waitMs: 0, limit: 3 })
  ).rejects.toBeInstanceOf(LeadTurnEventsError)
})

test('a request outside the contract never leaves the session, nor does one without a key', async () => {
  const { machine } = await setup()
  const { seen, lead } = machine(() => ({}))
  for (const request of [
    { dispatchId, messageId, afterSeq: -1, waitMs: 0 },
    { dispatchId, messageId, afterSeq: 0, waitMs: 8001 },
    { dispatchId, messageId, afterSeq: 0, waitMs: 0, limit: 257 },
    { dispatchId, messageId: '', afterSeq: 0, waitMs: 0 },
  ])
    await expect(lead.leadTurnEvents(request)).rejects.toMatchObject({
      code: 'LEAD_TURN_EVENTS_REQUEST_INVALID',
    })
  expect(seen).toEqual([])
  const keyless = createRelayLeadClient({ call: async () => ({}) as never, workspaceId })
  await expect(
    keyless.leadTurnEvents({ dispatchId, messageId, afterSeq: 0, waitMs: 0 })
  ).rejects.toMatchObject({ code: 'RELAY_CONTENT_KEY_UNAVAILABLE' })
})

test.each(['signed-in', 'local'] as const)(
  'an approval the pinned Pi host sends opens in a %s workspace',
  async (mode) => {
    const { client } = await approvalClient({
      workspaceId: 'w',
      mode,
      events: () => hostApprovalEvents,
    })
    const source = client.leadTurnEvents('w', {
      dispatchId: HOST_DISPATCH,
      messageId: HOST_MESSAGE,
    })
    const page = await source!.events(0, 0)
    expect(page.events).toEqual(hostApprovalEvents as never)
  }
)

test('an unreadable event is named by its kind and part, never its content', async () => {
  const [asked] = hostApprovalEvents
  const { client } = await approvalClient({
    workspaceId: 'w',
    mode: 'signed-in',
    events: () => [{ ...asked, payload: { ...asked!.payload, newField: 'private text' } }],
  })
  const error = await client
    .leadTurnEvents('w', { dispatchId: HOST_DISPATCH, messageId: HOST_MESSAGE })!
    .events(0, 0)
    .catch((value: unknown) => value)
  expect(error).toBeInstanceOf(LeadTurnEventsError)
  expect((error as LeadTurnEventsError).reason).toBe(
    'event 0 (approval.requested): interaction.newField: unknown key'
  )
})
