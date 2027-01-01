import { createMemo, createSignal, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { Confirmation } from '@adea-ai/ui/components/composites/confirmation'
import { Trace, TraceLine } from '@adea-ai/ui/components/ui/trace'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import { approvalDetails, interactionContextDisabledReason } from './model/approval'
import type { ChatTurnOutcome } from './model/turns'
import type { ChatTranscriptItem } from './presentation'
import { cachedByObject } from './chat-render-projections'

export type ChatApprovalProps = Readonly<{
  item: ChatTranscriptItem
  /** How the runtime reported this request ended, when the canvas could pair the report with it. */
  outcome?: ChatTurnOutcome
  onResolve?: (event: RuntimeEvent, resolution: 'approved' | 'denied') => void | Promise<void>
  /** Why this host cannot answer; present exactly when `onResolve` is absent. */
  disabledReason?: string
}>

const APPROVAL_PROMPT = 'Approval is required before the runtime can continue.'
const RESPONSE_UNAVAILABLE = 'Answer in the terminal.'
const APPROVAL_SENT = 'Answer sent. Waiting for the agent.'

/** The decision time as the host reported it, in UTC so it reads the same everywhere. */
function decidedAt(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const time = new Date(value)
  if (Number.isNaN(time.getTime())) return undefined
  const iso = time.toISOString()
  return `${iso.slice(0, 16).replace('T', ' ')} UTC`
}

const stateFor = cachedByObject((item: ChatTranscriptItem) => item.state)
const titleFor = cachedByObject((item: ChatTranscriptItem) =>
  item.label !== item.kind ? item.label : 'Approval requested'
)
const descriptionFor = cachedByObject(
  (item: ChatTranscriptItem) => item.requestContext ?? APPROVAL_PROMPT
)
const detailsFor = cachedByObject((item: ChatTranscriptItem) =>
  approvalDetails(item.requestContext, item.requestContextIncomplete)
)
const contextDisabledFor = cachedByObject((item: ChatTranscriptItem) =>
  interactionContextDisabledReason(item)
)
const unanswerableFor = cachedByObject((item: ChatTranscriptItem) => {
  const interaction = item.interaction
  return interaction?.phase === 'requested' && !interaction.responseAvailable
})
const eventFor = cachedByObject((item: ChatTranscriptItem) => item.event)
const idFor = cachedByObject((item: ChatTranscriptItem) => item.id)
const settledFor = cachedByObject((outcome: ChatTurnOutcome) => {
  const decision = outcome.decision
  return decision === 'approved' || decision === 'denied' || decision === 'expired'
    ? decision
    : undefined
})
const resolvedAtFor = cachedByObject((outcome: ChatTurnOutcome) => decidedAt(outcome.decidedAt))

/**
 * One approval event.
 *
 * Only a `requested` event is a decision: it draws the card with Approve and
 * Deny. A later `resolved` or `expired` event is a separate event, and nothing
 * in its payload is trusted to say *which* way it was resolved or which request
 * it answers, so it is drawn as a quiet line that says only what the event kind
 * says. The card never claims an outcome the runtime has not reported, and the
 * buttons stay available on an unanswered request even if a later event exists. Once
 * the host has taken an answer, they wait for its outcome.
 *
 * The exception is a versioned outcome the transcript model could pair with this
 * exact request (same session, generation and request ids): then the request itself
 * settles into its record, "Approved" or "Denied" or "Expired", with no buttons and
 * the time only if the host sent one. Who answered is a protocol id and is not shown.
 * A versioned request also carries the host's fact that this window cannot answer it
 * yet; it is drawn as unavailable, with the reason beside the disabled buttons.
 */
export function ChatApproval(props: ChatApprovalProps): JSX.Element {
  // Memoise the props' object reads: an unchanged refresh hands back the same item/outcome
  // objects, so derivations below keyed on them stay untouched.
  const item = createMemo(() => props.item)
  const outcome = createMemo(() => props.outcome)
  // The request the host took an answer for: a second, different one is not offered while the
  // outcome is on its way.
  const [sent, setSent] = createSignal<string>()
  const resolve = async (event: RuntimeEvent, resolution: 'approved' | 'denied') => {
    await props.onResolve?.(event, resolution)
    setSent(event.eventId)
  }
  // An approval is only ever approved, denied or expired; the wire gate ties the decision to the
  // kind, so anything else is not a record this card can draw.
  const settled = () => {
    const current = outcome()
    return current === undefined ? undefined : settledFor(current)
  }
  const unanswerable = () => unanswerableFor(item())
  const title = () => titleFor(item())
  const itemState = () => stateFor(item())
  const itemId = () => idFor(item())
  const resolvedAt = () => {
    const current = outcome()
    return current === undefined ? undefined : resolvedAtFor(current)
  }
  // Stable handlers while the host's resolver stays the same; each is only built when a card
  // reads it, and still checks eligibility at the moment it is pressed.
  let resolver: ChatApprovalProps['onResolve']
  let approveHandler: (() => void | Promise<void>) | undefined
  const onApprove = () => {
    if (props.onResolve !== resolver) {
      resolver = props.onResolve
      approveHandler = resolver
        ? () => {
            const event = eventFor(item())
            if (event && !contextDisabledFor(item())) return resolve(event, 'approved')
          }
        : undefined
    }
    return approveHandler
  }
  let denyResolver: ChatApprovalProps['onResolve']
  let denyHandler: (() => void | Promise<void>) | undefined
  const onDeny = () => {
    if (props.onResolve !== denyResolver) {
      denyResolver = props.onResolve
      denyHandler = denyResolver
        ? () => {
            const event = eventFor(item())
            if (event) return resolve(event, 'denied')
          }
        : undefined
    }
    return denyHandler
  }
  return (
    <Show
      when={itemState() === 'requested' || settled() !== undefined}
      fallback={
        <Trace>
          <TraceLine
            title={title()}
            description={item().text}
            meta={itemState() === 'expired' ? 'expired' : 'resolved'}
            status={itemState() === 'expired' ? 'cancelled' : undefined}
            data-entry-id={itemId()}
            data-event-id={itemId()}
          />
        </Trace>
      }
    >
      <Confirmation
        state={settled() ?? (unanswerable() ? 'unavailable' : 'requested')}
        resolvedAt={resolvedAt()}
        title={title()}
        description={descriptionFor(item())}
        details={detailsFor(item())}
        approveLabel="Approve"
        denyLabel="Deny"
        onApprove={onApprove()}
        onDeny={onDeny()}
        disabledReason={
          contextDisabledFor(item()) ??
          (unanswerable()
            ? RESPONSE_UNAVAILABLE
            : sent() !== undefined && sent() === eventFor(item())?.eventId
              ? APPROVAL_SENT
              : props.disabledReason)
        }
        data-entry-id={itemId()}
        data-event-id={itemId()}
      />
    </Show>
  )
}
