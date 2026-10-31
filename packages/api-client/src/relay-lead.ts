// The narrow wire entry keeps the full dev-runtime barrel out of the web client bundle.
import {
  decodeRuntimeEvent,
  decodeRuntimeInteractionPayload,
  validateRuntimeQuestionAnswers,
  type RuntimeEvent,
  type RuntimeQuestionAnswer,
} from '@adea-ai/types/dev-runtime-wire'
import type { createRelayDeviceCall } from './relay-device-fetch.js'

/** The lead intent a session hands its machine: the turn's product evidence, its prompt sealed. */
export type RelayLeadIntent = Readonly<{
  schemaVersion: 'pi-lead-intent/v1'
  intentId: string
  /** The Control Plane workspace the machine serves. */
  workspaceId: string
  projectId: null
  messageRef: string
  authorityRevision: number
  principalRef: string
  canonicalActorPrincipalId: string
  scopeRef: string
  expiresAt: string
  /** Sealed under the workspace content key for the prompt's message; only the machine opens it. */
  sealedPrompt: Readonly<{ ckv: number; nonce: string; ciphertext: string }>
  profileId: string
  profileVersion: string
  profileRevision: number
  requestedModelSelections?: unknown
}>

/** One relayed answer as Adea records it: the operation it answers, any child, and its attestation. */
export type RelayLeadAnswer = Readonly<{
  operation: string
  delegationId?: string
  result: unknown
  plaintext: string
}>

/** A machine's answer to one lead call: its data, and the attested answer for Adea. */
export type RelayLeadResult = Readonly<{ data: Record<string, unknown>; answer: RelayLeadAnswer }>

/** A refusal from the machine, by its code only. */
export class RelayLeadError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    /** The machine's signed refusal, which Adea records like any other answer. */
    readonly answer?: RelayLeadAnswer
  ) {
    super(code)
    this.name = 'RelayLeadError'
  }
}

/** A lead turn's events page was not what the contract allows; nothing of it is kept. */
export class LeadTurnEventsError extends RelayLeadError {
  constructor(readonly reason: string) {
    super('LEAD_TURN_EVENTS_INVALID', 0)
    this.name = 'LeadTurnEventsError'
  }
}

/** One page of a lead turn's runtime events, opened and decoded, in seq order. */
export type LeadTurnEventsPage = Readonly<{
  contractVersion: 1
  dispatchId: string
  /** Seqs `afterSeq + 1 ..= nextSeq`, gap-free. */
  events: readonly RuntimeEvent[]
  /** The highest seq this page delivered (`afterSeq` when it is empty): the next `afterSeq`. */
  nextSeq: number
  /** The turn is terminal and every event has been delivered. */
  complete: boolean
}>

export type LeadTurnEventsRequest = Readonly<{
  dispatchId: string
  /** The turn's prompt message, which the machine binds the page's seal to, like the answer. */
  messageId: string
  afterSeq: number
  /** How long the machine may hold the read for a newer event, 0..8000 ms. */
  waitMs: number
  /** At most this many events, 1..256; the machine's default when absent. */
  limit?: number
}>

type Seal = Readonly<{ ckv: number; nonce: string; ciphertext: string }>

/** This session's end of content sealed under the workspace content key, with the machine. */
export type RelayLeadContent = Readonly<{
  openField(messageId: string, field: string, seal: Seal): Promise<string>
  /** Seals for the machine under the newest content key. */
  sealField(messageId: string, field: string, plaintext: string): Promise<Seal>
}>

/** The machine's refusals of a question answer, and this session's own before it is sent. */
export const leadQuestionAnswerErrorCodes = [
  /** The same request was already answered under this key with different answers. */
  'PI_LEAD_COMMAND_CONFLICT',
  /** The question is no longer waiting for an answer. */
  'PI_QUESTION_NOT_PENDING',
  /** The lead turn's deadline passed before it could resume with the answer. */
  'PI_LEAD_DEADLINE_EXPIRED',
  /** The answers do not fit the question; status 0 when this session refused them unsent. */
  'PI_QUESTION_ANSWER_INVALID',
  /** The request itself is malformed; nothing was sent. */
  'LEAD_QUESTION_ANSWER_REQUEST_INVALID',
  /** The machine's answer was not what the contract allows. */
  'LEAD_QUESTION_ANSWER_RESPONSE_INVALID',
] as const
export type LeadQuestionAnswerErrorCode = (typeof leadQuestionAnswerErrorCodes)[number]

/** A question answer the machine refused, or this session refused to send. */
export class LeadQuestionAnswerError extends RelayLeadError {
  constructor(
    override readonly code: LeadQuestionAnswerErrorCode,
    status: number,
    answer?: RelayLeadAnswer,
    readonly reason?: string
  ) {
    super(code, status, answer)
    this.name = 'LeadQuestionAnswerError'
  }
}

export type LeadQuestionAnswerRequest = Readonly<{
  dispatchId: string
  /** The turn's prompt message, which the answers' seal is bound to. */
  messageId: string
  /** The question's `pi-question:<32 hex>` request id. */
  requestId: string
  answers: readonly RuntimeQuestionAnswer[]
  /**
   * The decoded `question.requested` payload the answers respond to; when given, the answers are
   * checked against it before they are sealed.
   */
  question?: unknown
  /** A retry passes the first attempt's instant, so the machine sees the same command. */
  issuedAt?: string
}>

/** The machine's account of an answer: the turn's receipt, and what became of the question. */
export type LeadQuestionAnswerResult = Readonly<{
  schemaVersion: 'pi-lead-dispatch/v1'
  dispatchId: string
  intentId: string
  executionId: string
  attemptId: string
  runtimeSessionId: string
  requestedTarget?: Record<string, unknown>
  observedTarget?: Record<string, unknown>
  questionSchemaVersion: 'pi-lead-question-answer/v1'
  requestId: string
  /** The `question.requested` event the answer resolved. */
  requestEventId: string
  outcome: 'answered' | 'already_answered' | 'expired'
  state: string
  status: Record<string, unknown>
  /** The instant the command was issued, which a retry repeats. */
  issuedAt: string
}>

/** Every relay command runs on the machine as this in-process principal. */
const RELAY_PRINCIPAL_ID = 'svc_pi-relay'
const CONTRACT_VERSION = Object.freeze({ major: 3, minor: 0 })
/** The child-target read that names a child's remote owner, as Adea reads it. */
const CHILD_TARGET_CONTRACT_VERSION = Object.freeze({ major: 3, minor: 3 })
const LEAD = '/v3/pi-durable/lead-dispatches'
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const CODE = /^[A-Z][A-Z0-9_]{2,63}$/
const LEAD_TURN_EVENTS_CONTRACT_VERSION = 1
const LEAD_TURN_EVENTS_WAIT_MAX_MS = 8_000
const LEAD_TURN_EVENTS_LIMIT_MAX = 256
const SEAL_BASE64URL = /^[A-Za-z0-9_-]+$/
const QUESTION_REQUEST_ID = /^pi-question:[0-9a-f]{32}$/
const QUESTION_ANSWER_SCHEMA_VERSION = 'pi-lead-question-answer/v1'
const QUESTION_OUTCOMES = new Set(['answered', 'already_answered', 'expired'])
const EXECUTION_STATES = new Set([
  'starting',
  'running',
  'awaiting_input',
  'cancelling',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'unknown',
])

function opaqueId(prefix: string, now: number, entropy?: Uint8Array) {
  let time = Math.max(0, Math.floor(now))
  let timePart = ''
  for (let index = 0; index < 10; index += 1) {
    timePart = CROCKFORD[time % 32] + timePart
    time = Math.floor(time / 32)
  }
  let randomPart = ''
  for (const byte of (entropy ?? crypto.getRandomValues(new Uint8Array(16))).subarray(0, 16))
    randomPart += CROCKFORD[byte & 31]
  return `${prefix}_${timePart}${randomPart}`
}

/**
 * A command id that every attempt of one command shares: the same shape as a fresh one, derived
 * from its idempotency key and first instant, so a retry is the same command to the machine.
 */
export async function stableCommandId(idempotencyKey: string, issuedAt: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${idempotencyKey}\n${issuedAt}`)
  )
  return opaqueId('cmd', Date.parse(issuedAt), new Uint8Array(digest))
}

/** The same canonical form the Control Plane digests a command payload with. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const object = value as Record<string, unknown>
  return `{${Object.keys(object)
    .toSorted()
    .filter((key) => object[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
    .join(',')}}`
}

async function sha256Hex(value: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  )
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The machine and workspace a session's Control Plane envelopes go to. */
export type RelayControlOptions = Readonly<{
  /** A device call from `createRelayDeviceCall`, bound to the machine that serves the workspace. */
  call: ReturnType<typeof createRelayDeviceCall>
  /** The Control Plane workspace the machine serves. */
  workspaceId: string
  now?: () => number
}>

/**
 * Control Plane read and command envelopes, run on the machine as the relay principal and sealed
 * by the device call. Each answer must echo its request id and trace, and keeps its attestation.
 */
export function relayControlCalls(options: RelayControlOptions) {
  const now = options.now ?? Date.now
  const traceId = opaqueId('trc', now())

  async function post(path: string, operation: string, body: unknown, requestId?: string) {
    const reply = await options.call({ method: 'POST', path, body })
    // An answer about one child names it, so Adea can hold several children's answers at once.
    const subject = isRecord(body) ? (body.parameters ?? body.payload) : undefined
    const delegationId = isRecord(subject) ? subject.delegationId : undefined
    const answer = {
      operation,
      ...(typeof delegationId === 'string' ? { delegationId } : {}),
      ...reply.attestation,
    }
    if (reply.status < 200 || reply.status > 299) {
      const candidate = isRecord(reply.body)
        ? isRecord(reply.body.error)
          ? reply.body.error.code
          : reply.body.code
        : undefined
      throw new RelayLeadError(
        typeof candidate === 'string' && CODE.test(candidate) ? candidate : 'RELAY_LEAD_REFUSED',
        reply.status,
        answer
      )
    }
    // The answer must be for this request: the machine echoes its request id and trace.
    if (
      !isRecord(reply.body) ||
      (requestId !== undefined &&
        (reply.body.requestId !== requestId ||
          !isRecord(reply.body.correlation) ||
          reply.body.correlation.traceId !== traceId ||
          !isRecord(reply.body.data)))
    )
      throw new RelayLeadError('RELAY_LEAD_RESPONSE_INVALID', reply.status)
    return {
      data: (requestId === undefined ? reply.body : reply.body.data) as Record<string, unknown>,
      answer,
    }
  }

  function read(
    path: string,
    operation: string,
    parameters: Record<string, unknown>,
    contractVersion: Readonly<{ major: number; minor: number }> = CONTRACT_VERSION
  ) {
    const at = now()
    const requestId = opaqueId('req', at)
    return post(
      path,
      operation,
      {
        caller: { servicePrincipalId: RELAY_PRINCIPAL_ID },
        contractVersion,
        correlation: { traceId },
        operation,
        parameters,
        requestId,
        requestedAt: new Date(at).toISOString(),
        workspaceId: options.workspaceId,
      },
      requestId
    )
  }

  async function command(
    path: string,
    operation: string,
    payload: Record<string, unknown>,
    idempotencyKey: string,
    issuedAt?: string,
    /** A retry's command id, the same as its first attempt's; fresh when absent. */
    commandId?: string
  ) {
    const at = now()
    const requestId = opaqueId('req', at)
    return post(
      path,
      operation,
      {
        caller: { servicePrincipalId: RELAY_PRINCIPAL_ID },
        commandId: commandId ?? opaqueId('cmd', at),
        contractVersion: CONTRACT_VERSION,
        correlation: { traceId },
        idempotencyKey,
        // A retry repeats the first attempt's instant, so the machine sees the same command.
        issuedAt: issuedAt ?? new Date(at).toISOString(),
        operation,
        payload,
        payloadHash: await sha256Hex(canonicalJson(payload)),
        requestId,
        workspaceId: options.workspaceId,
      },
      requestId
    )
  }

  return { post, read, command }
}

const exactlyKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).toSorted().join() === keys.toSorted().join()

const refuse = (reason: string): never => {
  throw new LeadTurnEventsError(reason)
}

/**
 * Opens and checks one events page against its request. Any departure from the contract refuses the
 * whole page, so a caller never holds a partial or reordered one.
 */
export async function openLeadTurnEventsPage(
  data: unknown,
  request: LeadTurnEventsRequest,
  content: Pick<RelayLeadContent, 'openField'>
): Promise<LeadTurnEventsPage> {
  if (!isRecord(data)) return refuse('page')
  if (!exactlyKeys(data, ['complete', 'contractVersion', 'dispatchId', 'events', 'nextSeq']))
    refuse('page keys')
  if (data.contractVersion !== LEAD_TURN_EVENTS_CONTRACT_VERSION) refuse('contractVersion')
  if (data.dispatchId !== request.dispatchId) refuse('dispatchId')
  if (typeof data.complete !== 'boolean') refuse('complete')
  if (!Number.isSafeInteger(data.nextSeq)) refuse('nextSeq')
  const seal = data.events
  if (
    !isRecord(seal) ||
    !exactlyKeys(seal, ['ciphertext', 'ckv', 'nonce']) ||
    !Number.isSafeInteger(seal.ckv) ||
    (seal.ckv as number) < 1 ||
    typeof seal.nonce !== 'string' ||
    !SEAL_BASE64URL.test(seal.nonce) ||
    typeof seal.ciphertext !== 'string' ||
    !SEAL_BASE64URL.test(seal.ciphertext)
  )
    return refuse('events seal')
  // The seal is bound to the first seq the page covers, so a page cannot be replayed at another.
  const firstSeq = request.afterSeq + 1
  let plaintext: string
  try {
    plaintext = await content.openField(request.messageId, `events:${firstSeq}`, {
      ckv: seal.ckv as number,
      nonce: seal.nonce,
      ciphertext: seal.ciphertext,
    })
  } catch {
    return refuse('events seal does not open')
  }
  let list: unknown
  try {
    list = JSON.parse(plaintext)
  } catch {
    return refuse('events json')
  }
  if (!Array.isArray(list)) return refuse('events list')
  if (list.length > (request.limit ?? LEAD_TURN_EVENTS_LIMIT_MAX)) refuse('events limit')
  const runtimeSessionId = `pi-lead:${request.dispatchId}`
  const events = list.map((value: unknown, index) => {
    let event: RuntimeEvent
    try {
      // The relay authenticated the machine; each event still meets every kind's own contract.
      const source = (isRecord(value) ? value.source : undefined) as RuntimeEvent['source']
      event = decodeRuntimeEvent(value, { source })
    } catch (error) {
      return refuse(`event ${index}: ${error instanceof Error ? error.message : 'invalid'}`)
    }
    if (event.runtimeSessionId !== runtimeSessionId) refuse(`event ${index}: runtimeSessionId`)
    if (event.generation !== 1) refuse(`event ${index}: generation`)
    if (event.seq !== String(firstSeq + index)) refuse(`event ${index}: seq`)
    return event
  })
  if (data.nextSeq !== request.afterSeq + events.length) refuse('nextSeq')
  return Object.freeze({
    contractVersion: LEAD_TURN_EVENTS_CONTRACT_VERSION,
    dispatchId: request.dispatchId,
    events: Object.freeze(events),
    nextSeq: data.nextSeq as number,
    complete: data.complete as boolean,
  })
}

const questionRefusal = (reason: string): never => {
  throw new LeadQuestionAnswerError('LEAD_QUESTION_ANSWER_REQUEST_INVALID', 0, undefined, reason)
}

const message = (error: unknown) => (error instanceof Error ? error.message : 'invalid')

/**
 * Checks a question answer before anything is sealed: the request's ids, and the answers against
 * the question when the caller has it (their shape alone otherwise). Returns the exact plaintext
 * the machine opens.
 */
function questionAnswerPlaintext(request: LeadQuestionAnswerRequest): string {
  for (const key of ['dispatchId', 'messageId'] as const)
    if (typeof request[key] !== 'string' || !request[key]) questionRefusal(key)
  if (typeof request.requestId !== 'string' || !QUESTION_REQUEST_ID.test(request.requestId))
    questionRefusal('requestId')
  if (
    request.issuedAt !== undefined &&
    (typeof request.issuedAt !== 'string' ||
      !Number.isFinite(Date.parse(request.issuedAt)) ||
      new Date(request.issuedAt).toISOString() !== request.issuedAt)
  )
    questionRefusal('issuedAt')
  if (request.question !== undefined) {
    let question: ReturnType<typeof decodeRuntimeInteractionPayload>
    try {
      question = decodeRuntimeInteractionPayload('question.requested', request.question)
    } catch (error) {
      return questionRefusal(`question: ${message(error)}`)
    }
    if (!question || question.requestId !== request.requestId) questionRefusal('question requestId')
    // Only a question its host says it takes answers for, over this command, is answered.
    const eligibility = (question as { eligibility: Record<string, unknown> }).eligibility
    if (eligibility.eligible !== true || eligibility.command !== 'pi-durable.lead.question-answer')
      questionRefusal('question is not answerable')
  }
  // The answers checked as the outcome they would record, which the machine checks again.
  const outcome = {
    schemaVersion: 1,
    requestId: request.requestId,
    requestEventId: request.requestId,
    decision: 'answered',
    answers: request.answers,
  }
  try {
    if (request.question === undefined)
      decodeRuntimeInteractionPayload('question.resolved', outcome)
    else validateRuntimeQuestionAnswers(request.question, outcome)
  } catch (error) {
    throw new LeadQuestionAnswerError('PI_QUESTION_ANSWER_INVALID', 0, undefined, message(error))
  }
  return JSON.stringify(request.answers)
}

const RECEIPT_KEYS = [
  'schemaVersion',
  'dispatchId',
  'intentId',
  'executionId',
  'attemptId',
  'runtimeSessionId',
]
const QUESTION_ANSWER_KEYS = [
  ...RECEIPT_KEYS,
  'questionSchemaVersion',
  'requestId',
  'requestEventId',
  'outcome',
  'state',
  'status',
]

const invalidAnswerResult = (reason: string): never => {
  throw new LeadQuestionAnswerError('LEAD_QUESTION_ANSWER_RESPONSE_INVALID', 0, undefined, reason)
}

/** Decodes the machine's account of an answer; anything else, answers included, is refused. */
export function decodeLeadQuestionAnswerResult(
  data: unknown,
  request: Pick<LeadQuestionAnswerRequest, 'dispatchId' | 'requestId'>,
  issuedAt: string
): LeadQuestionAnswerResult {
  if (!isRecord(data)) return invalidAnswerResult('data')
  const optional = ['requestedTarget', 'observedTarget'].filter((key) => key in data)
  if (!exactlyKeys(data, [...QUESTION_ANSWER_KEYS, ...optional])) invalidAnswerResult('keys')
  if (data.schemaVersion !== 'pi-lead-dispatch/v1') invalidAnswerResult('schemaVersion')
  if (data.questionSchemaVersion !== QUESTION_ANSWER_SCHEMA_VERSION)
    invalidAnswerResult('questionSchemaVersion')
  if (data.dispatchId !== request.dispatchId) invalidAnswerResult('dispatchId')
  if (data.requestId !== request.requestId) invalidAnswerResult('requestId')
  for (const key of ['intentId', 'executionId', 'attemptId', 'runtimeSessionId', 'requestEventId'])
    if (typeof data[key] !== 'string' || !data[key]) invalidAnswerResult(key)
  for (const key of optional) if (!isRecord(data[key])) invalidAnswerResult(key)
  if (typeof data.outcome !== 'string' || !QUESTION_OUTCOMES.has(data.outcome))
    invalidAnswerResult('outcome')
  if (typeof data.state !== 'string' || !EXECUTION_STATES.has(data.state))
    invalidAnswerResult('state')
  if (
    !isRecord(data.status) ||
    typeof data.status.state !== 'string' ||
    !EXECUTION_STATES.has(data.status.state)
  )
    invalidAnswerResult('status')
  return Object.freeze({ ...(data as Omit<LeadQuestionAnswerResult, 'issuedAt'>), issuedAt })
}

/** How many unanswered attempts keep their seal for a retry. */
const QUESTION_ANSWER_RETRIES_KEPT = 32

/**
 * The lead surface of one machine, driven from a signed-in session over the device relay. The
 * session first hands the machine the turn's intent, its prompt sealed, inside a sealed command; the
 * machine keeps it and admits the turn for the sending principal. Every later call is a Control
 * Plane envelope sealed the same way, so Adea carries the turn without reading or forging it.
 */
export function createRelayLeadClient(
  options: RelayControlOptions &
    Readonly<{
      /** Opens what the machine seals for this session, such as a turn's events. */
      content?: RelayLeadContent
    }>
) {
  const { post, read, command } = relayControlCalls(options)
  const now = options.now ?? Date.now
  /**
   * Each question's unsettled attempt, so a retry is the very command its first attempt sent: the
   * same instant, command id and sealed bytes.
   */
  const answerAttempts = new Map<
    string,
    Readonly<{
      issuedAt: string
      messageId: string
      plaintext: string
      payload: Record<string, unknown>
    }>
  >()
  return {
    /** Hands the machine this turn's intent. Repeating the same intent is accepted. */
    async deliverIntent(intent: RelayLeadIntent): Promise<void> {
      if (intent.workspaceId !== options.workspaceId)
        throw new RelayLeadError('RELAY_INTENT_INVALID', 0)
      const { data } = await post('/v1/relay/lead-intents', 'relay.lead-intent', { intent })
      if (data.intentId !== intent.intentId)
        throw new RelayLeadError('RELAY_LEAD_RESPONSE_INVALID', 0)
    },
    prepare: (intentId: string, issuedAt?: string) =>
      command(
        `${LEAD}/prepare`,
        'pi-durable.lead.prepare',
        { intentId },
        `lead-prepare:${intentId}`,
        issuedAt
      ),
    lookup: (intentId: string) => read(`${LEAD}/lookup`, 'pi-durable.lead.lookup', { intentId }),
    funding: (selection: {
      executionId: string
      attemptId: string
      selectionRef: string
      selectionRevision: number
    }) =>
      read('/v1/model-connections/selection/funding/get', 'model-selection.funding.get', selection),
    dispatch: (intentId: string, preparationRef: string, issuedAt?: string) =>
      command(
        `${LEAD}/dispatch`,
        'pi-durable.lead.dispatch',
        { intentId, preparationRef },
        `lead-turn:${intentId}`,
        issuedAt
      ),
    status: (dispatchId: string) =>
      read(`${LEAD}/status`, 'pi-durable.lead.status', { dispatchId }),
    progress: (dispatchId: string, afterSequence: number) =>
      read(`${LEAD}/progress`, 'pi-durable.lead.progress', { dispatchId, afterSequence }),
    /**
     * One page of the turn's runtime events after `afterSeq`, read straight from the machine and
     * opened here; the machine holds the read up to `waitMs` when nothing newer exists yet.
     */
    async leadTurnEvents(request: LeadTurnEventsRequest): Promise<LeadTurnEventsPage> {
      if (
        typeof request.dispatchId !== 'string' ||
        !request.dispatchId ||
        typeof request.messageId !== 'string' ||
        !request.messageId ||
        !Number.isSafeInteger(request.afterSeq) ||
        request.afterSeq < 0 ||
        !Number.isSafeInteger(request.waitMs) ||
        request.waitMs < 0 ||
        request.waitMs > LEAD_TURN_EVENTS_WAIT_MAX_MS ||
        (request.limit !== undefined &&
          (!Number.isSafeInteger(request.limit) ||
            request.limit < 1 ||
            request.limit > LEAD_TURN_EVENTS_LIMIT_MAX))
      )
        throw new RelayLeadError('LEAD_TURN_EVENTS_REQUEST_INVALID', 0)
      if (!options.content) throw new RelayLeadError('RELAY_CONTENT_KEY_UNAVAILABLE', 0)
      const { data } = await read(`${LEAD}/events`, 'pi-durable.lead.events', {
        dispatchId: request.dispatchId,
        messageId: request.messageId,
        afterSeq: request.afterSeq,
        waitMs: request.waitMs,
        ...(request.limit === undefined ? {} : { limit: request.limit }),
      })
      return openLeadTurnEventsPage(data, request, options.content)
    },
    /**
     * Answers a question the turn asked, sealed for the machine under the newest content key and
     * bound to the turn's prompt message and the question. Until the machine settles an attempt, a
     * retry of the same question repeats it (or the attempt whose `issuedAt` it passes) exactly.
     */
    async answerQuestion(request: LeadQuestionAnswerRequest): Promise<LeadQuestionAnswerResult> {
      const plaintext = questionAnswerPlaintext(request)
      if (!options.content) throw new RelayLeadError('RELAY_CONTENT_KEY_UNAVAILABLE', 0)
      const { dispatchId, messageId, requestId } = request
      const idempotencyKey = `lead-question-answer:${dispatchId}:${requestId}`
      const kept = answerAttempts.get(idempotencyKey)
      const issuedAt = request.issuedAt ?? kept?.issuedAt ?? new Date(now()).toISOString()
      const payload =
        kept?.issuedAt === issuedAt && kept.messageId === messageId && kept.plaintext === plaintext
          ? kept.payload
          : {
              dispatchId,
              messageId,
              requestId,
              sealedAnswers: await options.content.sealField(
                messageId,
                `answers:${requestId}`,
                plaintext
              ),
            }
      answerAttempts.delete(idempotencyKey)
      answerAttempts.set(idempotencyKey, { issuedAt, messageId, plaintext, payload })
      while (answerAttempts.size > QUESTION_ANSWER_RETRIES_KEPT)
        answerAttempts.delete(answerAttempts.keys().next().value!)
      const { data } = await command(
        `${LEAD}/questions/answer`,
        'pi-durable.lead.question-answer',
        payload,
        idempotencyKey,
        issuedAt,
        await stableCommandId(idempotencyKey, issuedAt)
      ).catch((error: unknown) => {
        // The machine's refusals of the answer itself are typed; it holds no attempt to retry.
        if (
          error instanceof RelayLeadError &&
          (leadQuestionAnswerErrorCodes as readonly string[]).includes(error.code)
        ) {
          answerAttempts.delete(idempotencyKey)
          throw new LeadQuestionAnswerError(
            error.code as LeadQuestionAnswerErrorCode,
            error.status,
            error.answer
          )
        }
        throw error
      })
      answerAttempts.delete(idempotencyKey)
      return decodeLeadQuestionAnswerResult(data, request, issuedAt)
    },
    cancel: (dispatchId: string, issuedAt?: string) =>
      command(
        `${LEAD}/cancel`,
        'pi-durable.lead.cancel',
        { dispatchId },
        `lead-cancel:${dispatchId}`,
        issuedAt
      ),
    children: (dispatchId: string, page: Record<string, unknown> = {}) =>
      read(`${LEAD}/children`, 'pi-durable.lead.children', { dispatchId, ...page }),
    childTarget: (dispatchId: string, delegationId: string) =>
      read(
        `${LEAD}/child-target`,
        'pi-durable.lead.child-target',
        { dispatchId, delegationId },
        CHILD_TARGET_CONTRACT_VERSION
      ),
    /** The machine's current publication authority for a completed lead, which Adea checks. */
    leadPublication: (dispatchId: string, preparationRef: string) =>
      read('/v1/pi-durable/lead-publication/current', 'pi-durable.lead.publication.current', {
        dispatchId,
        preparationRef,
      }),
    childPublication: (dispatchId: string, preparationRef: string, delegationId: string) =>
      read('/v1/pi-durable/child-publication/current', 'pi-durable.child.publication.current', {
        dispatchId,
        preparationRef,
        delegationId,
      }),
    /** One cancel per request instant; the machine keeps a child's cancellation idempotent. */
    childCancel: (dispatchId: string, delegationId: string, issuedAt: string) =>
      command(
        `${LEAD}/child-cancel`,
        'pi-durable.lead.child-cancel',
        { dispatchId, delegationId },
        `lead-child-cancel:${dispatchId}:${delegationId}:${Date.parse(issuedAt)}`,
        issuedAt
      ),
  }
}
