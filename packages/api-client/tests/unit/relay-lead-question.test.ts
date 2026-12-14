import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { generateContentKey, importContentKey } from '@adea-ai/runtime-gateway-protocol/content-key'
import type { RelayDeviceAnswer } from '../../src/relay-device-fetch'
import { createRelayContent } from '../../src/relay-content'
import {
  canonicalJson,
  createRelayLeadClient,
  LeadQuestionAnswerError,
  RelayLeadError,
  stableCommandId,
} from '../../src/relay-lead'

const workspaceId = `wsp_${'0'.repeat(26)}`
const dispatchId = 'dsp_1'
const messageId = 'message-1'
const requestId = `pi-question:${'a'.repeat(32)}`
const answers = [
  { questionId: 'q1', text: 'Use the staging database' },
  { questionId: 'q2', optionIds: ['fast'] },
]
const question = {
  schemaVersion: 1,
  requestId,
  eligibility: { eligible: true, command: 'pi-durable.lead.question-answer' },
  questions: [
    { id: 'q1', prompt: 'Which database?', required: true, kind: 'text' },
    {
      id: 'q2',
      prompt: 'How?',
      required: false,
      kind: 'choice',
      multiple: false,
      options: [
        { id: 'fast', label: 'Fast' },
        { id: 'safe', label: 'Safe' },
      ],
    },
  ],
}
const answered = {
  schemaVersion: 'pi-lead-dispatch/v1',
  dispatchId,
  intentId: 'intent-1',
  executionId: 'exe_1',
  attemptId: 'att_1',
  runtimeSessionId: `pi-lead:${dispatchId}`,
  questionSchemaVersion: 'pi-lead-question-answer/v1',
  requestId,
  requestEventId: 'evt-7',
  outcome: 'answered',
  state: 'running',
  status: { state: 'running' },
}

type Reply = { status: number; body?: unknown; data?: unknown } | Error

async function setup(replies: Reply[] = []) {
  const raw = await generateContentKey(3)
  const older = await importContentKey(2, (await generateContentKey(2)).raw)
  const key = await importContentKey(raw.ckv, raw.raw)
  // The newest key comes first, as the session holds them.
  const content = createRelayContent({
    session: { contentKeys: async () => [key, older] },
    workspaceId,
  })
  const seen: { path: string; body: Record<string, unknown> }[] = []
  const call = async (request: { path: string; body?: unknown }): Promise<RelayDeviceAnswer> => {
    const body = request.body as Record<string, unknown>
    seen.push({ path: request.path, body })
    const attestation = { result: {}, plaintext: `p${seen.length}` }
    const reply = replies.shift() ?? { status: 200 }
    if (reply instanceof Error) throw reply
    if (reply.status !== 200) return { status: reply.status, body: reply.body, attestation }
    return {
      status: 200,
      body: {
        requestId: body.requestId,
        correlation: body.correlation,
        data: reply.data ?? answered,
      },
      attestation,
    }
  }
  let clock = 1_800_000_000_000
  const lead = createRelayLeadClient({ call, workspaceId, content, now: () => (clock += 1000) })
  return { seen, lead, content }
}

test('answers are sealed under the newest key, bound to the turn message and the question', async () => {
  const { seen, lead, content } = await setup()
  const result = await lead.answerQuestion({ dispatchId, messageId, requestId, answers, question })
  expect(result).toEqual({ ...answered, outcome: 'answered', issuedAt: expect.any(String) })
  expect(result).not.toHaveProperty('answers')

  const body = seen[0]!.body
  expect(seen[0]!.path).toBe('/v3/pi-durable/lead-dispatches/questions/answer')
  expect(Object.keys(body).toSorted()).toEqual(
    [
      'caller',
      'commandId',
      'contractVersion',
      'correlation',
      'idempotencyKey',
      'issuedAt',
      'operation',
      'payload',
      'payloadHash',
      'requestId',
      'workspaceId',
    ].toSorted()
  )
  expect(body).toMatchObject({
    caller: { servicePrincipalId: 'svc_pi-relay' },
    contractVersion: { major: 4, minor: 0 },
    operation: 'pi-durable.lead.question-answer',
    idempotencyKey: `lead-question-answer:${dispatchId}:${requestId}`,
    issuedAt: result.issuedAt,
    commandId: await stableCommandId(
      `lead-question-answer:${dispatchId}:${requestId}`,
      result.issuedAt
    ),
    workspaceId,
  })
  const payload = body.payload as Record<string, unknown>
  expect(Object.keys(payload)).toEqual(['dispatchId', 'messageId', 'requestId', 'sealedAnswers'])
  expect(payload).toMatchObject({ dispatchId, messageId, requestId })
  expect(body.payloadHash).toBe(createHash('sha256').update(canonicalJson(payload)).digest('hex'))
  const seal = payload.sealedAnswers as { ckv: number; nonce: string; ciphertext: string }
  expect(Object.keys(seal).toSorted()).toEqual(['ciphertext', 'ckv', 'nonce'])
  expect(seal.ckv).toBe(3)
  expect(JSON.stringify(body)).not.toContain('staging database')

  // It opens only with the same binding, and holds exactly the answers' JSON.
  expect(await content.openField(messageId, `answers:${requestId}`, seal)).toBe(
    JSON.stringify(answers)
  )
  await expect(content.openField(messageId, 'answers:pi-question:other', seal)).rejects.toThrow()
  await expect(content.openField('message-2', `answers:${requestId}`, seal)).rejects.toThrow()
  await expect(content.openField(messageId, 'prompt', seal)).rejects.toThrow()
})

test('a retry after an unsettled attempt repeats the same command, bytes and all', async () => {
  const { seen, lead } = await setup([new Error('relay dropped'), { status: 200 }, { status: 200 }])
  const request = { dispatchId, messageId, requestId, answers }
  await expect(lead.answerQuestion(request)).rejects.toThrow('relay dropped')
  const retried = await lead.answerQuestion(request)
  const [first, second] = seen.map((entry) => entry.body)
  for (const key of ['commandId', 'issuedAt', 'idempotencyKey', 'payload', 'payloadHash'])
    expect(second![key]).toEqual(first![key])
  expect(second!.requestId).not.toBe(first!.requestId)
  expect(retried.issuedAt).toBe(first!.issuedAt as string)

  // Once settled, a later answer is a new attempt; a caller can still name the first instant.
  await lead.answerQuestion({ ...request, issuedAt: retried.issuedAt })
  expect(seen[2]!.body.commandId).toBe(first!.commandId)
  expect(seen[2]!.body.issuedAt).toBe(first!.issuedAt)
})

test('the command id is derived from the key and instant, in the usual shape', async () => {
  const issuedAt = '2027-01-15T08:00:00.000Z'
  const id = await stableCommandId('lead-question-answer:dsp_1:x', issuedAt)
  expect(id).toMatch(/^cmd_[0-9A-HJKMNP-TV-Z]{26}$/)
  expect(await stableCommandId('lead-question-answer:dsp_1:x', issuedAt)).toBe(id)
  expect(await stableCommandId('lead-question-answer:dsp_1:y', issuedAt)).not.toBe(id)
  expect(
    await stableCommandId('lead-question-answer:dsp_1:x', '2027-01-15T08:00:01.000Z')
  ).not.toBe(id)
})

test('other commands still get a fresh command id each time', async () => {
  const { seen, lead } = await setup([
    { status: 200, data: {} },
    { status: 200, data: {} },
  ])
  await lead.cancel(dispatchId, '2027-01-15T08:00:00.000Z')
  await lead.cancel(dispatchId, '2027-01-15T08:00:00.000Z')
  expect(seen[0]!.body.commandId).not.toBe(seen[1]!.body.commandId)
})

test("the machine's refusals of an answer are typed", async () => {
  for (const code of [
    'PI_LEAD_COMMAND_CONFLICT',
    'PI_QUESTION_NOT_PENDING',
    'PI_LEAD_DEADLINE_EXPIRED',
    'PI_QUESTION_ANSWER_INVALID',
  ]) {
    const status = code === 'PI_QUESTION_ANSWER_INVALID' ? 400 : 409
    const { lead } = await setup([{ status, body: { error: { code, message: 'x' } } }])
    const error = await lead
      .answerQuestion({ dispatchId, messageId, requestId, answers })
      .catch((value: unknown) => value)
    expect(error).toBeInstanceOf(LeadQuestionAnswerError)
    expect(error).toBeInstanceOf(RelayLeadError)
    expect(error).toMatchObject({
      code,
      status,
      answer: { operation: 'pi-durable.lead.question-answer', plaintext: 'p1' },
    })
  }
  const { lead } = await setup([{ status: 403, body: { error: { code: 'RELAY_DENIED' } } }])
  const other = await lead
    .answerQuestion({ dispatchId, messageId, requestId, answers })
    .catch((value: unknown) => value)
  expect(other).not.toBeInstanceOf(LeadQuestionAnswerError)
  expect(other).toMatchObject({ code: 'RELAY_DENIED', status: 403 })
})

test('answers that do not fit the question are refused before anything is sealed or sent', async () => {
  const { seen, lead } = await setup()
  const refused = async (request: Record<string, unknown>, code: string) => {
    const error = await lead
      .answerQuestion({ dispatchId, messageId, requestId, answers, ...request } as never)
      .catch((value: unknown) => value)
    expect(error).toBeInstanceOf(LeadQuestionAnswerError)
    expect(error).toMatchObject({ code, status: 0 })
  }
  await refused({ requestId: 'pi-question:XYZ' }, 'LEAD_QUESTION_ANSWER_REQUEST_INVALID')
  await refused({ dispatchId: '' }, 'LEAD_QUESTION_ANSWER_REQUEST_INVALID')
  await refused({ issuedAt: 'yesterday' }, 'LEAD_QUESTION_ANSWER_REQUEST_INVALID')
  await refused(
    { question: { ...question, requestId: `pi-question:${'b'.repeat(32)}` } },
    'LEAD_QUESTION_ANSWER_REQUEST_INVALID'
  )
  await refused(
    { question: { ...question, eligibility: { eligible: false, reason: 'response_unavailable' } } },
    'LEAD_QUESTION_ANSWER_REQUEST_INVALID'
  )
  // Shape alone without the question; against it when given.
  await refused({ answers: [{ questionId: 'q1' }] }, 'PI_QUESTION_ANSWER_INVALID')
  await refused(
    { answers: [{ questionId: 'q1', text: 'a', skipped: true }] },
    'PI_QUESTION_ANSWER_INVALID'
  )
  await refused(
    { question, answers: [{ questionId: 'q2', optionIds: ['fast'] }] },
    'PI_QUESTION_ANSWER_INVALID'
  )
  await refused(
    {
      question,
      answers: [
        { questionId: 'q1', text: 'a' },
        { questionId: 'q2', optionIds: ['slow'] },
      ],
    },
    'PI_QUESTION_ANSWER_INVALID'
  )
  await refused(
    {
      question,
      answers: [
        { questionId: 'q1', text: 'a' },
        { questionId: 'q9', skipped: true },
      ],
    },
    'PI_QUESTION_ANSWER_INVALID'
  )
  expect(seen).toEqual([])
  // A required question answered and an optional one skipped is fine.
  await lead.answerQuestion({
    dispatchId,
    messageId,
    requestId,
    question,
    answers: [
      { questionId: 'q1', text: 'a' },
      { questionId: 'q2', skipped: true },
    ],
  })
  expect(seen).toHaveLength(1)
})

test('a question receipt accepts the host relay conversation metadata', async () => {
  const conversationRef = `conv_${'a'.repeat(64)}`
  const conversationProjectId = 'project-1'
  const { lead } = await setup([
    { status: 200, data: { ...answered, conversationRef, conversationProjectId } },
  ])
  expect(await lead.answerQuestion({ dispatchId, messageId, requestId, answers })).toMatchObject({
    conversationRef,
    conversationProjectId,
    outcome: 'answered',
  })
})

test("the machine's account is read strictly and never carries the answers", async () => {
  const bad = [
    { ...answered, answers },
    { ...answered, questionSchemaVersion: 'pi-lead-question-answer/v2' },
    { ...answered, requestId: `pi-question:${'b'.repeat(32)}` },
    { ...answered, dispatchId: 'dsp_2' },
    { ...answered, outcome: 'maybe' },
    { ...answered, state: 'pondering' },
    { ...answered, status: 'running' },
    { ...answered, requestEventId: '' },
    { ...answered, schemaVersion: 'pi-lead-dispatch/v2' },
    { ...answered, observedTarget: 'x' },
    { ...answered, conversationRef: 'conv_short' },
    { ...answered, conversationProjectId: 'not a project id' },
  ]
  for (const data of bad) {
    const { lead } = await setup([{ status: 200, data }])
    await expect(
      lead.answerQuestion({ dispatchId, messageId, requestId, answers })
    ).rejects.toMatchObject({ code: 'LEAD_QUESTION_ANSWER_RESPONSE_INVALID' })
  }
  for (const outcome of ['already_answered', 'expired']) {
    const { lead } = await setup([
      { status: 200, data: { ...answered, outcome, observedTarget: { kind: 'x' } } },
    ])
    expect(await lead.answerQuestion({ dispatchId, messageId, requestId, answers })).toMatchObject({
      outcome,
      observedTarget: { kind: 'x' },
    })
  }
})

test('without a content key nothing is sent', async () => {
  const seen: unknown[] = []
  const lead = createRelayLeadClient({
    call: async (request) => {
      seen.push(request)
      throw new Error('never')
    },
    workspaceId,
  })
  await expect(
    lead.answerQuestion({ dispatchId, messageId, requestId, answers })
  ).rejects.toMatchObject({ code: 'RELAY_CONTENT_KEY_UNAVAILABLE' })
  expect(seen).toEqual([])
})
