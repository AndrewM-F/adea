import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Item, ItemTitle } from '@adea-ai/ui/components/ui/item'
import { ShieldCheck } from '@lucide/solid'
import { createMemo, createSignal, For, onSettled, Show } from 'solid-js'

import { keepFocus } from './keep-focus'
import { firstPress } from './first-press'
import { keyedRows } from './keyed-rows'
import { leadDecided } from './lead-decisions'
import { ruleButtonWords, type OctyRuleProposal } from './octy-rules-model'
import type { PendingLeadApproval } from './pending-lead-approvals'

export {
  openLeadApprovals,
  pendingLeadApprovals,
  pendingLeadQuestions,
  type PendingLeadApproval,
  type PendingLeadQuestion,
} from './pending-lead-approvals'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Refusals that say the request itself is over: decided, or out of time. Its card goes. */
const CLOSED_CODES: ReadonlySet<string> = new Set([
  'PI_APPROVAL_NOT_PENDING',
  'PI_APPROVAL_DECISION_REPLAYED',
  'PI_LEAD_COMMAND_CONFLICT',
  'PI_LEAD_DEADLINE_EXPIRED',
])

/** The refusal's code. This computer's own agent host answers with the code as the message alone. */
const errorCode = (error: unknown): string | undefined => {
  if (isRecord(error) && 'code' in error) return String(error.code)
  return error instanceof Error && /^[A-Z][A-Z_]+$/.test(error.message) ? error.message : undefined
}

/** Whether a refused decision says the request itself is over, so asking again is pointless. */
export const leadApprovalClosed = (error: unknown): boolean =>
  CLOSED_CODES.has(errorCode(error) ?? '')

/** What a failed decision means to the owner. Every refusal leaves the effect unapproved. */
export function leadApprovalErrorMessage(error: unknown): string {
  switch (errorCode(error)) {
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
      return 'This request was already decided or has expired.'
    case 'PI_APPROVAL_EFFECT_MISMATCH':
      return 'The turn is waiting on a different action now. Nothing was approved.'
    case 'PI_LEAD_DEADLINE_EXPIRED':
      return 'This turn ran out of time, so nothing was approved.'
    case 'PI_LEAD_NOT_CONFIGURED':
      return "This machine can't take decisions from here."
    case 'RELAY_DEVICE_OFFLINE':
      return 'The machine is offline. Nothing was approved. Try again once it is back.'
    default:
      // Not a refusal: the answer was lost on the way (a dropped relay, say), so the machine may
      // have taken the decision. Trying again repeats the very same one.
      return 'The machine didn’t confirm this decision, so it may already count. Try again.'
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
  /** The machine said the request is already over: the host reads the turn again. */
  onClosed?: () => void
}>

/** Whether an approval may offer Always allow: a proposed rule for an action that may have one. */
const offersAlwaysAllow = (approval: PendingLeadApproval): OctyRuleProposal | undefined =>
  approval.proposal && !approval.proposal.alwaysAsk ? approval.proposal : undefined

/**
 * The governed effects a lead turn waits on, as Approval needed cards: Octy's recommendation, then
 * Allow once (this action only), Always allow <scope> (a standing rule the person can see and
 * revoke under Customize, used from the next action on) and Deny. The machine verifies every
 * decision end to end before the turn continues. Other members see that the turn is waiting,
 * without controls. A refused decision keeps the request and a toast says why; one refused because
 * the request is already decided or out of time takes the card away.
 */
export function LeadApprovalDecision(props: LeadApprovalDecisionProps) {
  // The requests whose decision is on its way. Only one of those shown holds the buttons: one still
  // going to another conversation's machine is not this conversation's wait.
  const [deciding, setDeciding] = createSignal<ReadonlySet<string>>(new Set())
  const [closed, setClosed] = createSignal<ReadonlySet<string>>(new Set())
  const open = createMemo(() =>
    props.approvals.filter((approval) => !closed().has(approval.approvalId))
  )
  // Every read of the turn brings the same requests as new objects: keyed, their cards (and focus
  // in them) stay put.
  const rows = keyedRows(
    open,
    (approval) => approval.approvalId,
    (previous, next) => JSON.stringify(previous) === JSON.stringify(next)
  )
  const busy = () => open().some((approval) => deciding().has(approval.approvalId))
  // A decided card goes with its buttons; the next card, or the transcript, takes the focus.
  let region!: HTMLElement
  onSettled(() =>
    keepFocus(
      region,
      () =>
        region.querySelector('button') ?? region.parentElement?.closest<HTMLElement>('[tabindex]')
    )
  )
  const [failure, setFailure] = createSignal<Readonly<{ approvalId: string; message: string }>>()
  createNoticeToast(() => failure()?.message, { key: 'lead-approval-decision-failed' })
  const close = (approval: PendingLeadApproval) =>
    setClosed((current) => new Set([...current, approval.approvalId]))
  // The requests whose rule is already saved: approving again after a failure saves no second one.
  const ruled = new Set<string>()
  const decide = async (approval: PendingLeadApproval, decision: 'approve' | 'deny' | 'always') => {
    // Taken at the press: saving a rule takes a while, and the person may be in another
    // conversation, whose turn `props` then answer for, before it is done.
    const { onDecide, onAlwaysAllow } = props
    if (busy() || !onDecide) return
    setDeciding((current) => new Set([...current, approval.approvalId]))
    setFailure(undefined)
    try {
      const proposal = decision === 'always' ? offersAlwaysAllow(approval) : undefined
      if (proposal && onAlwaysAllow && !ruled.has(approval.approvalId)) {
        try {
          await onAlwaysAllow(approval, proposal)
          ruled.add(approval.approvalId)
        } catch {
          setFailure({
            approvalId: approval.approvalId,
            message: 'Couldn’t save the rule. Nothing was approved. Try again.',
          })
          return
        }
      }
      await onDecide(approval, decision === 'deny' ? 'deny' : 'approve')
      // Taken: the turn's own report comes later, and must not find a second answer to give.
      close(approval)
      leadDecided()
    } catch (error) {
      const message = leadApprovalErrorMessage(error)
      setFailure({
        approvalId: approval.approvalId,
        message: ruled.has(approval.approvalId) ? `${message} The rule was saved.` : message,
      })
      if (leadApprovalClosed(error)) {
        close(approval)
        leadDecided()
        props.onClosed?.()
      }
    } finally {
      setDeciding(
        (current) =>
          new Set([...current].filter((approvalId) => approvalId !== approval.approvalId))
      )
    }
  }
  return (
    <div
      ref={(element) => {
        region = element
      }}
      class="contents"
    >
      <Show when={open().length > 0}>
        <section aria-label="Waiting for approval" class="flex min-w-0 flex-col gap-2 pb-3">
          <ul class="flex flex-col gap-2">
            <For each={rows()}>
              {(row) => (
                <li class="min-w-0">
                  <Item
                    variant="outline"
                    size="sm"
                    class="@container/item items-start"
                    aria-label="Approval needed"
                    media={<ShieldCheck aria-hidden="true" />}
                  >
                    <div class="flex min-w-0 flex-col gap-1.5">
                      <ItemTitle>Approval needed</ItemTitle>
                      <p class="text-sm wrap-anywhere whitespace-pre-wrap">{row.item().prompt}</p>
                      <Show when={row.item().recommendation}>
                        {(recommendation) => (
                          <p class="text-muted-foreground text-sm wrap-anywhere">
                            {recommendation()}
                          </p>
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
                        {/* In a very narrow card the decisions start under the icon, so each one fits. */}
                        <div class="flex flex-wrap gap-2 @max-3xs/item:-ms-11">
                          <Button
                            size="sm"
                            aria-disabled={busy() ? 'true' : undefined}
                            aria-label={`Allow once: ${row.item().prompt}`}
                            onClick={firstPress(() => void decide(row.item(), 'approve'))}
                          >
                            Allow once
                          </Button>
                          <Show when={props.onAlwaysAllow && offersAlwaysAllow(row.item())}>
                            {(proposal) => (
                              <Button
                                size="sm"
                                variant="outline"
                                class="h-auto max-w-full min-w-0 whitespace-normal"
                                aria-disabled={busy() ? 'true' : undefined}
                                aria-label={`Always allow ${ruleButtonWords(proposal())}: ${row.item().prompt}`}
                                onClick={firstPress(() => void decide(row.item(), 'always'))}
                              >
                                <span class="wrap-anywhere">
                                  Always allow {ruleButtonWords(proposal())}
                                </span>
                              </Button>
                            )}
                          </Show>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-disabled={busy() ? 'true' : undefined}
                            aria-label={`Deny: ${row.item().prompt}`}
                            onClick={firstPress(() => void decide(row.item(), 'deny'))}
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
    </div>
  )
}
