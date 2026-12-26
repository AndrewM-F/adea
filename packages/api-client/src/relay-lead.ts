// The narrow wire entry keeps the full dev-runtime barrel out of the web client bundle.
import {
  decodeRuntimeEvent,
  decodeRuntimeInteractionPayload,
  validateRuntimeQuestionAnswers,
  type RuntimeEvent,
  type RuntimeQuestionAnswer,
} from '@adea-ai/types/dev-runtime-wire'
import { relayIntentWindow } from '@adea-ai/runtime-gateway-protocol/device-relay'
import type {
  createRelayDeviceCall,
  createRelayQueuedDeviceCall,
  RelayDeviceAnswer,
} from './relay-device-fetch.js'
import { isRecord } from './record.js'

/**
 * The hand-off target a dispatch asks the Control Plane to bind to the intent (the shape of its
 * `pi-durable.lead.dispatch` `requestedTarget`): the session, task and generation the turn was
 * admitted for. A claim the Control Plane records and echoes back, never authority.
 */
export type RelayLeadRequestedTarget = Readonly<{
  sessionId: string
  taskId: string
  generation: number
}>

/**
 * The requested target for a turn's retained hand-off target, or none. The Control Plane takes a
 * target only with all three of session, task and generation, so one admitted without a task
 * sends none.
 */
export function relayRequestedTarget(
  target:
    | Readonly<{ runtimeSessionId: string; taskId?: string; observedGeneration: number }>
    | undefined
): RelayLeadRequestedTarget | undefined {
  if (!target?.taskId) return undefined
  return {
    sessionId: target.runtimeSessionId,
    taskId: target.taskId,
    generation: target.observedGeneration,
  }
}

/** The lead intent a session hands its machine: the turn's product evidence, its prompt sealed. */
export type RelayLeadIntent = Readonly<{
  schemaVersion: 'pi-lead-intent/v1'
  intentId: string
  /** The Control Plane workspace the machine serves. */
  workspaceId: string
  /**
   * Always null. The Pi host reads this as a Control Plane execution scope, not the Adea project a
   * conversation is filed in; that one is `conversationProjectId`.
   */
  projectId: null
  /**
   * The Adea project the conversation is filed in. Adea's handover never puts it here: the session
   * adds it on delivery, and only to a machine that advertises
   * `features.leadIntentConversationProject` (see `createRelayLeadClient`'s `deliverIntent`).
   */
  conversationProjectId?: string
  messageRef: string
  authorityRevision: number
  principalRef: string
  canonicalActorPrincipalId: string
  scopeRef: string
  expiresAt: string
  /** Sealed under the workspace content key for the prompt's message; only the machine opens it. */
  sealedPrompt: Readonly<{ ckv: number; nonce: string; ciphertext: string }>
  /**
   * The conversation whose durable session on the host the turn runs in (`conv_` and 64 hex
   * characters), for a machine that advertises `features.leadIntentConversationSession`. Without
   * it the turn runs in a session of its own.
   */
  conversationRef?: string
  /**
   * `lead-context/v1` JSON (the agent's `instructions`, a turn's `context`) sealed like the prompt
   * under the content field `lead-context`. Only with `conversationRef`.
   */
  sealedContext?: Readonly<{ ckv: number; nonce: string; ciphertext: string }>
  profileId: string
  profileVersion: string
  profileRevision: number
  requestedModelSelections?: unknown
  /** The composer's Mode: `customize` when the turn carries model picks, `auto` otherwise. */
  decisionMode: 'auto' | 'customize'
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

/** One page of one session's own runtime events (a child job's run), opened and decoded. */
export type LeadSessionEventsPage = Readonly<{
  contractVersion: 1
  runtimeSessionId: string
  /** Seqs `afterSeq + 1 ..= nextSeq`, gap-free. */
  events: readonly RuntimeEvent[]
  nextSeq: number
  /** The session's run is terminal and every event has been delivered. */
  complete: boolean
}>

export type LeadSessionEventsRequest = Readonly<{
  /** The session to read: a child job's own run. */
  runtimeSessionId: string
  /** The lead turn's prompt message, which the machine binds the page's seal to. */
  messageId: string
  afterSeq: number
  waitMs: number
  limit?: number
}>

/** A person's reply to one running child job of a lead turn. */
export type LeadChildMessageRequest = Readonly<{
  dispatchId: string
  delegationId: string
  /** The lead turn's prompt message; the text is sealed under it for the machine. */
  messageId: string
  /** `pi-child-message:<32 hex>`, one per message; a retry repeats it. */
  requestId: string
  text: string
}>

/** What the machine did with a reply: the child's run took it, or it already had. */
export type LeadChildMessageResult = Readonly<{
  outcome: 'delivered' | 'already_delivered'
  requestId: string
  child: Readonly<{ delegationId: string; state: string }>
}>

/**
 * A person's follow-up to a lead turn while its run works, as in a chat: the machine steers it into
 * that run at its next step and never starts a run for it (#386).
 */
export type LeadMessageRequest = Readonly<{
  dispatchId: string
  /** The lead turn's prompt message; the text is sealed under it for the machine. */
  messageId: string
  /** `pi-lead-message:<32 hex>`, one per message; a retry repeats it. */
  requestId: string
  text: string
}>

/** What the machine did with a follow-up: the lead's run took it, or it already had. */
export type LeadMessageResult = Readonly<{
  outcome: 'delivered' | 'already_delivered'
  requestId: string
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
  conversationProjectId?: string
  conversationRef?: string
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

/**
 * The machine's refusals of an approve or deny, and this session's own before it is sent. Every
 * refusal leaves the effect unapproved.
 */
export const leadApprovalAnswerErrorCodes = [
  /** This session is not the workspace owner's approved command session on the machine. */
  'RELAY_APPROVAL_FORBIDDEN',
  /** The machine could not read its keyring, so it could not verify the decision. */
  'RELAY_APPROVAL_UNVERIFIABLE',
  /** The machine verified the session, but not the decision when it recorded or resumed it. */
  'PI_APPROVAL_NOT_AUTHORITATIVE',
  /** The turn is no longer waiting on this approval. */
  'PI_APPROVAL_NOT_PENDING',
  /** The effect the turn waits on is not the one this decision names. */
  'PI_APPROVAL_EFFECT_MISMATCH',
  /** Another decision was already recorded for this approval. */
  'PI_APPROVAL_DECISION_REPLAYED',
  /** The lead turn's deadline passed; a late decision decides nothing. */
  'PI_LEAD_DEADLINE_EXPIRED',
  /** The same approval was already answered under this key with another decision. */
  'PI_LEAD_COMMAND_CONFLICT',
  /** The machine has no verified decision path. */
  'PI_LEAD_NOT_CONFIGURED',
  /** The request itself is malformed; nothing was sent. */
  'LEAD_APPROVAL_ANSWER_REQUEST_INVALID',
  /** The machine's answer was not what the contract allows. */
  'LEAD_APPROVAL_ANSWER_RESPONSE_INVALID',
] as const
export type LeadApprovalAnswerErrorCode = (typeof leadApprovalAnswerErrorCodes)[number]

/** An approve or deny the machine refused, or this session refused to send. */
export class LeadApprovalAnswerError extends RelayLeadError {
  constructor(
    override readonly code: LeadApprovalAnswerErrorCode,
    status: number,
    answer?: RelayLeadAnswer,
    readonly reason?: string
  ) {
    super(code, status, answer)
    this.name = 'LeadApprovalAnswerError'
  }
}

export type LeadApprovalAnswerRequest = Readonly<{
  dispatchId: string
  /** The approval's request id, as its `approval.requested` event names it. */
  approvalId: string
  /** The effect digest the `approval.requested` event names; the machine checks it is the one. */
  effectDigest: string
  decision: 'approve' | 'deny'
}>

/** The machine's account of a decision: the turn's receipt, and the decision it recorded. */
export type LeadApprovalAnswerResult = Readonly<{
  schemaVersion: 'pi-lead-dispatch/v1'
  dispatchId: string
  intentId: string
  executionId: string
  attemptId: string
  runtimeSessionId: string
  requestedTarget?: Record<string, unknown>
  observedTarget?: Record<string, unknown>
  conversationProjectId?: string
  conversationRef?: string
  approvalSchemaVersion: 'pi-lead-approval-answer/v1'
  approvalId: string
  decisionId: string
  /** The `approval.requested` event the decision resolved. */
  requestEventId: string
  decision: 'approve' | 'deny'
  /** `already_decided`: a retry of a decision the machine had recorded. */
  outcome: 'decided' | 'already_decided'
  state: string
  status: Record<string, unknown>
  issuedAt: string
}>

/** Every relay command runs on the machine as this in-process principal. */
const RELAY_PRINCIPAL_ID = 'svc_pi-relay'
const CONTRACT_VERSION = Object.freeze({ major: 4, minor: 0 })
/** The child-target read that names a child's remote owner, as Adea reads it. */
const CHILD_TARGET_CONTRACT_VERSION = Object.freeze({ major: 4, minor: 0 })
const LEAD = '/v3/pi-durable/lead-dispatches'
const INTENT_PATH = '/v1/relay/lead-intents'
/**
 * The `context` of a `lead-context/v1` whose turn is the first message of a person's own chat with one
 * agent. The Pi host reads a blank context as none; a machine that runs such chats in Pi Roam learns
 * from it that it may take this one.
 */
export const RELAY_FIRST_DIRECT_MESSAGE = '\n'
/** A queued prepare needs at least this long before the intent expires to be worth keeping. */
const QUEUED_PREPARE_MIN_MS = 60_000

/**
 * Refuses, before anything is sent, an intent past the protocol's age window: one whose
 * `expiresAt` has passed (`RELAY_INTENT_EXPIRED`, which a machine also answers, as 410), or one
 * that lies further ahead than any sender gives an intent, `MAX_RELAY_INTENT_LIFETIME_MS`
 * (`RELAY_INTENT_INVALID`). The window is the protocol's own `relayIntentWindow`; a sender checks
 * its own intents with no clock skew (CP's rule), so the machine, which allows the skew, never
 * sees an intent this session already holds to be expired.
 */
export function assertRelayIntentLive(intent: Pick<RelayLeadIntent, 'expiresAt'>, nowMs: number) {
  const window = relayIntentWindow({ expiresAt: intent.expiresAt, now: new Date(nowMs), skewMs: 0 })
  if (window === 'expired') throw new RelayLeadError('RELAY_INTENT_EXPIRED', 0)
  if (window === 'invalid') throw new RelayLeadError('RELAY_INTENT_INVALID', 0)
}

/** A refusal for the intent's age, from this session's own check or from the machine. */
export function isRelayIntentExpired(error: unknown): boolean {
  return (
    error instanceof RelayLeadError &&
    (error.code === 'RELAY_INTENT_EXPIRED' || error.status === 410)
  )
}
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const CODE = /^[A-Z][A-Z0-9_]{2,63}$/
const LEAD_TURN_EVENTS_CONTRACT_VERSION = 1
const LEAD_TURN_EVENTS_WAIT_MAX_MS = 8_000
const LEAD_TURN_EVENTS_LIMIT_MAX = 256
const SEAL_BASE64URL = /^[A-Za-z0-9_-]+$/
const QUESTION_REQUEST_ID = /^pi-question:[0-9a-f]{32}$/
const CHILD_MESSAGE_REQUEST_ID = /^pi-child-message:[0-9a-f]{32}$/
const LEAD_MESSAGE_REQUEST_ID = /^pi-lead-message:[0-9a-f]{32}$/
/** The longest follow-up a person can steer into a running lead turn, in characters. */
export const LEAD_MESSAGE_MAX_CHARS = 8192
const DELEGATION_ID = /^dlg_[0-9A-HJKMNP-TV-Z]{26}$/
/** The longest reply a person can send a running child, in characters. */
export const LEAD_CHILD_MESSAGE_MAX_CHARS = 8192
const QUESTION_ANSWER_SCHEMA_VERSION = 'pi-lead-question-answer/v1'
const QUESTION_OUTCOMES = new Set(['answered', 'already_answered', 'expired'])
const APPROVAL_ANSWER_SCHEMA_VERSION = 'pi-lead-approval-answer/v1'
const APPROVAL_ID = /^int_[0-9A-HJKMNP-TV-Z]{26}$/
const EFFECT_DIGEST = /^sha256:[0-9a-f]{64}$/
const DISPATCH_ID = /^dispatch_[0-9a-f]{32}$/
const CHILD_STATES = new Set([
  'requested',
  'dispatched',
  'running',
  'awaiting_input',
  'completed',
  'failed',
  'cancelled',
  'manual_intervention',
])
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

/** The machine and workspace a session's Control Plane envelopes go to. */
export type RelayControlOptions = Readonly<{
  /** A device call from `createRelayDeviceCall`, bound to the machine that serves the workspace. */
  call: ReturnType<typeof createRelayDeviceCall>
  /**
   * The same machine's queued call, which keeps a command while the machine is offline and finds it
   * again after a reload. Without it, an offline machine refuses the turn.
   */
  queued?: ReturnType<typeof createRelayQueuedDeviceCall>
  /** The Control Plane workspace the machine serves. */
  workspaceId: string
  now?: () => number
  /**
   * The revision of the keyring this session last sealed under, if the caller tracks it. The
   * machine's `GET /v1/device` read is kept until it changes; without it, for the client's life.
   */
  keyringRevision?: () => number | undefined
}>

/** What a machine accepts beyond the base relay protocol, as its `GET /v1/device` reports it. */
export type RelayDeviceFeatures = Readonly<{
  /** A `pi-lead-intent/v1` intent may carry `conversationProjectId`. */
  leadIntentConversationProject: boolean
  /**
   * A `pi-lead-intent/v1` intent may carry `conversationRef` and `sealedContext`: the turn runs in
   * its conversation's own durable session on the host, with the agent's instructions.
   */
  leadIntentConversationSession: boolean
  leadIntentExternalMessaging?: boolean
  /** An answer about a turn's jobs can carry their titles sealed (`sealTitles`). */
  leadJobTitles?: boolean
}>

/** A machine's answer to `GET /v1/device`, inside a sealed envelope. */
export type RelayDeviceInfo = Readonly<{
  deviceId: string
  workspaceId: string
  keyringRevision: number
  features: RelayDeviceFeatures
}>

/**
 * The features in a `GET /v1/device` answer. Only a flag that is exactly `true` counts: an absent
 * or malformed `features`, or flag, reads as unsupported, as every host before them answered.
 */
export function relayDeviceFeatures(body: unknown): RelayDeviceFeatures {
  const features = isRecord(body) ? body.features : undefined
  return {
    leadIntentConversationProject:
      isRecord(features) && features.leadIntentConversationProject === true,
    leadIntentConversationSession:
      isRecord(features) && features.leadIntentConversationSession === true,
    ...(isRecord(features) && features.leadIntentExternalMessaging === true
      ? { leadIntentExternalMessaging: true }
      : {}),
    ...(isRecord(features) && features.leadJobTitles === true ? { leadJobTitles: true } : {}),
  }
}

/** Reads a `GET /v1/device` answer; one without its device, workspace and revision is refused. */
export function relayDeviceInfo(body: unknown): RelayDeviceInfo {
  if (
    !isRecord(body) ||
    typeof body.deviceId !== 'string' ||
    typeof body.workspaceId !== 'string' ||
    !Number.isSafeInteger(body.keyringRevision)
  )
    throw new RelayLeadError('RELAY_LEAD_RESPONSE_INVALID', 0)
  return {
    deviceId: body.deviceId,
    workspaceId: body.workspaceId,
    keyringRevision: body.keyringRevision as number,
    features: relayDeviceFeatures(body),
  }
}

/** The shape the Pi host accepts for `conversationProjectId`. */
const CONVERSATION_PROJECT_ID = /^[A-Za-z0-9._:-]{1,128}$/
/** How many intents' delivery decisions a lead client remembers. */
const INTENT_DECISIONS_KEPT = 256

/** The conversation project as the host would take it, or null when there is none to send. */
const sendableProject = (conversationProjectId: string | undefined) =>
  conversationProjectId !== undefined && CONVERSATION_PROJECT_ID.test(conversationProjectId)
    ? conversationProjectId
    : null

/** The shape the Pi host accepts for `conversationRef`. */
const CONVERSATION_REF = /^conv_[a-f0-9]{64}$/
const sendableConversation = (conversationRef: string | undefined) =>
  conversationRef !== undefined && CONVERSATION_REF.test(conversationRef) ? conversationRef : null

/**
 * What a session adds to an intent on delivery, beside the intent Adea handed it: the conversation's
 * project and the conversation's session reference, each only for a machine that advertises it, and
 * with the session reference the turn's `lead-context` sealed here, when the session composed one.
 */
type IntentExtras = Readonly<{
  project: string | null
  conversation: string | null
  context: Seal | null
}>
const NO_EXTRAS: IntentExtras = { project: null, conversation: null, context: null }
const sameExtras = (left: IntentExtras, right: IntentExtras) =>
  left.project === right.project &&
  left.conversation === right.conversation &&
  left.context === right.context

/** What Adea hands beside an intent for the session to add on delivery. */
export type RelayIntentBeside = Readonly<{
  conversationProjectId?: string
  conversationRef?: string
  /**
   * The turn's `lead-context/v1` JSON, composed by this session from what its person may read (a
   * group's recent messages, for example). Adea never sees it: it is sealed here under the content
   * field `lead-context`, for the prompt's message, and goes to the machine only with
   * `conversationRef`. Asked for once per intent; a failure or nothing leaves the context out.
   */
  leadContext?: () => Promise<string | undefined>
}>

/** The prompt message an intent's `messageRef` names, the id its sealed fields are bound to. */
const promptMessageId = (intent: RelayLeadIntent) =>
  typeof intent.messageRef === 'string' && intent.messageRef.startsWith('message:')
    ? intent.messageRef.slice('message:'.length)
    : null

/**
 * The intent as it goes to the machine: with these extras, or without. A `conversationRef` the
 * intent already carries (a machine's own Adea decided it) is the intent's own and stays.
 */
function shaped(intent: RelayLeadIntent, extras: IntentExtras) {
  const { conversationProjectId: _ignored, ...rest } = intent
  return {
    ...rest,
    ...(extras.project === null ? {} : { conversationProjectId: extras.project }),
    ...(extras.conversation === null || rest.conversationRef !== undefined
      ? {}
      : { conversationRef: extras.conversation }),
    ...(extras.context === null ||
    extras.conversation === null ||
    rest.conversationRef !== undefined ||
    rest.sealedContext !== undefined
      ? {}
      : { sealedContext: extras.context }),
  }
}

/** One Control Plane envelope, ready to seal: what the machine must echo in its answer. */
type ControlRequest = Readonly<{
  path: string
  operation: string
  body: Record<string, unknown>
  requestId?: string
  traceId: string
}>

/** Checks the machine's answer to one envelope, and keeps its attestation for Adea. */
function controlAnswer(request: ControlRequest, reply: RelayDeviceAnswer): RelayLeadResult {
  // An answer about one child names it, so Adea can hold several children's answers at once.
  const subject = isRecord(request.body)
    ? (request.body.parameters ?? request.body.payload)
    : undefined
  const delegationId = isRecord(subject) ? subject.delegationId : undefined
  const answer = {
    operation: request.operation,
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
    (request.requestId !== undefined &&
      (reply.body.requestId !== request.requestId ||
        !isRecord(reply.body.correlation) ||
        reply.body.correlation.traceId !== request.traceId ||
        !isRecord(reply.body.data)))
  )
    throw new RelayLeadError('RELAY_LEAD_RESPONSE_INVALID', reply.status)
  return {
    data: (request.requestId === undefined ? reply.body : reply.body.data) as Record<
      string,
      unknown
    >,
    answer,
  }
}

/**
 * Control Plane read and command envelopes, run on the machine as the relay principal and sealed
 * by the device call. Each answer must echo its request id and trace, and keeps its attestation.
 */
export function relayControlCalls(options: RelayControlOptions) {
  const now = options.now ?? Date.now
  const traceId = opaqueId('trc', now())

  // `urgent`: something a person did waits for it, so no read it needs is held back.
  async function send(request: ControlRequest, urgent?: boolean) {
    const { path, body } = request
    const reply = await options.call({ method: 'POST', path, body, ...(urgent ? { urgent } : {}) })
    return controlAnswer(request, reply)
  }

  const post = (path: string, operation: string, body: Record<string, unknown>) =>
    send({ path, operation, body, traceId }, true)

  function readRequest(
    path: string,
    operation: string,
    parameters: Record<string, unknown>,
    contractVersion: Readonly<{ major: number; minor: number }> = CONTRACT_VERSION
  ): ControlRequest {
    const at = now()
    const requestId = opaqueId('req', at)
    return {
      path,
      operation,
      requestId,
      traceId,
      body: {
        caller: { servicePrincipalId: RELAY_PRINCIPAL_ID },
        contractVersion,
        correlation: { traceId },
        operation,
        parameters,
        requestId,
        requestedAt: new Date(at).toISOString(),
        workspaceId: options.workspaceId,
      },
    }
  }

  async function commandRequest(
    path: string,
    operation: string,
    payload: Record<string, unknown>,
    idempotencyKey: string,
    issuedAt?: string,
    /** A retry's command id, the same as its first attempt's; fresh when absent. */
    commandId?: string
  ): Promise<ControlRequest> {
    const at = now()
    const requestId = opaqueId('req', at)
    return {
      path,
      operation,
      requestId,
      traceId,
      body: {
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
    }
  }

  const read = (...input: Parameters<typeof readRequest>) => send(readRequest(...input))
  const urgentRead = (...input: Parameters<typeof readRequest>) => send(readRequest(...input), true)
  const command = async (...input: Parameters<typeof commandRequest>) =>
    send(await commandRequest(...input), true)

  return { post, read, urgentRead, command, commandRequest, readRequest, send }
}

/** A prepare that waits for its offline machine, or that the machine already answered. */
export type RelayQueuedPrepare =
  | Readonly<{
      state: 'answered'
      /** When the machine answered, from its signed result. */
      answeredAt: string
      /** The machine's answer, checked: its data, or its signed refusal thrown. */
      result: () => Promise<RelayLeadResult>
    }>
  | Readonly<{ state: 'queued'; expiresAt: string }>

/** The tags a turn's queued handover is kept under in this browser. */
const intentTag = (intentId: string) => `lead-intent:${intentId}`
const prepareTag = (intentId: string) => `lead-prepare:${intentId}`

/** The context kept, wrapped, with a queued envelope, so its answer is checked after a reload. */
function keptContext(request: ControlRequest): Record<string, unknown> {
  return {
    path: request.path,
    operation: request.operation,
    traceId: request.traceId,
    ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
  }
}

function keptRequest(context: Record<string, unknown>): ControlRequest {
  if (
    typeof context.path !== 'string' ||
    typeof context.operation !== 'string' ||
    typeof context.traceId !== 'string' ||
    (context.requestId !== undefined && typeof context.requestId !== 'string')
  )
    throw new RelayLeadError('RELAY_LEAD_RESPONSE_INVALID', 0)
  return {
    path: context.path,
    operation: context.operation,
    traceId: context.traceId,
    body: {},
    ...(context.requestId === undefined ? {} : { requestId: context.requestId as string }),
  }
}

/** A queued command's state as a turn reads it; an expired one is a refusal by code. */
async function collected(
  waiting: NonNullable<
    Awaited<ReturnType<ReturnType<typeof createRelayQueuedDeviceCall>['resume']>>
  >
): Promise<RelayQueuedPrepare> {
  let answer: Awaited<ReturnType<typeof waiting.collect>>
  try {
    answer = await waiting.collect()
  } catch (error) {
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : ''
    throw new RelayLeadError(CODE.test(code) ? code : 'RELAY_UNAVAILABLE', 0)
  }
  if (!answer) return { state: 'queued', expiresAt: waiting.expiresAt }
  const request = keptRequest(answer.context)
  return {
    state: 'answered',
    answeredAt: answer.answeredAt,
    result: async () => controlAnswer(request, answer),
  }
}

const exactlyKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).toSorted().join() === keys.toSorted().join()

/** An event kind, safe to name in a diagnostic. */
const KIND = /^[a-z][a-z_.]{0,63}$/

const refuse = (reason: string): never => {
  throw new LeadTurnEventsError(reason)
}

type SealedEventsScope = Readonly<{
  /** The page's own id key and the value the request named. */
  idKey: 'dispatchId' | 'runtimeSessionId'
  id: string
  /** The seal's field, bound to the first seq the page covers. */
  field: string
  runtimeSessionId: string
  messageId: string
  afterSeq: number
  limit?: number
}>

/** Opens and checks one sealed events page; any departure from the contract refuses it whole. */
async function openSealedEventsPage(
  data: unknown,
  scope: SealedEventsScope,
  content: Pick<RelayLeadContent, 'openField'>
): Promise<Readonly<{ events: readonly RuntimeEvent[]; nextSeq: number; complete: boolean }>> {
  if (!isRecord(data)) return refuse('page')
  if (!exactlyKeys(data, ['complete', 'contractVersion', scope.idKey, 'events', 'nextSeq']))
    refuse('page keys')
  if (data.contractVersion !== LEAD_TURN_EVENTS_CONTRACT_VERSION) refuse('contractVersion')
  if (data[scope.idKey] !== scope.id) refuse(scope.idKey)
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
  const firstSeq = scope.afterSeq + 1
  let plaintext: string
  try {
    plaintext = await content.openField(scope.messageId, scope.field, {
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
  if (list.length > (scope.limit ?? LEAD_TURN_EVENTS_LIMIT_MAX)) refuse('events limit')
  const events = list.map((value: unknown, index) => {
    let event: RuntimeEvent
    try {
      // The relay authenticated the machine; each event still meets every kind's own contract.
      const source = (isRecord(value) ? value.source : undefined) as RuntimeEvent['source']
      event = decodeRuntimeEvent(value, { source })
    } catch (error) {
      // The kind says whether an approval is what could not be read.
      const kind = isRecord(value) && KIND.test(String(value.kind)) ? ` (${value.kind})` : ''
      return refuse(`event ${index}${kind}: ${error instanceof Error ? error.message : 'invalid'}`)
    }
    if (event.runtimeSessionId !== scope.runtimeSessionId)
      refuse(`event ${index}: runtimeSessionId`)
    if (event.generation !== 1) refuse(`event ${index}: generation`)
    if (event.seq !== String(firstSeq + index)) refuse(`event ${index}: seq`)
    return event
  })
  if (data.nextSeq !== scope.afterSeq + events.length) refuse('nextSeq')
  return {
    events: Object.freeze(events),
    nextSeq: data.nextSeq as number,
    complete: data.complete as boolean,
  }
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
  // The seal is bound to the first seq the page covers, so a page cannot be replayed at another.
  const page = await openSealedEventsPage(
    data,
    {
      idKey: 'dispatchId',
      id: request.dispatchId,
      field: `events:${request.afterSeq + 1}`,
      runtimeSessionId: `pi-lead:${request.dispatchId}`,
      messageId: request.messageId,
      afterSeq: request.afterSeq,
      ...(request.limit === undefined ? {} : { limit: request.limit }),
    },
    content
  )
  return Object.freeze({
    contractVersion: LEAD_TURN_EVENTS_CONTRACT_VERSION,
    dispatchId: request.dispatchId,
    ...page,
  })
}

/**
 * Opens and checks one page of a session's own events (a child job's run). The machine seals it
 * under the lead turn's prompt message, bound to the session and the first seq it covers.
 */
export async function openLeadSessionEventsPage(
  data: unknown,
  request: LeadSessionEventsRequest,
  content: Pick<RelayLeadContent, 'openField'>
): Promise<LeadSessionEventsPage> {
  const page = await openSealedEventsPage(
    data,
    {
      idKey: 'runtimeSessionId',
      id: request.runtimeSessionId,
      field: `session-events:${request.runtimeSessionId}:${request.afterSeq + 1}`,
      runtimeSessionId: request.runtimeSessionId,
      messageId: request.messageId,
      afterSeq: request.afterSeq,
      ...(request.limit === undefined ? {} : { limit: request.limit }),
    },
    content
  )
  return Object.freeze({
    contractVersion: LEAD_TURN_EVENTS_CONTRACT_VERSION,
    runtimeSessionId: request.runtimeSessionId,
    ...page,
  })
}

/** A fresh child message request id: `pi-child-message:` and 32 random hex digits. */
export function newLeadChildMessageRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return `pi-child-message:${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

/**
 * The follow-up request id for one sent message: `pi-lead-message:` and 32 hex digits of a SHA-256
 * of the message's own idempotency key, so a retry of the same send steers the same message.
 */
export async function leadMessageRequestIdFor(idempotencyKey: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(`lead-message:${idempotencyKey}`)
    )
  )
  return `pi-lead-message:${[...digest.subarray(0, 16)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

const invalid = (): never => {
  throw new RelayLeadError('RELAY_LEAD_RESPONSE_INVALID', 0)
}

/** Decodes the machine's account of a follow-up to a lead turn; anything else is refused. */
export function decodeLeadMessageResult(
  data: unknown,
  request: Pick<LeadMessageRequest, 'dispatchId' | 'requestId'>
): LeadMessageResult {
  if (!isRecord(data) || data.dispatchId !== request.dispatchId) return invalid()
  if (data.requestId !== request.requestId) invalid()
  if (data.outcome !== 'delivered' && data.outcome !== 'already_delivered') invalid()
  return Object.freeze({
    outcome: data.outcome as LeadMessageResult['outcome'],
    requestId: request.requestId,
  })
}

/** Decodes the machine's account of a reply to a child; anything else is refused. */
export function decodeLeadChildMessageResult(
  data: unknown,
  request: Pick<LeadChildMessageRequest, 'dispatchId' | 'delegationId' | 'requestId'>
): LeadChildMessageResult {
  if (!isRecord(data) || data.dispatchId !== request.dispatchId) return invalid()
  if (data.requestId !== request.requestId) invalid()
  if (data.outcome !== 'delivered' && data.outcome !== 'already_delivered') invalid()
  const child = data.child
  if (!isRecord(child) || child.delegationId !== request.delegationId) return invalid()
  if (typeof child.state !== 'string' || !CHILD_STATES.has(child.state)) invalid()
  return Object.freeze({
    outcome: data.outcome as LeadChildMessageResult['outcome'],
    requestId: request.requestId,
    child: Object.freeze({ delegationId: request.delegationId, state: child.state as string }),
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
const OPTIONAL_LEAD_ANSWER_KEYS = [
  'requestedTarget',
  'observedTarget',
  'conversationProjectId',
  'conversationRef',
] as const

function validateLeadAnswerMetadata(
  data: Record<string, unknown>,
  rejectMetadata: (reason: string) => never
): void {
  for (const key of ['requestedTarget', 'observedTarget'])
    if (key in data && !isRecord(data[key])) rejectMetadata(key)
  for (const [key, format] of [
    ['conversationProjectId', CONVERSATION_PROJECT_ID],
    ['conversationRef', CONVERSATION_REF],
  ] as const) {
    const value = data[key]
    if (key in data && (typeof value !== 'string' || !format.test(value))) rejectMetadata(key)
  }
}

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
  const optional = OPTIONAL_LEAD_ANSWER_KEYS.filter((key) => key in data)
  if (!exactlyKeys(data, [...QUESTION_ANSWER_KEYS, ...optional])) invalidAnswerResult('keys')
  if (data.schemaVersion !== 'pi-lead-dispatch/v1') invalidAnswerResult('schemaVersion')
  if (data.questionSchemaVersion !== QUESTION_ANSWER_SCHEMA_VERSION)
    invalidAnswerResult('questionSchemaVersion')
  if (data.dispatchId !== request.dispatchId) invalidAnswerResult('dispatchId')
  if (data.requestId !== request.requestId) invalidAnswerResult('requestId')
  for (const key of ['intentId', 'executionId', 'attemptId', 'runtimeSessionId', 'requestEventId'])
    if (typeof data[key] !== 'string' || !data[key]) invalidAnswerResult(key)
  validateLeadAnswerMetadata(data, invalidAnswerResult)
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

const APPROVAL_ANSWER_KEYS = [
  ...RECEIPT_KEYS,
  'approvalSchemaVersion',
  'approvalId',
  'decisionId',
  'requestEventId',
  'decision',
  'outcome',
  'state',
  'status',
]

const invalidApprovalResult = (reason: string): never => {
  throw new LeadApprovalAnswerError('LEAD_APPROVAL_ANSWER_RESPONSE_INVALID', 0, undefined, reason)
}

/** Decodes the machine's account of a decision; it must be the decision this session sent. */
export function decodeLeadApprovalAnswerResult(
  data: unknown,
  request: Pick<LeadApprovalAnswerRequest, 'dispatchId' | 'approvalId' | 'decision'> & {
    decisionId: string
  },
  issuedAt: string
): LeadApprovalAnswerResult {
  if (!isRecord(data)) return invalidApprovalResult('data')
  const optional = OPTIONAL_LEAD_ANSWER_KEYS.filter((key) => key in data)
  if (!exactlyKeys(data, [...APPROVAL_ANSWER_KEYS, ...optional])) invalidApprovalResult('keys')
  if (data.schemaVersion !== 'pi-lead-dispatch/v1') invalidApprovalResult('schemaVersion')
  if (data.approvalSchemaVersion !== APPROVAL_ANSWER_SCHEMA_VERSION)
    invalidApprovalResult('approvalSchemaVersion')
  if (data.dispatchId !== request.dispatchId) invalidApprovalResult('dispatchId')
  if (data.approvalId !== request.approvalId) invalidApprovalResult('approvalId')
  if (data.decisionId !== request.decisionId) invalidApprovalResult('decisionId')
  if (data.decision !== request.decision) invalidApprovalResult('decision')
  for (const key of ['intentId', 'executionId', 'attemptId', 'runtimeSessionId', 'requestEventId'])
    if (typeof data[key] !== 'string' || !data[key]) invalidApprovalResult(key)
  validateLeadAnswerMetadata(data, invalidApprovalResult)
  if (data.outcome !== 'decided' && data.outcome !== 'already_decided')
    invalidApprovalResult('outcome')
  if (typeof data.state !== 'string' || !EXECUTION_STATES.has(data.state))
    invalidApprovalResult('state')
  if (
    !isRecord(data.status) ||
    typeof data.status.state !== 'string' ||
    !EXECUTION_STATES.has(data.status.state)
  )
    invalidApprovalResult('status')
  return Object.freeze({ ...(data as Omit<LeadApprovalAnswerResult, 'issuedAt'>), issuedAt })
}

/** A fresh decision id: one per decision this session makes. */
function newDecisionId(): string {
  return `pi-decision:${Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('')}`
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
  const { post, read, urgentRead, command, commandRequest, readRequest, send } =
    relayControlCalls(options)
  const now = options.now ?? Date.now
  /** Each approval's unsettled decision, so a retry repeats the same command and decision id. */
  const approvalAttempts = new Map<
    string,
    Readonly<{ issuedAt: string; payload: Record<string, unknown> }>
  >()
  /** Each reply's unsettled attempt, so a retry is the very command its first attempt sent. */
  const messageAttempts = new Map<
    string,
    Readonly<{
      issuedAt: string
      messageId: string
      text: string
      payload: Record<string, unknown>
    }>
  >()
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
  const prepareCommand = (intentId: string, issuedAt?: string) =>
    command(
      `${LEAD}/prepare`,
      'pi-durable.lead.prepare',
      { intentId },
      `lead-prepare:${intentId}`,
      issuedAt
    )

  /** The machine's `GET /v1/device` read, kept with the keyring revision it was read under. */
  let deviceRead: { revision: number | undefined; info: Promise<RelayDeviceInfo> } | undefined
  function device(): Promise<RelayDeviceInfo> {
    const revision = options.keyringRevision?.()
    if (deviceRead && deviceRead.revision === revision) return deviceRead.info
    const readDevice = async () => {
      const reply = await options.call({ method: 'GET', path: '/v1/device', urgent: true })
      const { data } = controlAnswer(
        { path: '/v1/device', operation: 'relay.device', body: {}, traceId: '' },
        reply
      )
      const info = relayDeviceInfo(data)
      // The read itself may have sealed under a newer keyring; keep it under that one.
      entry.revision = options.keyringRevision?.()
      return info
    }
    const entry: NonNullable<typeof deviceRead> = { revision, info: readDevice() }
    deviceRead = entry
    // A failed read is never kept: the next delivery asks again.
    entry.info.catch(() => {
      if (deviceRead === entry) deviceRead = undefined
    })
    return entry.info
  }

  /**
   * The extras each intent was first sent with. A repeated delivery sends the same shape, since the
   * machine refuses a changed intent.
   */
  const intentDecisions = new Map<string, IntentExtras>()
  function decided(intentId: string, extras: IntentExtras) {
    intentDecisions.delete(intentId)
    intentDecisions.set(intentId, extras)
    if (intentDecisions.size > INTENT_DECISIONS_KEPT)
      intentDecisions.delete(intentDecisions.keys().next().value!)
    return extras
  }
  /**
   * What the machine takes; a refused read, or none while it is offline, counts as nothing. A read
   * whose answer was lost says nothing, so it fails: the turn would run outside its conversation.
   */
  async function takes(mayRead: boolean): Promise<RelayDeviceFeatures> {
    const none = { leadIntentConversationProject: false, leadIntentConversationSession: false }
    if (!mayRead && !deviceRead) return none
    return device().then(
      (info) => info.features,
      (error: unknown) => {
        if (isRecord(error) && error.code === 'RELAY_UNAVAILABLE') throw error
        return none
      }
    )
  }
  /**
   * A call about a turn's jobs. A machine that cannot seal their titles is asked as before; when it
   * does not say whether it can, the call fails, so no title is relayed readable by mistake.
   */
  async function jobCall(request: ControlRequest, privateTitles: boolean, urgent?: boolean) {
    const seals = privateTitles && (await device()).features.leadJobTitles === true
    return send(
      seals ? { ...request, body: { ...request.body, sealTitles: true } } : request,
      urgent
    )
  }
  /** The extras the machine takes from what Adea handed beside the intent. */
  async function wantedExtras(
    intent: RelayLeadIntent,
    beside: RelayIntentBeside,
    mayRead: boolean
  ): Promise<IntentExtras> {
    const project = sendableProject(beside.conversationProjectId)
    const conversation = sendableConversation(beside.conversationRef)
    if (project === null && conversation === null) return NO_EXTRAS
    const features = await takes(mayRead)
    const sentConversation =
      conversation !== null && features.leadIntentConversationSession ? conversation : null
    return {
      project: project !== null && features.leadIntentConversationProject ? project : null,
      conversation: sentConversation,
      context:
        sentConversation === null || intent.conversationRef !== undefined
          ? null
          : await sealedLeadContext(intent, beside),
    }
  }
  /**
   * The session's `lead-context` for this intent, sealed for the machine, or null when there is
   * none, no content key here, or composing it failed: a turn never waits on its context.
   */
  async function sealedLeadContext(
    intent: RelayLeadIntent,
    beside: RelayIntentBeside
  ): Promise<Seal | null> {
    const messageId = promptMessageId(intent)
    if (!beside.leadContext || !options.content || !messageId || intent.sealedContext) return null
    try {
      const plaintext = await beside.leadContext()
      if (!plaintext) return null
      return await options.content.sealField(messageId, 'lead-context', plaintext)
    } catch {
      return null
    }
  }
  /**
   * The extras this intent goes to the machine with: the ones decided at its first delivery, or, the
   * first time, those the machine advertises it takes. `mayRead` false decides from a kept read
   * only, for a machine that is offline.
   */
  async function extrasFor(intent: RelayLeadIntent, beside: RelayIntentBeside, mayRead: boolean) {
    const kept = intentDecisions.get(intent.intentId)
    if (kept !== undefined) return kept
    return decided(intent.intentId, await wantedExtras(intent, beside, mayRead))
  }

  return {
    /** What the machine reports about itself, read once per keyring revision. */
    device,
    /**
     * Hands the machine this turn's intent, with the conversation's project when the machine
     * advertises it takes one. Repeating the same intent is accepted, and sends the same shape.
     */
    async deliverIntent(intent: RelayLeadIntent, beside: RelayIntentBeside = {}): Promise<void> {
      if (intent.workspaceId !== options.workspaceId)
        throw new RelayLeadError('RELAY_INTENT_INVALID', 0)
      assertRelayIntentLive(intent, now())
      const sent = await extrasFor(intent, beside, true)
      const deliver = async (extras: IntentExtras) => {
        const { data } = await post(INTENT_PATH, 'relay.lead-intent', {
          intent: shaped(intent, extras),
        })
        if (data.intentId !== intent.intentId)
          throw new RelayLeadError('RELAY_LEAD_RESPONSE_INVALID', 0)
      }
      try {
        await deliver(sent)
      } catch (error) {
        // The machine already holds this intent in the other shape, from a delivery this client
        // no longer remembers (a queued one before a reload): repeat that shape, never a new one.
        // Without extras, the other shape is the one a kept read of the machine advertises.
        const other = sameExtras(sent, NO_EXTRAS)
          ? await wantedExtras(intent, beside, false)
          : NO_EXTRAS
        if (
          !(error instanceof RelayLeadError) ||
          error.code !== 'RELAY_INTENT_CONFLICT' ||
          sameExtras(other, sent)
        )
          throw error
        await deliver(other)
        decided(intent.intentId, other)
      }
    },
    prepare: prepareCommand,
    /**
     * Hands an offline machine this turn's intent and its prepare as queued commands, sealed like
     * any other, in that order: the machine runs them when it reconnects, up to the intent's own
     * expiry. Both are kept in this browser, so the answer is still collected after a reload. The
     * intent keeps the shape its first delivery chose; never delivered, it carries the project only
     * when an earlier read of this machine advertised it.
     */
    async queuePrepare(
      intent: RelayLeadIntent,
      issuedAt: string,
      beside: RelayIntentBeside = {}
    ): Promise<RelayQueuedPrepare> {
      if (!options.queued) throw new RelayLeadError('RELAY_DEVICE_OFFLINE', 409)
      if (intent.workspaceId !== options.workspaceId)
        throw new RelayLeadError('RELAY_INTENT_INVALID', 0)
      assertRelayIntentLive(intent, now())
      const lifetimeMs = Date.parse(intent.expiresAt) - now()
      if (!(lifetimeMs > QUEUED_PREPARE_MIN_MS))
        throw new RelayLeadError('RELAY_DEVICE_OFFLINE', 409)
      const handover = {
        path: INTENT_PATH,
        operation: 'relay.lead-intent',
        traceId: '',
        body: {
          intent: shaped(intent, await extrasFor(intent, beside, false)),
        },
      }
      const delivered = await options.queued.call(
        { method: 'POST', path: INTENT_PATH, body: handover.body, urgent: true },
        { tag: intentTag(intent.intentId), context: keptContext(handover), lifetimeMs }
      )
      if (delivered.state === 'answered') {
        // The machine came back meanwhile: the turn prepares live.
        const { data } = controlAnswer(handover, delivered.answer)
        if (data.intentId !== intent.intentId)
          throw new RelayLeadError('RELAY_LEAD_RESPONSE_INVALID', 0)
        const result = await prepareCommand(intent.intentId, issuedAt)
        return {
          state: 'answered',
          answeredAt: new Date(now()).toISOString(),
          result: async () => result,
        }
      }
      const request = await commandRequest(
        `${LEAD}/prepare`,
        'pi-durable.lead.prepare',
        { intentId: intent.intentId },
        `lead-prepare:${intent.intentId}`,
        issuedAt
      )
      const prepared = await options.queued.call(
        { method: 'POST', path: request.path, body: request.body, urgent: true },
        { tag: prepareTag(intent.intentId), context: keptContext(request), lifetimeMs }
      )
      if (prepared.state === 'answered') {
        const result = controlAnswer(request, prepared.answer)
        return {
          state: 'answered',
          answeredAt: new Date(now()).toISOString(),
          result: async () => result,
        }
      }
      return { state: 'queued', expiresAt: prepared.expiresAt }
    },
    /** Whether this browser keeps a queued prepare for the turn, without asking anyone. */
    async preparing(intentId: string): Promise<boolean> {
      return Boolean(options.queued && (await options.queued.resume(prepareTag(intentId))))
    },
    /**
     * The machine's answer to a queued prepare, once it came back: null when none is kept. The
     * intent's handover is checked first; an expired command is refused as `RELAY_COMMAND_EXPIRED`.
     */
    async collectPrepare(intentId: string): Promise<RelayQueuedPrepare | null> {
      const prepare = options.queued && (await options.queued.resume(prepareTag(intentId)))
      if (!options.queued || !prepare) return null
      const handover = await options.queued.resume(intentTag(intentId))
      if (handover) {
        let delivered: RelayQueuedPrepare
        try {
          delivered = await collected(handover)
        } catch (error) {
          // Still kept, it was only not read this time: both go on waiting for the machine.
          if (!(await options.queued.resume(intentTag(intentId))))
            await prepare.withdraw().catch(() => false)
          throw error
        }
        if (delivered.state === 'queued') return { state: 'queued', expiresAt: prepare.expiresAt }
        const { data } = await delivered.result().catch(async (error: unknown) => {
          await prepare.withdraw().catch(() => false)
          throw error
        })
        if (data.intentId !== intentId) {
          await prepare.withdraw().catch(() => false)
          throw new RelayLeadError('RELAY_LEAD_RESPONSE_INVALID', 0)
        }
      }
      return collected(prepare)
    },
    lookup: (intentId: string) => read(`${LEAD}/lookup`, 'pi-durable.lead.lookup', { intentId }),
    funding: (selection: {
      executionId: string
      attemptId: string
      selectionRef: string
      selectionRevision: number
    }) =>
      urgentRead(
        '/v1/model-connections/selection/funding/get',
        'model-selection.funding.get',
        selection
      ),
    /** Starts the prepared turn; a turn with a hand-off target asks for it (`requestedTarget`). */
    dispatch: (
      intentId: string,
      preparationRef: string,
      issuedAt?: string,
      requestedTarget?: RelayLeadRequestedTarget
    ) =>
      command(
        `${LEAD}/dispatch`,
        'pi-durable.lead.dispatch',
        {
          intentId,
          preparationRef,
          ...(requestedTarget
            ? {
                requestedTarget: {
                  sessionId: requestedTarget.sessionId,
                  taskId: requestedTarget.taskId,
                  generation: requestedTarget.generation,
                },
              }
            : {}),
        },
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
     * One page of a session's own runtime events (a child job's run) after `afterSeq`, sealed by
     * the machine under the lead turn's prompt message and opened here.
     */
    async sessionEvents(request: LeadSessionEventsRequest): Promise<LeadSessionEventsPage> {
      if (
        typeof request.runtimeSessionId !== 'string' ||
        !/^(?:pi-lead:dispatch_[a-f0-9]{32}|ses_[0-9A-HJKMNP-TV-Z]{26})$/.test(
          request.runtimeSessionId
        ) ||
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
      const { data } = await read(`${LEAD}/session-events`, 'pi-durable.lead.session-events', {
        runtimeSessionId: request.runtimeSessionId,
        messageId: request.messageId,
        afterSeq: request.afterSeq,
        waitMs: request.waitMs,
        ...(request.limit === undefined ? {} : { limit: request.limit }),
      })
      return openLeadSessionEventsPage(data, request, options.content)
    },
    /**
     * Sends a person's reply to one running child job, sealed for the machine under the lead
     * turn's prompt message. The machine opens it only for the person who started the turn and
     * steers it into the child's run; a child that is not running refuses with
     * `PI_CHILD_NOT_RUNNING`. A retry of the same request id is the same message.
     */
    async messageChild(request: LeadChildMessageRequest): Promise<LeadChildMessageResult> {
      const text = typeof request.text === 'string' ? request.text.trim() : ''
      if (
        !DISPATCH_ID.test(String(request.dispatchId)) ||
        !DELEGATION_ID.test(String(request.delegationId)) ||
        typeof request.messageId !== 'string' ||
        !request.messageId ||
        !CHILD_MESSAGE_REQUEST_ID.test(String(request.requestId)) ||
        !text ||
        text.length > LEAD_CHILD_MESSAGE_MAX_CHARS
      )
        throw new RelayLeadError('LEAD_CHILD_MESSAGE_REQUEST_INVALID', 0)
      if (!options.content) throw new RelayLeadError('RELAY_CONTENT_KEY_UNAVAILABLE', 0)
      const { dispatchId, delegationId, messageId, requestId } = request
      const idempotencyKey = `lead-child-message:${dispatchId}:${requestId}`
      const kept = messageAttempts.get(idempotencyKey)
      const same = kept?.messageId === messageId && kept.text === text
      const issuedAt = same ? kept.issuedAt : new Date(now()).toISOString()
      const payload = same
        ? kept.payload
        : {
            dispatchId,
            delegationId,
            messageId,
            requestId,
            sealedText: await options.content.sealField(
              messageId,
              `child-message:${requestId}`,
              text
            ),
          }
      messageAttempts.delete(idempotencyKey)
      messageAttempts.set(idempotencyKey, { issuedAt, messageId, text, payload })
      while (messageAttempts.size > QUESTION_ANSWER_RETRIES_KEPT)
        messageAttempts.delete(messageAttempts.keys().next().value!)
      const { data } = await command(
        `${LEAD}/child-message`,
        'pi-durable.lead.child-message',
        payload,
        idempotencyKey,
        issuedAt,
        await stableCommandId(idempotencyKey, issuedAt)
      )
      messageAttempts.delete(idempotencyKey)
      return decodeLeadChildMessageResult(data, request)
    },
    /**
     * Steers a person's follow-up into the lead turn's own run while it works, sealed for the
     * machine under the turn's prompt message. Only the person who started the turn may send one;
     * a run that is not in progress refuses with `PI_SESSION_NOT_RUNNING`, so a follow-up never
     * starts a run of its own. A retry of the same request id is the same message.
     */
    async messageLead(request: LeadMessageRequest): Promise<LeadMessageResult> {
      const text = typeof request.text === 'string' ? request.text.trim() : ''
      if (
        !DISPATCH_ID.test(String(request.dispatchId)) ||
        typeof request.messageId !== 'string' ||
        !request.messageId ||
        !LEAD_MESSAGE_REQUEST_ID.test(String(request.requestId)) ||
        !text ||
        text.length > LEAD_MESSAGE_MAX_CHARS
      )
        throw new RelayLeadError('LEAD_MESSAGE_REQUEST_INVALID', 0)
      if (!options.content) throw new RelayLeadError('RELAY_CONTENT_KEY_UNAVAILABLE', 0)
      const { dispatchId, messageId, requestId } = request
      const idempotencyKey = `lead-message:${dispatchId}:${requestId}`
      const kept = messageAttempts.get(idempotencyKey)
      const same = kept?.messageId === messageId && kept.text === text
      const issuedAt = same ? kept.issuedAt : new Date(now()).toISOString()
      const payload = same
        ? kept.payload
        : {
            dispatchId,
            messageId,
            requestId,
            sealedText: await options.content.sealField(
              messageId,
              `lead-message:${requestId}`,
              text
            ),
          }
      messageAttempts.delete(idempotencyKey)
      messageAttempts.set(idempotencyKey, { issuedAt, messageId, text, payload })
      while (messageAttempts.size > QUESTION_ANSWER_RETRIES_KEPT)
        messageAttempts.delete(messageAttempts.keys().next().value!)
      const { data } = await command(
        `${LEAD}/message`,
        'pi-durable.lead.message',
        payload,
        idempotencyKey,
        issuedAt,
        await stableCommandId(idempotencyKey, issuedAt)
      )
      messageAttempts.delete(idempotencyKey)
      return decodeLeadMessageResult(data, request)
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
    /**
     * Approves or denies the governed effect a turn waits on. The machine accepts it only from the
     * workspace owner's session it approved, adds who decided itself, binds the decision to the
     * approval and its effect digest, and refuses anything it cannot verify. Until the machine
     * settles an attempt, a retry of the same decision repeats it exactly.
     */
    async answerApproval(request: LeadApprovalAnswerRequest): Promise<LeadApprovalAnswerResult> {
      if (
        !DISPATCH_ID.test(String(request.dispatchId)) ||
        !APPROVAL_ID.test(String(request.approvalId)) ||
        !EFFECT_DIGEST.test(String(request.effectDigest)) ||
        (request.decision !== 'approve' && request.decision !== 'deny')
      )
        throw new LeadApprovalAnswerError('LEAD_APPROVAL_ANSWER_REQUEST_INVALID', 0)
      const { dispatchId, approvalId, effectDigest, decision } = request
      const idempotencyKey = `lead-approval-answer:${dispatchId}:${approvalId}`
      const kept = approvalAttempts.get(idempotencyKey)
      const same = kept?.payload.decision === decision && kept.payload.effectDigest === effectDigest
      const issuedAt = same ? kept.issuedAt : new Date(now()).toISOString()
      const payload = same
        ? kept.payload
        : { dispatchId, approvalId, effectDigest, decision, decisionId: newDecisionId() }
      approvalAttempts.delete(idempotencyKey)
      approvalAttempts.set(idempotencyKey, { issuedAt, payload })
      while (approvalAttempts.size > QUESTION_ANSWER_RETRIES_KEPT)
        approvalAttempts.delete(approvalAttempts.keys().next().value!)
      const { data } = await command(
        `${LEAD}/approvals/answer`,
        'pi-durable.lead.approval-answer',
        payload,
        idempotencyKey,
        issuedAt,
        await stableCommandId(idempotencyKey, issuedAt)
      ).catch((error: unknown) => {
        if (
          error instanceof RelayLeadError &&
          (leadApprovalAnswerErrorCodes as readonly string[]).includes(error.code)
        ) {
          approvalAttempts.delete(idempotencyKey)
          throw new LeadApprovalAnswerError(
            error.code as LeadApprovalAnswerErrorCode,
            error.status,
            error.answer
          )
        }
        throw error
      })
      approvalAttempts.delete(idempotencyKey)
      return decodeLeadApprovalAnswerResult(
        data,
        { dispatchId, approvalId, decision, decisionId: String(payload.decisionId) },
        issuedAt
      )
    },
    cancel: (dispatchId: string, issuedAt?: string) =>
      command(
        `${LEAD}/cancel`,
        'pi-durable.lead.cancel',
        { dispatchId },
        `lead-cancel:${dispatchId}`,
        issuedAt
      ),
    /**
     * With `privateTitles`, the answers about a turn's jobs carry their titles sealed in `jobTitles`
     * instead of readable, because the session relays the signed answer to Adea.
     */
    children: async (
      dispatchId: string,
      page: Record<string, unknown> = {},
      privateTitles = false
    ) =>
      jobCall(
        readRequest(`${LEAD}/children`, 'pi-durable.lead.children', { dispatchId, ...page }),
        privateTitles
      ),
    childTarget: async (dispatchId: string, delegationId: string, privateTitles = false) =>
      jobCall(
        readRequest(
          `${LEAD}/child-target`,
          'pi-durable.lead.child-target',
          { dispatchId, delegationId },
          CHILD_TARGET_CONTRACT_VERSION
        ),
        privateTitles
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
    childCancel: async (
      dispatchId: string,
      delegationId: string,
      issuedAt: string,
      privateTitles = false
    ) =>
      jobCall(
        await commandRequest(
          `${LEAD}/child-cancel`,
          'pi-durable.lead.child-cancel',
          { dispatchId, delegationId },
          `lead-child-cancel:${dispatchId}:${delegationId}:${Date.parse(issuedAt)}`,
          issuedAt
        ),
        privateTitles,
        true
      ),
  }
}
