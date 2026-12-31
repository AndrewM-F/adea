import type { ApiLeadChildAllowance } from '@adea-ai/api-client'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import type { ProjectedModelFunding } from './lead-model-state'
import { recommendationOf, ruleProposalOf } from './octy-rules-model'
import type { PendingLeadApproval } from './pending-lead-approvals'
import { FUNDING_REFRESH_MARGIN_MS, leadChildAllowanceChip } from './lead-turn-state'

const EMPTY_APPROVALS: readonly PendingLeadApproval[] = []
const EMPTY_QUESTIONS: readonly RuntimeEvent[] = []

const EFFECT_DIGEST = /^sha256:[0-9a-f]{64}$/
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const requestId = (event: RuntimeEvent) =>
  (event.payload as { requestId?: unknown } | null)?.requestId

/** The approval each event asked for, so a redraw answers the same object and keeps its card. */
const approvalOf = new WeakMap<RuntimeEvent, PendingLeadApproval>()

export type LeadTurnEventsProjection = Readonly<{
  /** The key the controls watch to notice a new question or approval before the turn's state moves. */
  askedKey: string | undefined
  /** Pending approvals, only while the turn waits on the person. */
  approvals: readonly PendingLeadApproval[]
  /** The turn's events for its transcript, without the approvals asked above or already settled. */
  transcriptEvents: readonly RuntimeEvent[]
  /** How many child observations the lead's progress carries. */
  subagentObserved: number
}>

export type EarlierTurnEventsProjection = Readonly<{
  approvals: readonly PendingLeadApproval[]
  questions: readonly RuntimeEvent[]
}>

/** Nothing asked while an earlier turn is not waiting on the person. */
export const EMPTY_EARLIER_TURN_EVENTS: EarlierTurnEventsProjection = Object.freeze({
  approvals: EMPTY_APPROVALS,
  questions: EMPTY_QUESTIONS,
})

/**
 * Everything the lead turn controls read from one events list, in one scan plus a filter pass only
 * when an approval or an ended turn's open question actually hides something. `ended` matches a
 * turn that no longer waits; its open questions leave with it.
 */
export function projectLeadTurnEvents(
  events: readonly RuntimeEvent[],
  waiting: boolean,
  ended: boolean
): LeadTurnEventsProjection {
  let lastQuestionKind: string | undefined
  let lastQuestionEventId = ''
  let subagentObserved = 0
  let hasApprovalEvent = false
  let approvalCandidates: RuntimeEvent[] | undefined
  let settledApprovals: Set<unknown> | undefined
  let settledQuestions: Set<unknown> | undefined
  let questionRequestIds: unknown[] | undefined

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!
    const kind = event.kind
    if (kind === 'subagent.observed') subagentObserved += 1
    if (kind.startsWith('question.')) {
      lastQuestionKind = kind
      lastQuestionEventId = kind === 'question.requested' ? event.eventId : ''
      if (ended) {
        if (kind === 'question.resolved' || kind === 'question.expired')
          (settledQuestions ??= new Set()).add(requestId(event))
        else if (kind === 'question.requested') (questionRequestIds ??= []).push(requestId(event))
      }
    }
    if (kind.startsWith('approval.')) {
      hasApprovalEvent = true
      if (kind === 'approval.requested') (approvalCandidates ??= []).push(event)
      else if (kind === 'approval.resolved' || kind === 'approval.expired')
        (settledApprovals ??= new Set()).add(requestId(event))
    }
  }

  let hasOpenQuestion = false
  if (ended && questionRequestIds) {
    const settled = settledQuestions
    for (let index = 0; index < questionRequestIds.length; index += 1) {
      if (!settled?.has(questionRequestIds[index])) {
        hasOpenQuestion = true
        break
      }
    }
  }

  const { approvals, lastApprovalId } = pendingApprovalFindings(
    approvalCandidates,
    settledApprovals,
    waiting
  )

  let transcriptEvents = events
  if (hasApprovalEvent || hasOpenQuestion) {
    let hidden: Set<unknown> | undefined
    if (waiting) {
      hidden = settledApprovals ? new Set(settledApprovals) : new Set()
      for (let index = 0; index < approvals.length; index += 1)
        hidden.add(approvals[index]!.approvalId)
    }
    const visible: RuntimeEvent[] = []
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index]!
      const kind = event.kind
      if (ended && kind === 'question.requested' && !settledQuestions?.has(requestId(event)))
        continue
      if (kind.startsWith('approval.')) {
        if (!waiting) continue
        if (hidden!.has(requestId(event))) continue
      }
      visible.push(event)
    }
    transcriptEvents = visible
  }

  const question = lastQuestionKind === 'question.requested' ? lastQuestionEventId : ''
  const approval = lastApprovalId ?? ''
  return {
    askedKey: question || approval ? `${question} ${approval}` : undefined,
    approvals: waiting ? approvals : EMPTY_APPROVALS,
    transcriptEvents,
    subagentObserved,
  }
}

/** What an earlier turn asks the person: its pending approvals and its questions, while it waits. */
export function projectEarlierTurnEvents(
  events: readonly RuntimeEvent[],
  waiting: boolean
): EarlierTurnEventsProjection {
  if (!waiting) return EMPTY_EARLIER_TURN_EVENTS
  let approvalCandidates: RuntimeEvent[] | undefined
  let settledApprovals: Set<unknown> | undefined
  let questions: RuntimeEvent[] | undefined
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!
    const kind = event.kind
    if (kind.startsWith('question.')) (questions ??= []).push(event)
    else if (kind === 'approval.requested') (approvalCandidates ??= []).push(event)
    else if (kind === 'approval.resolved' || kind === 'approval.expired')
      (settledApprovals ??= new Set()).add(requestId(event))
  }
  const { approvals } = pendingApprovalFindings(approvalCandidates, settledApprovals, true)
  return {
    approvals,
    questions: questions ?? EMPTY_QUESTIONS,
  }
}

/** Pending approvals in the same order and with the same object identity as `pendingLeadApprovals`. */
function pendingApprovalFindings(
  candidates: readonly RuntimeEvent[] | undefined,
  settled: ReadonlySet<unknown> | undefined,
  collect: boolean
): Readonly<{ approvals: readonly PendingLeadApproval[]; lastApprovalId: string | undefined }> {
  if (!candidates?.length) return { approvals: EMPTY_APPROVALS, lastApprovalId: undefined }
  let approvals: PendingLeadApproval[] | undefined
  const seen = new Set<string>()
  let lastApprovalId: string | undefined
  for (let index = 0; index < candidates.length; index += 1) {
    const event = candidates[index]!
    const payload = event.payload
    if (!isRecord(payload)) continue
    const { requestId: id, prompt, effectDigest, eligibility } = payload
    if (
      typeof id !== 'string' ||
      settled?.has(id) ||
      typeof prompt !== 'string' ||
      typeof effectDigest !== 'string' ||
      !EFFECT_DIGEST.test(effectDigest) ||
      !isRecord(eligibility) ||
      eligibility.eligible !== true ||
      eligibility.command !== 'pi-durable.lead.approval-answer' ||
      seen.has(id)
    )
      continue
    seen.add(id)
    lastApprovalId = id
    if (!collect) continue
    const known = approvalOf.get(event)
    if (known) {
      ;(approvals ??= []).push(known)
      continue
    }
    const recommendation = recommendationOf(event.payload)
    const proposal = ruleProposalOf(event.payload)
    const approval: PendingLeadApproval = {
      approvalId: id,
      prompt,
      effectDigest,
      ...(recommendation ? { recommendation } : {}),
      ...(proposal ? { proposal } : {}),
    }
    approvalOf.set(event, approval)
    ;(approvals ??= []).push(approval)
  }
  return { approvals: approvals ?? EMPTY_APPROVALS, lastApprovalId }
}

/** Whether a turn's preparation window is still open, with its ISO expiry parsed once. */
const PREPARATION_REF = /^prep_[a-f0-9]{32}$/
const PREPARATION_EXPIRY = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/

export function preparationDeadlineMs(
  preparationRef: string | undefined,
  preparationExpiresAt: string | undefined
): number | undefined {
  if (
    !PREPARATION_REF.test(preparationRef ?? '') ||
    !preparationExpiresAt ||
    !PREPARATION_EXPIRY.test(preparationExpiresAt)
  )
    return undefined
  const parsed = Date.parse(preparationExpiresAt)
  if (!Number.isFinite(parsed)) return undefined
  if (new Date(parsed).toISOString().slice(0, 19) !== preparationExpiresAt.slice(0, 19))
    return undefined
  return parsed
}

export function parseTimestampMs(value: string | undefined): number {
  return Date.parse(value ?? '')
}

/** The turn's preparation deadline, or the payer disclosure's expiry when it has none. */
export function payerDeadlines(
  preparationExpiresAt: string | undefined,
  fundingExpiresAt: string | undefined
): Readonly<{ endMs: number; refreshMs: number | undefined }> {
  const preparationMs = preparationExpiresAt ? Date.parse(preparationExpiresAt) : NaN
  const disclosureMs = fundingExpiresAt === undefined ? NaN : Date.parse(fundingExpiresAt)
  const endMs =
    preparationExpiresAt && Number.isFinite(preparationMs) ? preparationMs : disclosureMs
  const refreshMs =
    !Number.isFinite(disclosureMs) ||
    (Number.isFinite(preparationMs) && preparationMs <= disclosureMs)
      ? undefined
      : disclosureMs - FUNDING_REFRESH_MARGIN_MS
  return { endMs, refreshMs }
}

/** "42m left" until the deadline, or nothing once it has passed. */
export function formatTimeLeft(now: number, deadlineMs: number): string | undefined {
  if (!Number.isFinite(deadlineMs)) return undefined
  const ms = deadlineMs - now
  if (ms <= 0) return undefined
  const minutes = Math.ceil(ms / 60_000)
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m left` : `${minutes}m left`
}

/**
 * A timestamp that makes `leadTurnFunding`'s two clock checks (the preparation window and the
 * disclosure expiry) answer as the real clock would, so the projection does not rerun every tick.
 */
export function fundingProjectionNow(input: {
  turnState: string | undefined
  preparationCurrent: boolean
  preparationExpiresMs: number | undefined
  fundingExpiresMs: number | undefined
  fundingExpired: boolean
  fundingBlocked: boolean
}): number {
  const fundingCheck = !input.fundingBlocked
  if (input.turnState !== 'prepared' || input.preparationCurrent) {
    if (fundingCheck && input.fundingExpired)
      return input.fundingExpiresMs ?? Number.MAX_SAFE_INTEGER
    return 0
  }
  if (!fundingCheck || input.fundingExpired) return Number.MAX_SAFE_INTEGER
  return input.preparationExpiresMs ?? 0
}

/** Whether two projected payer views say the same thing, so the same object can stay on show. */
export function sameProjectedFunding(
  left: ProjectedModelFunding | null | undefined,
  right: ProjectedModelFunding | null | undefined
): boolean {
  if (left === right) return true
  if (!left || !right || left.state !== right.state) return false
  if (left.state === 'blocked') {
    return (
      right.state === 'blocked' &&
      left.reasonCode === right.reasonCode &&
      left.remedy.action === right.remedy.action &&
      left.remedy.message === right.remedy.message
    )
  }
  if (right.state !== 'ready') return false
  return (
    left.schemaVersion === right.schemaVersion &&
    left.workspaceId === right.workspaceId &&
    left.executionId === right.executionId &&
    left.attemptId === right.attemptId &&
    left.selectionRef === right.selectionRef &&
    left.selectionRevision === right.selectionRevision &&
    left.provider === right.provider &&
    left.providerModel === right.providerModel &&
    left.accountRef === right.accountRef &&
    left.authKind === right.authKind &&
    left.fundingSource === right.fundingSource &&
    left.fundingOwner.ownerRef === right.fundingOwner.ownerRef &&
    left.fundingOwner.kind === right.fundingOwner.kind &&
    left.fundingOwner.displayName === right.fundingOwner.displayName &&
    left.fundingOwner.revision === right.fundingOwner.revision &&
    left.authorityRevision === right.authorityRevision &&
    left.expiresAt === right.expiresAt
  )
}

/** Keeps the formatting of a disclosed child allowance off the render path when it repeats. */
const allowanceChips = new Map<string, string>()

export function leadTurnAllowanceChip(allowance: ApiLeadChildAllowance | undefined): string {
  const key = !allowance
    ? 'absent'
    : allowance.state === 'stated'
      ? `stated:${allowance.maximumMicrounits}:${allowance.maximumTokens}`
      : allowance.state
  const known = allowanceChips.get(key)
  if (known !== undefined) return known
  const chip = leadChildAllowanceChip(allowance)
  if (allowanceChips.size >= 128) allowanceChips.clear()
  allowanceChips.set(key, chip)
  return chip
}

/** The string LeadChildJobs re-reads on, without scanning the events again for each prop update. */
export function leadChildJobsObservedCount(
  state: string | undefined,
  cursor: number,
  subagentObserved: number
): string {
  return `${state ?? ''}:${cursor}:${subagentObserved}`
}
