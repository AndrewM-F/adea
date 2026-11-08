import type { ApiLeadTurnStatus } from '@adea-ai/api-client'
import { modelReadinessRemedy } from './lead-model-state'

const labels: Readonly<Record<ApiLeadTurnStatus['state'], string>> = {
  blocked: 'Setup blocked',
  prepared: 'Ready for review',
  dispatch_pending: 'Dispatch pending',
  starting: 'Starting',
  running: 'Running',
  awaiting_input: 'Waiting for input',
  cancelling: 'Cancellation requested',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  timed_out: 'Timed out',
  unknown: 'Execution outcome unknown',
}

/** Why a turn that is bound to one machine was not continued on another, by that machine's name. */
export function leadTurnMachineMismatchCopy(machine: string): string {
  return `This turn runs on ${machine}. It can only continue there, so nothing was sent to another machine. Start a new message to use the machine you picked.`
}

/** A turn whose prepare waits for its offline machine: queued there only, until `until`. */
export function leadTurnQueuedCopy(machine: string, until: string): string {
  return `${machine} is offline. This turn is queued for it and prepares when it reconnects, until ${until}. Nothing runs on another machine.`
}

/** A queued prepare whose machine did not come back before the queue let it go. */
export function leadTurnQueueExpiredCopy(machine: string): string {
  return `${machine} didn't come back in time, so nothing ran and nothing moved to another machine. Send the message again once it's online.`
}

/**
 * How long a newly saved turn that is not prepared yet reads as preparing, and is re-read, before an
 * unprepared turn reads as blocked setup.
 */
export const LEAD_TURN_SETTLE_MS = 60_000

/** What an undecided turn says: it ended without a confirmed outcome, and how to go on. */
export const LEAD_TURN_UNKNOWN_COPY =
  "This turn stopped before its outcome could be confirmed, and it won't run again by itself. Send your message again to start a new turn. If the model had already begun answering, a new turn can repeat that work. Your saved message and draft are preserved."

/** Execution observation and public answer delivery are separate facts. */
export function leadTurnPresentation(
  turn: ApiLeadTurnStatus | null,
  preparationCurrent: boolean,
  /** The last refused readiness check this view observed, kept until the next check. */
  lastRefusal?: string | null,
  /** A turn saved moments ago that may still be preparing: no refusal yet means not refused. */
  settling = false
) {
  if (!turn) return { label: 'Workspace lead', notice: null }
  const fresh = turn.reasonCode === 'MODEL_NOT_READY'
  const refusal = fresh
    ? turn.readinessReason
    : turn.state === 'blocked' &&
        !turn.reasonCode?.match(/^(REQUESTED_MODEL_MISMATCH|PUBLICATION_WITHHELD)$/)
      ? lastRefusal
      : undefined
  if (fresh || refusal) {
    // Remedies come from the bounded vocabulary; an unknown reason reads as "could not verify".
    const remedy =
      modelReadinessRemedy(refusal)?.message ??
      modelReadinessRemedy('READINESS_UNAVAILABLE')!.message
    return {
      label: labels[turn.state],
      notice: {
        kind: 'readiness',
        text: turn.dispatchId
          ? `Model authorization changed during this turn. ${remedy} Refresh lead status to see the recorded outcome; refreshing does not start another model call. Your saved message and draft are preserved.`
          : `Nothing ran and no other model was substituted. ${remedy} Then choose Review model and payer to check again. Your saved message, draft and lead customization are preserved.`,
      },
    }
  }
  if (turn.reasonCode === 'PUBLICATION_WITHHELD')
    return {
      label: labels[turn.state],
      notice: {
        kind: 'publication',
        text: 'Answer publication is withheld by current authorization. Refresh checks the existing outcome without starting another model call. Your saved message and draft are preserved.',
      },
    }
  if (turn.reasonCode === 'REQUESTED_MODEL_MISMATCH')
    return {
      label: labels[turn.state],
      notice: {
        kind: 'model',
        text: 'The model you chose could not be prepared, so nothing ran and no other model was substituted. Choose a model again or use the workspace default. Your saved message and draft are preserved.',
      },
    }
  if (turn.state === 'blocked' && settling && !turn.dispatchId)
    return { label: 'Preparing', notice: null }
  if (turn.state === 'blocked')
    return {
      label: labels[turn.state],
      notice: {
        kind: 'setup',
        text: 'Lead setup is unavailable. Review model connections in workspace settings, then refresh. Your saved message, draft and lead customization are preserved.',
      },
    }
  if (turn.availability === 'unavailable')
    return {
      label: `Last reported: ${labels[turn.state]}`,
      notice: {
        kind: 'read',
        text: 'Current lead status is unavailable. The last reported state does not confirm a new runtime action or answer delivery. Refresh this existing turn; your saved message and draft are preserved.',
      },
    }
  if (turn.state === 'unknown')
    return { label: labels[turn.state], notice: { kind: 'unknown', text: LEAD_TURN_UNKNOWN_COPY } }
  return {
    label:
      turn.state === 'prepared' && !preparationCurrent ? 'Preparation expired' : labels[turn.state],
    notice: null,
  }
}
