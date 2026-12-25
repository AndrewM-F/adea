/*
 * What a lead turn's events still ask of the person. The cards that ask it are in
 * `lead-approval-decision.tsx`; a view that only counts what waits reads this alone.
 */
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import { recommendationOf, ruleProposalOf, type OctyRuleProposal } from './octy-rules-model'

/**
 * One governed effect a lead turn waits on that its machine marked answerable: the approval's
 * request id, the prompt, and the effect digest a decision must carry.
 */
export type PendingLeadApproval = Readonly<{
  approvalId: string
  prompt: string
  effectDigest: string
  /** Octy's recommendation, when the request carries one. */
  recommendation?: string
  /** The standing rule Always allow would make (#448); absent, only Allow once and Deny. */
  proposal?: OctyRuleProposal
}>

const EFFECT_DIGEST = /^sha256:[0-9a-f]{64}$/

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A question a lead turn waits on: its request id and the first thing it asks. */
export type PendingLeadQuestion = Readonly<{ requestId: string; prompt: string }>

/**
 * The turn's questions still waiting for an answer, oldest first: each `question.requested` that
 * no `question.resolved` or `question.expired` has settled yet.
 */
export function pendingLeadQuestions(events: readonly RuntimeEvent[]): PendingLeadQuestion[] {
  const pending = new Map<string, PendingLeadQuestion>()
  for (const { kind, payload } of events) {
    if (!isRecord(payload) || typeof payload.requestId !== 'string') continue
    if (kind === 'question.resolved' || kind === 'question.expired')
      pending.delete(payload.requestId)
    if (kind !== 'question.requested') continue
    const first: unknown = Array.isArray(payload.questions) ? payload.questions[0] : undefined
    if (isRecord(first) && typeof first.prompt === 'string')
      pending.set(payload.requestId, { requestId: payload.requestId, prompt: first.prompt })
  }
  return [...pending.values()]
}

/**
 * The approval each event asked for, so reading the turn again answers the same object and its card
 * stays in place: a card drawn anew loses a press under way and the keyboard focus on its buttons.
 */
const approvalOf = new WeakMap<RuntimeEvent, PendingLeadApproval>()

/**
 * The turn's approvals still waiting for a decision, oldest first: each `approval.requested` the
 * machine marked answerable (`pi-durable.lead.approval-answer`, with its effect digest) and no
 * `approval.resolved` or `approval.expired` has settled yet. Unanswerable approvals are left out.
 */
export function pendingLeadApprovals(events: readonly RuntimeEvent[]): PendingLeadApproval[] {
  const settled = new Set<string>()
  for (const event of events)
    if (
      (event.kind === 'approval.resolved' || event.kind === 'approval.expired') &&
      isRecord(event.payload) &&
      typeof event.payload.requestId === 'string'
    )
      settled.add(event.payload.requestId)
  const pending: PendingLeadApproval[] = []
  for (const event of events) {
    if (event.kind !== 'approval.requested' || !isRecord(event.payload)) continue
    const { requestId, prompt, effectDigest, eligibility } = event.payload
    if (
      typeof requestId !== 'string' ||
      settled.has(requestId) ||
      typeof prompt !== 'string' ||
      typeof effectDigest !== 'string' ||
      !EFFECT_DIGEST.test(effectDigest) ||
      !isRecord(eligibility) ||
      eligibility.eligible !== true ||
      eligibility.command !== 'pi-durable.lead.approval-answer'
    )
      continue
    if (pending.some((approval) => approval.approvalId === requestId)) continue
    const known = approvalOf.get(event)
    if (known) {
      pending.push(known)
      continue
    }
    const recommendation = recommendationOf(event.payload)
    const proposal = ruleProposalOf(event.payload)
    const approval: PendingLeadApproval = {
      approvalId: requestId,
      prompt,
      effectDigest,
      ...(recommendation ? { recommendation } : {}),
      ...(proposal ? { proposal } : {}),
    }
    approvalOf.set(event, approval)
    pending.push(approval)
  }
  return pending
}

/**
 * The approvals a turn still asks, given its state as its machine last reported it. A machine that
 * lets a request run out moves the turn on without an `approval.expired` event, so the events alone
 * keep an old request open for good: only a turn that is `awaiting_input` waits on the person.
 */
export function openLeadApprovals(
  turnState: string | undefined,
  events: readonly RuntimeEvent[]
): PendingLeadApproval[] {
  return turnState === 'awaiting_input' ? pendingLeadApprovals(events) : []
}
