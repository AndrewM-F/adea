// Records a lead turn's state on this machine from the Pi host's own signed answers. The hosted
// Adea does the same job for a signed-in session, and attests each answer first because it cannot
// trust the session that relays it. Here the answers come straight from the host this shell drives
// in-process, over the same sealed relay, so there is nothing to attest: the state is the host's
// word, read as the contract the host answers in.
import type { RelayLeadAnswer } from '@adea-ai/api-client/relay-lead'
import type { ApiLeadTurnStatus } from '@adea-ai/api-client'

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const STATES = new Set([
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

/** One decoded answer: the host's status and body. */
export type DecodedAnswer = Readonly<{ status: number; body: unknown; deviceId?: string }>

export function decodeAnswer(answer: RelayLeadAnswer): DecodedAnswer | undefined {
  try {
    const text = new TextDecoder().decode(Buffer.from(answer.plaintext, 'base64url'))
    const value = JSON.parse(text) as { status?: unknown; body?: unknown }
    if (typeof value.status !== 'number') return undefined
    const result = answer.result as { targetDeviceId?: unknown } | null
    return {
      status: value.status,
      body: value.body ?? null,
      ...(typeof result?.targetDeviceId === 'string' ? { deviceId: result.targetDeviceId } : {}),
    }
  } catch {
    return undefined
  }
}

const answerFor = (answers: readonly RelayLeadAnswer[], operation: string) => {
  const found = answers.find((candidate) => candidate.operation === operation)
  return found ? decodeAnswer(found) : undefined
}

/** The `data` of a successful answer, or the contract error of a refused one. */
function dataOf(answer: DecodedAnswer): Json | undefined {
  return answer.status >= 200 &&
    answer.status < 300 &&
    isRecord(answer.body) &&
    isRecord(answer.body.data)
    ? answer.body.data
    : undefined
}

function errorOf(answer: DecodedAnswer): Readonly<{ code?: string; reason?: string }> {
  const error = isRecord(answer.body) && isRecord(answer.body.error) ? answer.body.error : {}
  const details = isRecord(error.details) ? error.details : {}
  return {
    ...(typeof error.code === 'string' ? { code: error.code } : {}),
    ...(typeof details.reasonCode === 'string' ? { reason: details.reasonCode } : {}),
  }
}

const MODEL_NOT_READY = 'PI_LEAD_MODEL_NOT_READY'

/** A refusal read as the product's reason: the model is not ready, or the runtime is unavailable. */
function refused(status: ApiLeadTurnStatus, answer: DecodedAnswer): ApiLeadTurnStatus {
  const { code, reason } = errorOf(answer)
  if (code === MODEL_NOT_READY)
    return {
      ...status,
      availability: 'unavailable',
      reasonCode: 'MODEL_NOT_READY',
      ...(reason ? { readinessReason: reason } : {}),
    }
  return { ...status, availability: 'unavailable', reasonCode: 'RUNTIME_UNAVAILABLE' }
}

const available = (status: ApiLeadTurnStatus): ApiLeadTurnStatus => {
  const { reasonCode: _reason, readinessReason: _readiness, ...rest } = status
  return { ...rest, availability: 'available' }
}

/** What publishing a finished answer needs from the service: the sealed answer, to store. */
export type LeadAnswerSeal = Readonly<{ ckv: number; nonce: string; ciphertext: string }>

export type RecordEffects = Readonly<{
  now: () => string
  /** Stores the finished answer as a message in the turn's channel; returns its id. */
  publish(seal: LeadAnswerSeal): string
}>

type Step =
  | 'prepare'
  | 'dispatch'
  | 'status'
  | 'cancel'
  | 'progress'
  | 'children'
  | 'child-target'
  | 'child-publication'
  | 'child-cancel'

/**
 * The turn's next state from one step's answers. A step that gave no readable answer leaves the
 * state as it was, available, with no claim of progress.
 */
export function recordLeadStep(
  step: Step,
  current: ApiLeadTurnStatus,
  answers: readonly RelayLeadAnswer[],
  effects: RecordEffects
): ApiLeadTurnStatus {
  switch (step) {
    case 'prepare': {
      const answer = answerFor(answers, 'pi-durable.lead.prepare')
      if (!answer) return current
      const data = dataOf(answer)
      if (!data) return refused({ ...current, state: 'blocked' }, answer)
      if (
        typeof data.executionId !== 'string' ||
        typeof data.attemptId !== 'string' ||
        typeof data.selectionRef !== 'string' ||
        typeof data.preparationRef !== 'string' ||
        !Number.isSafeInteger(data.selectionRevision)
      )
        return {
          ...current,
          state: 'blocked',
          availability: 'unavailable',
          reasonCode: 'RUNTIME_RESPONSE_INVALID',
        }
      const expires = data.expiresAt ?? data.preparationExpiresAt
      return available({
        ...current,
        state: 'prepared',
        executionId: data.executionId,
        attemptId: data.attemptId,
        selectionRef: data.selectionRef,
        selectionRevision: data.selectionRevision as number,
        preparationRef: data.preparationRef,
        ...(typeof expires === 'string' ? { preparationExpiresAt: expires } : {}),
        ...(isRecord(data.childAllowance)
          ? { childAllowance: data.childAllowance as ApiLeadTurnStatus['childAllowance'] }
          : {}),
        ...(answer.deviceId ? { runtimeNodeRefId: answer.deviceId } : {}),
      } as ApiLeadTurnStatus)
    }
    case 'dispatch': {
      const answer = answerFor(answers, 'pi-durable.lead.dispatch')
      if (!answer) {
        // The funding check was refused before the turn started.
        const funding = answerFor(answers, 'model-selection.funding.get')
        return funding && !dataOf(funding)
          ? refused(current, funding)
          : { ...current, state: 'dispatch_pending' as const }
      }
      const data = dataOf(answer)
      if (!data) return refused(current, answer)
      if (typeof data.dispatchId !== 'string')
        return { ...current, availability: 'unavailable', reasonCode: 'RUNTIME_RESPONSE_INVALID' }
      return available({
        ...current,
        state: 'starting',
        dispatchId: data.dispatchId,
        ...(typeof data.runtimeSessionId === 'string'
          ? { runtimeSessionId: data.runtimeSessionId }
          : {}),
        observedAt: effects.now(),
      })
    }
    case 'status': {
      const lookup = answerFor(answers, 'pi-durable.lead.lookup')
      if (lookup && !current.dispatchId) {
        const receipt = dataOf(lookup)?.receipt
        if (isRecord(receipt) && typeof receipt.dispatchId === 'string')
          return available({
            ...current,
            state: 'starting',
            dispatchId: receipt.dispatchId,
            ...(typeof receipt.runtimeSessionId === 'string'
              ? { runtimeSessionId: receipt.runtimeSessionId }
              : {}),
          })
        return current
      }
      const answer = answerFor(answers, 'pi-durable.lead.status')
      if (!answer) return current
      const data = dataOf(answer)
      if (!data) return refused(current, answer)
      const observed = isRecord(data.status) ? data.status : data
      const state = STATES.has(observed.state as string)
        ? (observed.state as ApiLeadTurnStatus['state'])
        : 'unknown'
      let next: ApiLeadTurnStatus = available({ ...current, state, observedAt: effects.now() })
      const output =
        isRecord(observed.result) && isRecord(observed.result.output)
          ? observed.result.output
          : undefined
      const sealed = isRecord(output?.sealed) ? output.sealed : undefined
      if (
        state === 'completed' &&
        !current.publishedMessageId &&
        sealed &&
        typeof sealed.ckv === 'number' &&
        typeof sealed.nonce === 'string' &&
        typeof sealed.ciphertext === 'string'
      )
        next = {
          ...next,
          publishedMessageId: effects.publish({
            ckv: sealed.ckv,
            nonce: sealed.nonce,
            ciphertext: sealed.ciphertext,
          }),
        }
      return next
    }
    case 'cancel': {
      const answer = answerFor(answers, 'pi-durable.lead.cancel')
      if (!answer) return current
      const data = dataOf(answer)
      if (!data) return refused(current, answer)
      return available({
        ...current,
        state: 'cancelling',
        cancelRequestedAt: current.cancelRequestedAt ?? effects.now(),
      })
    }
    default:
      return current
  }
}

/** Progress events as the host reports them, projected to the product's few public fields. */
export function progressOf(answers: readonly RelayLeadAnswer[], afterSequence: number) {
  const answer = answerFor(answers, 'pi-durable.lead.progress')
  const data = answer ? dataOf(answer) : undefined
  if (!data || !Array.isArray(data.events)) return { events: [], nextSequence: afterSequence }
  let sequence = afterSequence
  const events: Json[] = []
  for (const event of data.events) {
    if (
      !isRecord(event) ||
      !Number.isSafeInteger(event.sequence) ||
      (event.sequence as number) <= sequence ||
      typeof event.occurredAt !== 'string' ||
      !['status', 'output', 'interaction', 'usage', 'artifact'].includes(event.type as string)
    )
      return { events: [], nextSequence: afterSequence }
    sequence = event.sequence as number
    events.push({
      sequence,
      occurredAt: event.occurredAt,
      type: event.type,
      ...(event.type === 'status' && isRecord(event.data) && STATES.has(event.data.state as string)
        ? { state: event.data.state }
        : {}),
    })
  }
  return { events, nextSequence: sequence }
}

/** One page of the turn's children as the host reports it, or the unavailable form. */
export function childrenOf(answers: readonly RelayLeadAnswer[]) {
  const answer = answerFor(answers, 'pi-durable.lead.children')
  const data = answer ? dataOf(answer) : undefined
  if (!data || !Array.isArray(data.children))
    return { availability: 'unavailable' as const, reasonCode: 'RUNTIME_UNAVAILABLE' as const }
  return {
    availability: 'available' as const,
    children: data.children as unknown[],
    totalChildren:
      typeof data.totalChildren === 'number' ? data.totalChildren : data.children.length,
    complete: data.complete !== false,
    ...(isRecord(data.next) ? { next: data.next } : {}),
  }
}
