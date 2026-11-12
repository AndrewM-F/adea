import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import type { RelayDeviceAnswer } from '../../src/relay-device-fetch'
import {
  canonicalJson,
  createRelayLeadClient,
  RelayLeadError,
  relayRequestedTarget,
} from '../../src/relay-lead'

const workspaceId = `wsp_${'0'.repeat(26)}`
const intentId = '0f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f'

/** A machine that answers each Control Plane envelope the way the control API does. */
function machine(refuse?: { status: number; body: unknown }) {
  const seen: { path: string; body: Record<string, unknown> }[] = []
  const call = async (request: {
    method: string
    path: string
    body?: unknown
  }): Promise<RelayDeviceAnswer> => {
    const body = request.body as Record<string, unknown>
    seen.push({ path: request.path, body })
    const attestation = { result: { signed: seen.length }, plaintext: `p${seen.length}` }
    if (refuse) return { ...refuse, attestation }
    if (request.path === '/v1/relay/lead-intents')
      return {
        status: 201,
        body: { intentId: (body.intent as { intentId: string }).intentId },
        attestation,
      }
    return {
      status: 200,
      body: {
        requestId: body.requestId,
        correlation: body.correlation,
        data: { schemaVersion: 'pi-lead-dispatch/v1', path: request.path },
      },
      attestation,
    }
  }
  return { seen, call }
}

test('a session hands over the intent, then drives the turn with Control Plane envelopes', async () => {
  const device = machine()
  const lead = createRelayLeadClient({
    call: device.call,
    workspaceId,
    now: () => 1_800_000_000_000,
  })
  await lead.deliverIntent({
    schemaVersion: 'pi-lead-intent/v1',
    intentId,
    workspaceId,
    projectId: null,
    messageRef: 'message:m1',
    authorityRevision: 1,
    principalRef: 'user:0f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e60',
    canonicalActorPrincipalId: 'user:0f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e60',
    scopeRef: `adea-product:sha256:${'a'.repeat(64)}`,
    expiresAt: '2027-01-15T08:05:00.000Z',
    sealedPrompt: { ckv: 1, nonce: 'n'.repeat(16), ciphertext: 'c' },
    profileId: 'profile',
    profileVersion: '1',
    profileRevision: 1,
  })
  const issuedAt = '2027-01-15T08:00:00.000Z'
  // Each answer comes back with what Adea needs to attest it.
  expect(await lead.dispatch(intentId, `prep_${'b'.repeat(32)}`, issuedAt)).toEqual({
    data: { schemaVersion: 'pi-lead-dispatch/v1', path: '/v3/pi-durable/lead-dispatches/dispatch' },
    answer: { operation: 'pi-durable.lead.dispatch', result: { signed: 2 }, plaintext: 'p2' },
  })
  await lead.status('dsp_1')
  await lead.leadPublication('dsp_1', `prep_${'b'.repeat(32)}`)
  const [intent, dispatch, status, publication] = device.seen
  expect(intent!.path).toBe('/v1/relay/lead-intents')
  expect(dispatch!.body).toMatchObject({
    caller: { servicePrincipalId: 'svc_pi-relay' },
    idempotencyKey: `lead-turn:${intentId}`,
    issuedAt,
    operation: 'pi-durable.lead.dispatch',
    workspaceId,
  })
  // The payload hash is the one the Control Plane recomputes.
  expect(dispatch!.body.payloadHash).toBe(
    createHash('sha256').update(canonicalJson(dispatch!.body.payload)).digest('hex')
  )
  expect(status!.body).toMatchObject({
    operation: 'pi-durable.lead.status',
    parameters: { dispatchId: 'dsp_1' },
  })
  expect(publication!.path).toBe('/v1/pi-durable/lead-publication/current')
  // One trace for the whole turn.
  expect((status!.body.correlation as { traceId: string }).traceId).toBe(
    (dispatch!.body.correlation as { traceId: string }).traceId
  )
  // An intent for another workspace never leaves the session.
  await expect(
    lead.deliverIntent({ workspaceId: `wsp_${'1'.repeat(26)}` } as never)
  ).rejects.toThrow('RELAY_INTENT_INVALID')
})

test('a refusal carries its code and the signed answer, and an answer for another request is refused', async () => {
  const refused = createRelayLeadClient({
    call: machine({
      status: 409,
      body: { error: { code: 'MODEL_BUDGET_EXHAUSTED', message: 'x' } },
    }).call,
    workspaceId,
  })
  const error = await refused.cancel('dsp_1').catch((value) => value)
  expect(error).toBeInstanceOf(RelayLeadError)
  expect(error).toMatchObject({
    code: 'MODEL_BUDGET_EXHAUSTED',
    status: 409,
    answer: { operation: 'pi-durable.lead.cancel', plaintext: 'p1' },
  })
  const odd = createRelayLeadClient({
    call: machine({ status: 200, body: { requestId: 'req_other', data: {} } }).call,
    workspaceId,
  })
  await expect(odd.status('dsp_1')).rejects.toThrow('RELAY_LEAD_RESPONSE_INVALID')
})

test('a dispatch sends the hand-off target as requestedTarget when the turn has one, and none otherwise', async () => {
  const device = machine()
  const lead = createRelayLeadClient({ call: device.call, workspaceId })
  const preparationRef = `prep_${'b'.repeat(32)}`
  const issuedAt = '2027-01-15T08:00:00.000Z'
  const target = relayRequestedTarget({
    runtimeSessionId: 'ses_01JABCDEF0123456789ABCDEFG',
    taskId: '00000000-0000-4000-8000-0000000000f1',
    observedGeneration: 3,
  })
  await lead.dispatch(intentId, preparationRef, issuedAt, target)
  await lead.dispatch(intentId, preparationRef, issuedAt)
  const [targeted, plain] = device.seen
  // Exactly the Control Plane's `requestedTarget`: session, task and generation, nothing else.
  expect(targeted!.body.payload).toEqual({
    intentId,
    preparationRef,
    requestedTarget: {
      sessionId: 'ses_01JABCDEF0123456789ABCDEFG',
      taskId: '00000000-0000-4000-8000-0000000000f1',
      generation: 3,
    },
  })
  expect(targeted!.body.payloadHash).toBe(
    createHash('sha256').update(canonicalJson(targeted!.body.payload)).digest('hex')
  )
  expect(plain!.body.payload).toEqual({ intentId, preparationRef })
  // No hand-off target, or one admitted without a task, sends none.
  expect(relayRequestedTarget(undefined)).toBeUndefined()
  expect(
    relayRequestedTarget({
      runtimeSessionId: 'ses_01JABCDEF0123456789ABCDEFG',
      observedGeneration: 3,
    })
  ).toBeUndefined()
})
