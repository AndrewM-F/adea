import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import type { RelayDeviceAnswer } from '../../src/relay-device-fetch'
import {
  canonicalJson,
  createRelayLeadClient,
  LeadApprovalAnswerError,
  stableCommandId,
} from '../../src/relay-lead'

// An owner's approve or deny goes to the machine as a sealed relay command naming the approval and
// its effect; who decided is never in it, because the machine adds that from the verified sender.

const workspaceId = `wsp_${'0'.repeat(26)}`
const dispatchId = `dispatch_${'a'.repeat(32)}`
const approvalId = 'int_01JABCDEF0123456789ABCDEFG'
const effectDigest = `sha256:${'e'.repeat(64)}`
const request = { dispatchId, approvalId, effectDigest, decision: 'approve' } as const
const decided = (payload: Record<string, unknown>, overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 'pi-lead-dispatch/v1',
  dispatchId,
  intentId: 'intent-1',
  executionId: 'exe_1',
  attemptId: 'att_1',
  runtimeSessionId: `pi-lead:${dispatchId}`,
  approvalSchemaVersion: 'pi-lead-approval-answer/v1',
  approvalId,
  decisionId: payload.decisionId,
  requestEventId: 'evt-9',
  decision: payload.decision,
  outcome: 'decided',
  state: 'awaiting_input',
  status: { state: 'awaiting_input' },
  ...overrides,
})

/** A command without its per-request transport ids. */
const same = ({ requestId: _r, correlation: _c, ...rest }: Record<string, unknown>) => rest

type Reply =
  | { status: number; body?: unknown; data?: (payload: Record<string, unknown>) => unknown }
  | Error

function setup(replies: Reply[] = []) {
  const seen: { path: string; body: Record<string, unknown> }[] = []
  const call = async (sent: { path: string; body?: unknown }): Promise<RelayDeviceAnswer> => {
    const body = sent.body as Record<string, unknown>
    seen.push({ path: sent.path, body })
    const attestation = { result: {}, plaintext: `p${seen.length}` }
    const reply = replies.shift() ?? { status: 200 }
    if (reply instanceof Error) throw reply
    if (reply.status !== 200) return { status: reply.status, body: reply.body, attestation }
    const payload = body.payload as Record<string, unknown>
    return {
      status: 200,
      body: {
        requestId: body.requestId,
        correlation: body.correlation,
        data: reply.data ? reply.data(payload) : decided(payload),
      },
      attestation,
    }
  }
  let clock = 1_800_000_000_000
  return { seen, lead: createRelayLeadClient({ call, workspaceId, now: () => (clock += 1000) }) }
}

test('a decision names the approval and its effect, never who decided', async () => {
  const { seen, lead } = setup()
  const result = await lead.answerApproval(request)
  expect(result).toMatchObject({ approvalId, decision: 'approve', outcome: 'decided' })
  const body = seen[0]!.body
  expect(seen[0]!.path).toBe('/v3/pi-durable/lead-dispatches/approvals/answer')
  const idempotencyKey = `lead-approval-answer:${dispatchId}:${approvalId}`
  expect(body).toMatchObject({
    caller: { servicePrincipalId: 'svc_pi-relay' },
    operation: 'pi-durable.lead.approval-answer',
    idempotencyKey,
    issuedAt: result.issuedAt,
    commandId: await stableCommandId(idempotencyKey, result.issuedAt),
    workspaceId,
  })
  const payload = body.payload as Record<string, unknown>
  expect(Object.keys(payload).toSorted()).toEqual(
    ['approvalId', 'decision', 'decisionId', 'dispatchId', 'effectDigest'].toSorted()
  )
  expect(payload).toMatchObject({ dispatchId, approvalId, effectDigest, decision: 'approve' })
  expect(String(payload.decisionId)).toMatch(/^pi-decision:[0-9a-f]{32}$/)
  expect(result.decisionId).toBe(payload.decisionId as string)
  expect(body.payloadHash).toBe(createHash('sha256').update(canonicalJson(payload)).digest('hex'))
})

test('a retry of an unsettled decision repeats the same command; a new one gets a new id', async () => {
  const { seen, lead } = setup([new Error('relay dropped'), { status: 200 }])
  await expect(lead.answerApproval(request)).rejects.toThrow('relay dropped')
  await lead.answerApproval(request)
  expect(same(seen[1]!.body)).toEqual(same(seen[0]!.body))
  await lead.answerApproval({ ...request, decision: 'deny' })
  const [first, , third] = seen.map((entry) => entry.body.payload as Record<string, unknown>)
  expect(third!.decisionId).not.toBe(first!.decisionId)
})

test("the machine's refusals arrive typed and decide nothing", async () => {
  for (const code of [
    'RELAY_APPROVAL_FORBIDDEN',
    'RELAY_APPROVAL_UNVERIFIABLE',
    'PI_APPROVAL_NOT_AUTHORITATIVE',
    'PI_APPROVAL_NOT_PENDING',
    'PI_APPROVAL_EFFECT_MISMATCH',
    'PI_APPROVAL_DECISION_REPLAYED',
    'PI_LEAD_DEADLINE_EXPIRED',
  ]) {
    const { lead } = setup([{ status: code.startsWith('RELAY') ? 403 : 409, body: { code } }])
    const refused = await lead.answerApproval(request).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(LeadApprovalAnswerError)
    expect((refused as LeadApprovalAnswerError).code).toBe(code)
  }
})

test('a malformed request is refused unsent', async () => {
  const { seen, lead } = setup()
  for (const bad of [
    { ...request, approvalId: 'approval-1' },
    { ...request, effectDigest: 'sha256:short' },
    { ...request, dispatchId: 'dsp_1' },
    { ...request, decision: 'maybe' as 'approve' },
  ])
    await expect(lead.answerApproval(bad)).rejects.toMatchObject({
      code: 'LEAD_APPROVAL_ANSWER_REQUEST_INVALID',
    })
  expect(seen).toHaveLength(0)
})

test('an approval receipt accepts only valid host relay conversation metadata', async () => {
  const conversationRef = `conv_${'a'.repeat(64)}`
  const conversationProjectId = 'project-1'
  const { lead } = setup([
    {
      status: 200,
      data: (payload) => decided(payload, { conversationRef, conversationProjectId }),
    },
  ])
  expect(await lead.answerApproval(request)).toMatchObject({
    conversationRef,
    conversationProjectId,
    decision: 'approve',
  })
  for (const invalid of [
    { conversationRef: 12 },
    { conversationProjectId: '' },
    { conversationRef, unexpected: 'not a receipt field' },
  ]) {
    const { lead: invalidLead } = setup([
      { status: 200, data: (payload) => decided(payload, invalid) },
    ])
    await expect(invalidLead.answerApproval(request)).rejects.toMatchObject({
      code: 'LEAD_APPROVAL_ANSWER_RESPONSE_INVALID',
    })
  }
})

test('an answer for another decision is refused', async () => {
  for (const overrides of [
    { decision: 'deny' },
    { approvalId: 'int_01JABCDEF0123456789ABCDEFH' },
    { decisionId: `pi-decision:${'0'.repeat(32)}` },
    { outcome: 'approved' },
    { extra: true },
  ]) {
    const { lead } = setup([{ status: 200, data: (payload) => decided(payload, overrides) }])
    await expect(lead.answerApproval(request)).rejects.toMatchObject({
      code: 'LEAD_APPROVAL_ANSWER_RESPONSE_INVALID',
    })
  }
})
