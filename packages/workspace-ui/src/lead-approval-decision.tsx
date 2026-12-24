import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Item, ItemTitle } from '@adea-ai/ui/components/ui/item'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import { ShieldCheck } from '@lucide/solid'
import { createSignal, For, Show } from 'solid-js'

import {
  recommendationOf,
  ruleButtonWords,
  ruleProposalOf,
  type OctyRuleProposal,
} from './octy-rules-model'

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
    const recommendation = recommendationOf(event.payload)
    const proposal = ruleProposalOf(event.payload)
    pending.push({
      approvalId: requestId,
      prompt,
      effectDigest,
      ...(recommendation ? { recommendation } : {}),
      ...(proposal ? { proposal } : {}),
    })
  }
  return pending
}

/** What a refused decision means to the owner. Every refusal leaves the effect unapproved. */
export function leadApprovalErrorMessage(error: unknown): string {
  const code =
    isRecord(error) && typeof error.code === 'string'
      ? error.code
      : error instanceof Error && 'code' in error
        ? String((error as { code: unknown }).code)
        : undefined
  switch (code) {
    case 'MACHINE_NOT_CONNECTED':
      return 'Connect to the machine running this turn to decide.'
    case 'RELAY_APPROVAL_FORBIDDEN':
      return "The machine didn't accept this browser's decision. Only the workspace owner, from a browser or phone their machines approved, can decide."
    case 'RELAY_APPROVAL_UNVERIFIABLE':
    case 'PI_APPROVAL_NOT_AUTHORITATIVE':
      return "The machine couldn't verify this decision, so nothing was approved. Try again."
    case 'PI_APPROVAL_NOT_PENDING':
    case 'PI_APPROVAL_DECISION_REPLAYED':
    case 'PI_LEAD_COMMAND_CONFLICT':
      return 'This request was already decided.'
    case 'PI_APPROVAL_EFFECT_MISMATCH':
      return 'The turn is waiting on a different action now. Nothing was approved.'
    case 'PI_LEAD_DEADLINE_EXPIRED':
      return 'This turn ran out of time, so nothing was approved.'
    case 'PI_LEAD_NOT_CONFIGURED':
      return "This machine can't take decisions from here."
    default:
      return 'That did not work. Nothing was approved. Try again.'
  }
}

export type LeadApprovalDecisionProps = Readonly<{
  approvals: readonly PendingLeadApproval[]
  /**
   * Whether this person may decide: the workspace owner. Everyone else sees the request read-only.
   * The machine checks again on its own, so this only decides what is shown.
   */
  canDecide: boolean
  /** Allow once is `approve`: it admits this one action and no other. */
  onDecide?: (approval: PendingLeadApproval, decision: 'approve' | 'deny') => Promise<unknown>
  /**
   * Always allow: makes the proposed standing rule, then allows this action. Absent, or for an
   * action that always asks, the card offers Allow once and Deny only.
   */
  onAlwaysAllow?: (approval: PendingLeadApproval, proposal: OctyRuleProposal) => Promise<unknown>
}>

/** Whether an approval may offer Always allow: a proposed rule for an action that may have one. */
const offersAlwaysAllow = (approval: PendingLeadApproval): OctyRuleProposal | undefined =>
  approval.proposal && !approval.proposal.alwaysAsk ? approval.proposal : undefined

/**
 * The governed effects a lead turn waits on, as Approval needed cards: Octy's recommendation, then
 * Allow once (this action only), Always allow <scope> (a standing rule the person can see and
 * revoke under Customize, used from the next action on) and Deny. The machine verifies every
 * decision end to end before the turn continues. Other members see that the turn is waiting,
 * without controls. A refused decision keeps the request and a toast says why.
 */
export function LeadApprovalDecision(props: LeadApprovalDecisionProps) {
  const [busy, setBusy] = createSignal<string>()
  const [failure, setFailure] = createSignal<Readonly<{ approvalId: string; message: string }>>()
  createNoticeToast(() => failure()?.message, { key: 'lead-approval-decision-failed' })
  const decide = async (approval: PendingLeadApproval, decision: 'approve' | 'deny' | 'always') => {
    if (busy() || !props.onDecide) return
    setBusy(approval.approvalId)
    setFailure(undefined)
    try {
      const proposal = decision === 'always' ? offersAlwaysAllow(approval) : undefined
      if (proposal && props.onAlwaysAllow) {
        try {
          await props.onAlwaysAllow(approval, proposal)
        } catch {
          setFailure({
            approvalId: approval.approvalId,
            message: 'Couldn’t save the rule. Nothing was approved. Try again.',
          })
          return
        }
      }
      await props.onDecide(approval, decision === 'deny' ? 'deny' : 'approve')
    } catch (error) {
      setFailure({ approvalId: approval.approvalId, message: leadApprovalErrorMessage(error) })
    } finally {
      setBusy(undefined)
    }
  }
  return (
    <Show when={props.approvals.length > 0}>
      <section aria-label="Waiting for approval" class="flex flex-col gap-2 pb-3">
        <ul class="flex flex-col gap-2">
          <For each={props.approvals}>
            {(approval) => (
              <li>
                <Item
                  variant="outline"
                  size="sm"
                  class="items-start"
                  aria-label="Approval needed"
                  media={<ShieldCheck aria-hidden="true" />}
                >
                  <div class="flex min-w-0 flex-col gap-1.5">
                    <ItemTitle>Approval needed</ItemTitle>
                    <p class="text-sm">{approval.prompt}</p>
                    <Show when={approval.recommendation}>
                      {(recommendation) => (
                        <p class="text-muted-foreground text-sm">{recommendation()}</p>
                      )}
                    </Show>
                    <Show
                      when={props.canDecide && props.onDecide}
                      fallback={
                        <p class="text-muted-foreground text-xs">
                          Waiting for the workspace owner to approve or deny.
                        </p>
                      }
                    >
                      <div class="flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          disabled={busy() !== undefined}
                          aria-label={`Allow once: ${approval.prompt}`}
                          onClick={() => void decide(approval, 'approve')}
                        >
                          Allow once
                        </Button>
                        <Show when={props.onAlwaysAllow && offersAlwaysAllow(approval)}>
                          {(proposal) => (
                            <Button
                              size="sm"
                              variant="outline"
                              class="max-w-full min-w-0"
                              disabled={busy() !== undefined}
                              aria-label={`Always allow ${ruleButtonWords(proposal())}: ${approval.prompt}`}
                              onClick={() => void decide(approval, 'always')}
                            >
                              <span class="truncate">
                                Always allow {ruleButtonWords(proposal())}
                              </span>
                            </Button>
                          )}
                        </Show>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy() !== undefined}
                          aria-label={`Deny: ${approval.prompt}`}
                          onClick={() => void decide(approval, 'deny')}
                        >
                          Deny
                        </Button>
                      </div>
                    </Show>
                  </div>
                </Item>
              </li>
            )}
          </For>
        </ul>
      </section>
    </Show>
  )
}
