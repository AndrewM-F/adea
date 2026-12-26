// Records a lead turn's state on this machine from the Pi host's own signed answers. The hosted
// Adea does the same job for a signed-in session, and attests each answer first because it cannot
// trust the session that relays it. Here the answers come straight from the host this shell drives
// in-process, over the same sealed relay, so there is nothing to attest: the state is the host's
// word, read as the contract the host answers in.
import type { RelayLeadAnswer } from '@adea-ai/api-client/relay-lead'
import type { ApiLeadTurnStatus } from '@adea-ai/api-client'
import { leadTurnFailureReason } from '@adea-ai/api-client/lead-turn-observation'
import { DEVICE_LEAD_UNSERVABLE_REFUSAL_CODES } from '../../../../../packages/types/src/device-lead-profile'
import { isRecord } from '../is-record'

type Json = Record<string, unknown>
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

/**
 * The Control Plane's fixed words for why the host left a run `unknown`. Only these cross to the
 * product, and only on an `unknown` status; anything else is dropped.
 */
const UNKNOWN_CAUSES = new Set([
  'sqlite_busy',
  'sqlite_error',
  'admission_changed',
  'clock_regressed',
  'provider_error',
  'model_unanswered',
  'aborted',
  'other',
])

/** One decoded answer: the host's status and body. */
type DecodedAnswer = Readonly<{ status: number; body: unknown; deviceId?: string }>

function decodeAnswer(answer: RelayLeadAnswer): DecodedAnswer | undefined {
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
/** The host refused the turn because its ceiling would take the workspace past the spend cap. */
const SPEND_CAP_REACHED = 'PI_LEAD_SPEND_CAP_REACHED'

/**
 * A refusal read as the product's reason: the model is not ready, the spend cap is reached, or the
 * runtime is unavailable.
 */
function refused(status: ApiLeadTurnStatus, answer: DecodedAnswer): ApiLeadTurnStatus {
  const { code, reason } = errorOf(answer)
  if (code === MODEL_NOT_READY)
    return {
      ...status,
      availability: 'unavailable',
      reasonCode: 'MODEL_NOT_READY',
      ...(reason ? { readinessReason: reason } : {}),
    }
  if (code === SPEND_CAP_REACHED)
    return { ...status, availability: 'unavailable', reasonCode: 'SPEND_CAP_REACHED' }
  return { ...status, availability: 'unavailable', reasonCode: 'RUNTIME_UNAVAILABLE' }
}

/** The host's code when it could not serve a lead read or command, whatever the cause. */
const LEAD_UNAVAILABLE = 'PI_LEAD_UNAVAILABLE'
/** Why a turn failed when its host can never serve it again (an upgrade changed what it runs). */
export const RUNTIME_CHANGED = 'RUNTIME_CHANGED' as const

/** The lead profile version a turn was prepared under, as its host disclosed it on prepare. */
export function preparedProfileVersion(status: ApiLeadTurnStatus): string | undefined {
  const allowance = status.childAllowance as unknown
  const profile = isRecord(allowance) && isRecord(allowance.profile) ? allowance.profile : undefined
  return typeof profile?.profileVersionId === 'string' ? profile.profileVersionId : undefined
}

/**
 * Whether one of a step's answers says the host can never serve this turn again. The host says so
 * by name (`DEVICE_LEAD_UNSERVABLE_REFUSAL_CODES`, as the code or its reason), or, since it maps the
 * cause to `PI_LEAD_UNAVAILABLE`, by refusing a turn prepared under another lead profile version
 * than the one it serves now: such a turn is fenced for good, so every read of it is refused. Any
 * other refusal, or `PI_LEAD_UNAVAILABLE` for a turn under the current profile, may pass.
 */
function isUnservable(
  current: ApiLeadTurnStatus,
  answers: readonly RelayLeadAnswer[],
  servedProfileVersion?: string
): boolean {
  const prepared = preparedProfileVersion(current)
  const fenced =
    servedProfileVersion !== undefined &&
    prepared !== undefined &&
    prepared !== servedProfileVersion
  return answers.some((candidate) => {
    const answer = decodeAnswer(candidate)
    if (!answer || dataOf(answer)) return false
    const { code, reason } = errorOf(answer)
    if (
      (code && DEVICE_LEAD_UNSERVABLE_REFUSAL_CODES.includes(code)) ||
      (reason && DEVICE_LEAD_UNSERVABLE_REFUSAL_CODES.includes(reason))
    )
      return true
    return fenced && code === LEAD_UNAVAILABLE
  })
}

/** A lead turn state no later answer changes. */
const SETTLED = new Set(['completed', 'failed', 'cancelled', 'timed_out'])

/**
 * The turn failed, with why, when one of the answers says its host can never serve it again;
 * undefined when none does, or the turn already settled. Nothing in a failed turn waits any more.
 */
export function unservableTurn(
  current: ApiLeadTurnStatus,
  answers: readonly RelayLeadAnswer[],
  effects: Pick<RecordEffects, 'now' | 'servedProfileVersion'>
): ApiLeadTurnStatus | undefined {
  if (SETTLED.has(current.state)) return undefined
  if (!isUnservable(current, answers, effects.servedProfileVersion)) return undefined
  const { readinessReason: _readiness, ...rest } = current
  return {
    ...rest,
    state: 'failed',
    availability: 'available',
    reasonCode: RUNTIME_CHANGED,
    observedAt: effects.now(),
  }
}

const available = (status: ApiLeadTurnStatus): ApiLeadTurnStatus => {
  const { reasonCode: _reason, readinessReason: _readiness, ...rest } = status
  return { ...rest, availability: 'available' }
}

/** What publishing a finished answer needs from the service: the sealed answer, to store. */
type LeadAnswerSeal = Readonly<{ ckv: number; nonce: string; ciphertext: string }>

export type RecordEffects = Readonly<{
  now: () => string
  /** The funding source the person asked to pay with; a preparation disclosing another is refused. */
  requestedFundingSource?: string
  /** Stores the finished answer as a message in the turn's channel; returns its id. */
  publish(seal: LeadAnswerSeal): string
  /**
   * The lead profile version the turn's host serves now, when this machine knows it (its own
   * host). A turn prepared under another version that the host refuses can never run again.
   */
  servedProfileVersion?: string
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
  // A turn its host can never serve again fails, whatever the step, and stays failed.
  if (current.state === 'failed' && current.reasonCode === RUNTIME_CHANGED) return current
  const failed = unservableTurn(current, answers, effects)
  if (failed) return failed
  switch (step) {
    case 'prepare': {
      // Another window started the turn first: preparing it again says nothing about how it runs.
      if (current.dispatchId) return current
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
      // The payer asked for is exact, as on the hosted record: nothing is prepared on another.
      const disclosed = isRecord(data.funding) ? data.funding.fundingSource : undefined
      if (effects.requestedFundingSource && disclosed !== effects.requestedFundingSource)
        return {
          ...current,
          state: 'blocked',
          availability: 'unavailable',
          reasonCode: 'REQUESTED_PAYER_MISMATCH',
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
            // The run the machine holds, should it be another preparation's than the one kept here.
            ...(typeof receipt.executionId === 'string' && typeof receipt.attemptId === 'string'
              ? { executionId: receipt.executionId, attemptId: receipt.attemptId }
              : {}),
            ...(typeof receipt.runtimeSessionId === 'string'
              ? { runtimeSessionId: receipt.runtimeSessionId }
              : {}),
          })
        // The host holds no receipt: the start never reached it. The turn is prepared as before, so
        // it can be started again (the same command) and no longer holds back the follow-ups.
        if (receipt === null && current.state === 'dispatch_pending')
          return available({ ...current, state: 'prepared' })
        return current
      }
      const answer = answerFor(answers, 'pi-durable.lead.status')
      if (!answer) return current
      const data = dataOf(answer)
      // A failed turn that says why keeps saying it: a machine that no longer answers changes nothing.
      if (!data)
        return current.state === 'failed' && current.reasonCode ? current : refused(current, answer)
      const observed = isRecord(data.status) ? data.status : data
      const state = STATES.has(observed.state as string)
        ? (observed.state as ApiLeadTurnStatus['state'])
        : 'unknown'
      // An answer from before the turn ended, landing after the one that ended it.
      if (SETTLED.has(current.state) && !SETTLED.has(state)) return current
      let next: ApiLeadTurnStatus = available({ ...current, state, observedAt: effects.now() })
      const failure = leadTurnFailureReason(data)
      if (failure) return { ...next, reasonCode: failure }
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
      // The turn finished before the stop reached its host, which refuses it: nothing changed.
      if (SETTLED.has(current.state)) return current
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

/**
 * The memory the lead proposed in the turn, sealed beside its status read (field
 * `memory-proposals` under the turn prompt's message), when the host sent any.
 */
export function memoryProposalsSealOf(
  answers: readonly RelayLeadAnswer[]
): Readonly<{ ckv: number; nonce: string; ciphertext: string }> | undefined {
  const answer = answerFor(answers, 'pi-durable.lead.status')
  const data = answer ? dataOf(answer) : undefined
  const seal = isRecord(data?.memoryProposals) ? data.memoryProposals : undefined
  return seal &&
    typeof seal.ckv === 'number' &&
    typeof seal.nonce === 'string' &&
    typeof seal.ciphertext === 'string'
    ? { ckv: seal.ckv, nonce: seal.nonce, ciphertext: seal.ciphertext }
    : undefined
}

/** The proposals a host's sealed list holds: each one's key and text; anything else is dropped. */
export function memoryProposalsOf(plaintext: string): readonly { key: string; text: string }[] {
  let list: unknown
  try {
    list = JSON.parse(plaintext)
  } catch {
    return []
  }
  if (!Array.isArray(list)) return []
  return list.flatMap((entry: unknown) =>
    isRecord(entry) && typeof entry.key === 'string' && typeof entry.text === 'string'
      ? [{ key: entry.key, text: entry.text }]
      : []
  )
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
        ? {
            state: event.data.state,
            // Why an undecided run stopped (a model provider that could not be reached, say), so
            // the turn can say so instead of only "Unknown" (Mac cert G1, Nov 28).
            ...(event.data.state === 'unknown' && UNKNOWN_CAUSES.has(event.data.causeCode as string)
              ? { causeCode: event.data.causeCode }
              : {}),
          }
        : {}),
    })
  }
  return { events, nextSequence: sequence }
}

const CP_ID = /^([a-z]{3})_[0-9A-HJKMNP-TV-Z]{26}$/
const cpId = (prefix: string, value: unknown): value is string =>
  typeof value === 'string' && CP_ID.exec(value)?.[1] === prefix
const TOKEN = /^[a-z0-9][a-z0-9_.:-]{0,63}$/
const TERMINAL = new Set(['completed', 'failed', 'cancelled'])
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
const iso = (value: unknown): value is string =>
  typeof value === 'string' && Number.isFinite(Date.parse(value))

/** One child as the product exposes it: allowlisted fields only, or undefined if it is not sound. */
function projectChild(value: unknown): Json | undefined {
  if (!isRecord(value)) return undefined
  const {
    delegationId,
    childExecutionId,
    childAttemptId,
    runtimeSessionId,
    role,
    title,
    state,
    awaitingInput,
    stopRequested,
    acceptedAt,
    updatedAt,
    revision,
    outcome,
  } = value
  if (
    !cpId('dlg', delegationId) ||
    !cpId('exe', childExecutionId) ||
    (childAttemptId !== undefined && !cpId('att', childAttemptId)) ||
    typeof role !== 'string' ||
    !TOKEN.test(role) ||
    !CHILD_STATES.has(state as string) ||
    typeof awaitingInput !== 'boolean' ||
    typeof stopRequested !== 'boolean' ||
    awaitingInput !== (state === 'awaiting_input') ||
    !iso(acceptedAt) ||
    !iso(updatedAt) ||
    Date.parse(updatedAt) < Date.parse(acceptedAt) ||
    !Number.isSafeInteger(revision)
  )
    return undefined
  const terminal = TERMINAL.has(state as string)
  let projected: Json | undefined
  if (outcome !== undefined) {
    if (
      !terminal ||
      !isRecord(outcome) ||
      outcome.state !== state ||
      !isRecord(outcome.publication) ||
      !['pending', 'published'].includes(outcome.publication.status as string)
    )
      return undefined
    const resolution = outcome.publication.resolution
    projected = {
      state: outcome.state,
      ...(typeof outcome.resultRef === 'string' ? { resultRef: outcome.resultRef } : {}),
      ...(typeof outcome.failureCode === 'string' ? { failureCode: outcome.failureCode } : {}),
      publication: {
        status: outcome.publication.status,
        ...(typeof resolution === 'string' ? { resolution } : {}),
      },
    }
  } else if (terminal) return undefined
  return {
    delegationId,
    childExecutionId,
    ...(childAttemptId ? { childAttemptId } : {}),
    ...(typeof runtimeSessionId === 'string' ? { runtimeSessionId } : {}),
    role,
    ...(typeof title === 'string' && title.trim() && title.length <= 120
      ? { title: title.trim() }
      : {}),
    state,
    awaitingInput,
    stopRequested,
    acceptedAt,
    updatedAt,
    revision,
    ...(projected ? { outcome: projected } : {}),
  }
}

const UNAVAILABLE_CHILDREN = {
  availability: 'unavailable' as const,
  reasonCode: 'RUNTIME_UNAVAILABLE' as const,
}

/** One page of the turn's children as the host reports it, or the unavailable form. */
export function childrenOf(answers: readonly RelayLeadAnswer[]) {
  const answer = answerFor(answers, 'pi-durable.lead.children')
  const data = answer ? dataOf(answer) : undefined
  if (!data) return UNAVAILABLE_CHILDREN
  if (!Array.isArray(data.children) || !Number.isSafeInteger(data.totalChildren))
    return { availability: 'unavailable' as const, reasonCode: 'RUNTIME_RESPONSE_INVALID' as const }
  const children = data.children.map(projectChild)
  const seen = new Set<string>()
  if (children.some((child) => !child || seen.size === seen.add(child.delegationId as string).size))
    return { availability: 'unavailable' as const, reasonCode: 'RUNTIME_RESPONSE_INVALID' as const }
  const complete = data.complete !== false
  const last = children.at(-1)
  const next = isRecord(data.next) ? data.next : undefined
  if (
    (next &&
      (!last || next.acceptedAt !== last.acceptedAt || next.delegationId !== last.delegationId)) ||
    (complete ? false : !next)
  )
    return { availability: 'unavailable' as const, reasonCode: 'RUNTIME_RESPONSE_INVALID' as const }
  return {
    availability: 'available' as const,
    children: children as Json[],
    totalChildren: data.totalChildren as number,
    complete,
    ...(next ? { next: { acceptedAt: next.acceptedAt, delegationId: next.delegationId } } : {}),
  }
}

/** A direct child cancel as the host answered it. A missing answer may still have taken effect. */
export function childCancelOf(answers: readonly RelayLeadAnswer[], delegationId: string) {
  const answer = answerFor(answers, 'pi-durable.lead.child-cancel')
  const data = answer ? dataOf(answer) : undefined
  if (!data) return { availability: 'unavailable' as const, reasonCode: 'OUTCOME_UNKNOWN' as const }
  const child = projectChild(data.child)
  if (!child || child.delegationId !== delegationId || typeof data.attributed !== 'boolean')
    return { availability: 'unavailable' as const, reasonCode: 'RUNTIME_RESPONSE_INVALID' as const }
  return { availability: 'available' as const, child, attributed: data.attributed }
}

const TARGET_REASONS = new Set(['NOT_STARTED', 'NOT_CONFIGURED', 'UNAVAILABLE'])
/** A native target reports the same states as the lead turn itself. */
const NATIVE_STATES = STATES

/** One child's sampled native target, as the host reports it; it grants no control. */
export function childTargetOf(answers: readonly RelayLeadAnswer[], delegationId: string) {
  const invalid = {
    childTarget: {
      availability: 'unavailable' as const,
      reasonCode: 'RUNTIME_RESPONSE_INVALID' as const,
    },
  }
  const answer = answerFor(answers, 'pi-durable.lead.child-target')
  const data = answer ? dataOf(answer) : undefined
  if (!data) return { childTarget: UNAVAILABLE_CHILDREN }
  const child = isRecord(data.child) ? data.child : undefined
  if (!child || child.delegationId !== delegationId || !cpId('exe', child.childExecutionId))
    return invalid
  const target = data.target
  if (target === null) {
    return TARGET_REASONS.has(data.unavailableReason as string)
      ? {
          childTarget: {
            availability: 'unavailable' as const,
            reasonCode: data.unavailableReason as string,
          },
        }
      : invalid
  }
  if (
    !isRecord(target) ||
    target.source !== 'control_plane_reported' ||
    !cpId('att', child.childAttemptId) ||
    !cpId('rtc', target.runtimeConnectionId) ||
    !cpId('ses', target.nativeSessionId) ||
    !cpId('tsk', target.nativeTaskId) ||
    !NATIVE_STATES.has(target.nativeState as string) ||
    !iso(target.observedAt)
  )
    return invalid
  return {
    childTarget: {
      availability: 'available' as const,
      delegationId,
      childExecutionId: child.childExecutionId,
      childAttemptId: child.childAttemptId,
      target: {
        source: 'control_plane_reported' as const,
        runtimeConnectionId: target.runtimeConnectionId,
        nativeSessionId: target.nativeSessionId,
        nativeTaskId: target.nativeTaskId,
        nativeState: target.nativeState,
        observedAt: target.observedAt,
      },
    },
  }
}

/** A finished child the host published, with the conclusion it sealed for the lead's prompt. */
export type ChildPublication = Readonly<{
  delegationId: string
  role: string
  state: 'completed' | 'failed' | 'cancelled'
  seal?: Readonly<{ ckv: number; nonce: string; ciphertext: string }>
}>

/** The children whose terminal outcome the host currently publishes, in the host's order. */
export function childPublicationsOf(answers: readonly RelayLeadAnswer[]): ChildPublication[] {
  const out: ChildPublication[] = []
  for (const answer of answers) {
    if (answer.operation !== 'pi-durable.child.publication.current') continue
    const decoded = decodeAnswer(answer)
    const publication =
      decoded && dataOf(decoded) && isRecord(dataOf(decoded)!.publication)
        ? (dataOf(decoded)!.publication as Json)
        : undefined
    if (
      !publication ||
      publication.schemaVersion !== 'pi-child-publication/v1' ||
      !cpId('dlg', publication.delegationId) ||
      typeof publication.role !== 'string' ||
      !TOKEN.test(publication.role) ||
      !TERMINAL.has(publication.state as string) ||
      publication.conclusion !== undefined
    )
      continue
    const seal = publication.sealedConclusion
    if (
      seal !== undefined &&
      (publication.state !== 'completed' ||
        !isRecord(seal) ||
        typeof seal.ckv !== 'number' ||
        typeof seal.nonce !== 'string' ||
        typeof seal.ciphertext !== 'string')
    )
      continue
    out.push({
      delegationId: publication.delegationId,
      role: publication.role,
      state: publication.state as ChildPublication['state'],
      ...(isRecord(seal)
        ? {
            seal: {
              ckv: seal.ckv as number,
              nonce: seal.nonce as string,
              ciphertext: seal.ciphertext as string,
            },
          }
        : {}),
    })
  }
  return out
}
