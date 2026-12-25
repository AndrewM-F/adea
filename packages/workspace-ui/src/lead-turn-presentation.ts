import type { ApiLeadTurnStatus, LeadTurnReasonCode } from '@adea-ai/api-client'
import { modelReadinessRemedy } from './lead-model-state'

/** Short state labels for the one-line lead turn status (board ChLeadTurnStates). */
const labels: Readonly<Record<ApiLeadTurnStatus['state'], string>> = {
  blocked: 'Setup blocked',
  prepared: 'Ready',
  dispatch_pending: 'Sending',
  starting: 'Starting',
  running: 'Running',
  awaiting_input: 'Needs you',
  cancelling: 'Cancelling',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  timed_out: 'Timed out',
  unknown: 'Unknown',
}

/** The dot beside the state: `live` pulses while model work may be running. */
export type LeadTurnTone = 'neutral' | 'live' | 'ok' | 'warn' | 'bad'

const tones: Readonly<Record<ApiLeadTurnStatus['state'], LeadTurnTone>> = {
  blocked: 'warn',
  prepared: 'ok',
  dispatch_pending: 'live',
  starting: 'live',
  running: 'live',
  awaiting_input: 'warn',
  cancelling: 'live',
  completed: 'ok',
  failed: 'bad',
  cancelled: 'neutral',
  timed_out: 'bad',
  unknown: 'warn',
}

/** Why a turn that is bound to one machine was not continued on another, by that machine's name. */
export function leadTurnMachineMismatchCopy(machine: string): string {
  return `This turn runs on ${machine}. It can only continue there, so nothing was sent to another machine. Start a new message to use the machine you picked.`
}

/** A turn the machine refused because another turn already holds the same message there. */
export function leadTurnMessageConflictCopy(machine: string): string {
  return `${machine} already has a turn for this message, so nothing new ran. Start a new message to ask again.`
}

/**
 * The machine refused this profile's machine authority, so nothing ran. A profile restored from a
 * file-level copy never inherits the device's authority (by design); pairing again or signing in
 * again gives it its own.
 */
export function leadTurnMachineAuthorityCopy(machine: string): string {
  return `Nothing ran. ${machine} doesn't accept this profile's machine authority, for example after the profile was restored from a copy. Pair this machine again or sign in again, then send the message again. Your saved message and draft are preserved.`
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

/**
 * What an undecided turn says: its outcome is not confirmed, so check it rather than send again,
 * since a new turn can repeat work the model had already begun.
 */
export const LEAD_TURN_UNKNOWN_COPY = 'Refresh to check. Don’t resend.'

/** A start refused because the recorded model or payer changed after review. */
export const LEAD_TURN_NEW_ADMISSION_COPY = 'Payer changed. Start a new turn.'

/**
 * The lead had no model it could run on: none was picked, the workspace has no default yet, or the
 * pick is no longer listed. A turn keeps the model it was sent with, so picking one now only helps
 * a message sent again.
 */
export const LEAD_TURN_NO_MODEL_COPY =
  'Nothing ran. Octy had no model it could use. Pick a model, then send again.'

/**
 * A turn the host's spend cap refused before anything ran: its ceiling would take the workspace past
 * the cap the host enforces. The toast that says it opens Settings › Octy, where the model and payer
 * are chosen.
 */
export const LEAD_TURN_SPEND_CAP_COPY =
  'Nothing ran. This turn would go past the workspace spend cap.'

/** The machine's code for a turn its spend cap refused (the Pi host's typed refusal). */
export const LEAD_TURN_SPEND_CAP_REFUSAL = 'PI_LEAD_SPEND_CAP_REACHED'

/** A refused prepare of a turn whose machine could not say whether it had started (api-client). */
const LEAD_TURN_MAYBE_SENT = 'LEAD_TURN_MAYBE_SENT'

/** Where the spend cap toast's action goes: Settings › Octy, its models and who pays. */
export const LEAD_TURN_SPEND_SETTINGS_SECTION = 'machine-octy'

/**
 * What a machine's own refusal of a prepare says, in plain words: never its code as the text. The
 * codes are the Pi host's typed lead refusals (control-plane `piLeadStatus`). Undefined for a code
 * with no copy of its own.
 */
export function leadTurnMachineRefusalCopy(code: string): string | undefined {
  switch (code) {
    case LEAD_TURN_SPEND_CAP_REFUSAL:
      return LEAD_TURN_SPEND_CAP_COPY
    case 'PI_LEAD_MODEL_NOT_READY':
    case 'PI_HOST_SELECTION_REQUIRED':
      return 'Nothing ran. Octy’s model isn’t set up on this machine. Check Settings › Octy, then Review to try again.'
    case 'PI_LEAD_FUNDING_CONFIRMATION_STALE':
    case 'PI_LEAD_PREPARATION_REQUIRED':
      return 'Nothing ran. The payer for this turn needs confirming again. Review to try again.'
    case 'PI_CONVERSATION_BUSY':
      return 'Nothing ran. Octy is still answering an earlier message here. Try again when it’s done.'
    case 'PI_LEAD_DEADLINE_EXPIRED':
      return 'Nothing ran. This turn expired before the machine prepared it. Send again.'
    // Its start reached the machine, or may have: never "Nothing ran".
    case 'PI_LEAD_DISPATCH_CONFLICT':
    case LEAD_TURN_MAYBE_SENT:
      return 'This turn may already be running. Refresh to check. Don’t resend.'
    case 'PI_LEAD_SCOPE_REJECTED':
    case 'PI_LEAD_WORKSPACE_SCOPE_UNSUPPORTED':
      return 'Nothing ran. The machine doesn’t serve Octy for this workspace.'
    case 'PI_LEAD_MISSING':
      return 'Nothing ran. The machine no longer has this turn. Send again.'
    case 'PI_LEAD_INVALID':
      return 'Nothing ran. The machine couldn’t read this turn. Send again.'
    case 'PI_LEAD_NOT_CONFIGURED':
    case 'PI_LEAD_UNAVAILABLE':
    case 'RELAY_LEAD_REFUSED':
      return 'Nothing ran. The machine couldn’t run Octy right now. Review to try again.'
    default:
      // An answer the window could not check names the part only in the console (adea#454).
      return code.startsWith('PREPARE_ANSWER_') ? LEAD_TURN_ANSWER_INVALID_COPY : undefined
  }
}

/** What an unprepared turn says when nothing more specific is known: plain words, no code. */
const LEAD_TURN_PREPARE_REFUSED_COPY =
  'Nothing ran. Octy couldn’t prepare this turn. Review to try again.'

/** A turn whose prepare this computer's agent host never answered: nothing ran anywhere. */
export const LEAD_TURN_HOST_UNREACHABLE_COPY =
  'This computer’s agent host isn’t responding. Nothing ran.'

/**
 * A started turn the machine left undecided because its model provider failed: the run holds no
 * permission to run or spend again, and it ends at its deadline. The machine does not say whether
 * the provider refused (a bad key) or never answered, so the words claim neither.
 */
export const LEAD_TURN_PROVIDER_UNREACHABLE_LABEL = 'Model provider error'
export const LEAD_TURN_PROVIDER_UNREACHABLE_COPY =
  'It refused the request or didn’t answer. Nothing more will run.'

/** What a turn that failed part way says, by its reason: something may have run. */
const FAILURE_PRESENTATION: Readonly<
  Partial<Record<LeadTurnReasonCode, Readonly<{ label: string; text: string }>>>
> = {
  RUN_INTERRUPTED: {
    label: 'Interrupted',
    text: 'Octy closed during this reply. Part of it may have run.',
  },
  PROVIDER_BUSY: {
    label: 'Model provider busy',
    text: 'It had too many requests. Wait a few minutes, then send again.',
  },
  PROVIDER_UNREACHABLE: {
    label: LEAD_TURN_PROVIDER_UNREACHABLE_LABEL,
    text: 'It refused the request or didn’t answer. Send again, or check its key in Settings › Octy.',
  },
  SPEND_CAP_REACHED: {
    label: 'Spend limit reached',
    text: 'Octy stopped at the workspace spend cap. Raise it in Settings › Octy.',
  },
}

/** The reason a follow-up waits for its conversation's earlier turn (the machine's record). */
export const LEAD_TURN_HELD_REASON: LeadTurnReasonCode = 'CONVERSATION_BUSY'
export const LEAD_TURN_HELD_COPY = 'Sends after the current reply.'

/**
 * A turn the machine can never serve again: an update changed the lead profile or runtime it was
 * started under, so it failed, and nothing in it (a question, a child job) can be answered. The
 * conversation carries on with a new message.
 */
export const LEAD_TURN_RUNTIME_CHANGED_REASON: LeadTurnReasonCode = 'RUNTIME_CHANGED'
export const LEAD_TURN_RUNTIME_CHANGED_COPY =
  'This turn was started by an older version of Octy and can’t continue. Send your message again.'

/**
 * What an unprepared turn says, by what is known of why: this window's own failure or the
 * machine's refusal code first (lead-turn-state `setupFailure`), then Adea's recorded reason. It
 * used to read "Model connection unavailable" for every one of them, so a signed-in workspace whose
 * models loaded still blamed the model connection (adea#454).
 */
export function leadTurnSetupCopy(
  reasonCode: LeadTurnReasonCode | undefined,
  setupFailure?: string | null
): string {
  switch (setupFailure) {
    case undefined:
    case null:
      break
    case 'MACHINE_NOT_CONNECTED':
      return 'Nothing ran. This window isn’t connected to the workspace’s machine yet.'
    case 'RELAY_SESSION_NOT_APPROVED':
      return 'Nothing ran. None of your machines has approved this window, or it was removed. Ask for approval, then send again.'
    case 'RELAY_CONTENT_KEY_UNAVAILABLE':
      return 'Nothing ran. This window can’t seal messages for the machine yet.'
    case 'RELAY_LEAD_RESPONSE_INVALID':
      return LEAD_TURN_ANSWER_INVALID_COPY
    case 'PREPARE_FAILED':
      return 'Nothing ran. Octy couldn’t prepare this turn. Try again. (PREPARE_FAILED)'
    case 'PREPARE_NOT_RECORDED':
      return 'Nothing ran. The prepare finished, but ADEA didn’t record the turn as prepared.'
    case 'RELAY_INTENT_EXPIRED':
      return 'Nothing ran. This turn expired before it reached the machine. Send again.'
    // Octy's access to the machine (octy-gate.ts): plain words and the step to take, never the code.
    // A pending request opens its own dialog, and a toast reopens it (MachineApprovalPrompt).
    case 'CONTROL_GRANT_PENDING':
      return 'Nothing ran. Octy needs your OK to use this computer. Approve the request, then Review to try again.'
    case 'CONTROL_GRANT_REQUIRED':
      return 'Nothing ran. Octy has no access to this computer. Turn it on in Settings › Octy, then Review to try again.'
    case 'CONTROL_GRANT_REVOKED':
      return 'Nothing ran. Octy’s access to this computer is off. Turn it on in Settings › Octy, then Review to try again.'
    case 'CONTROL_GRANT_VIEW_ONLY':
      return 'Nothing ran. Octy can only view this computer. Give it full access in Settings › Octy, then Review to try again.'
    default: {
      // The machine's own refusal reads first, in plain words. A reason the prepare itself answered
      // with reads as that reason, with its code after it: the refresh after it reads only Adea's
      // plain record (adea#454). Any other code stays in the console, never as the text.
      const machine = leadTurnMachineRefusalCopy(setupFailure)
      if (machine) return machine
      const known = reasonCopy(setupFailure)
      return known ? `${known} (${setupFailure})` : LEAD_TURN_PREPARE_REFUSED_COPY
    }
  }
  return reasonCopy(reasonCode) ?? 'Nothing ran. Octy hasn’t prepared this turn yet.'
}

/** What a recorded reason an unprepared turn carries says; undefined for one with no copy. */
function reasonCopy(reasonCode: string | undefined): string | undefined {
  switch (reasonCode) {
    // Adea records this on every turn no window has prepared yet: its own reads carry no runtime,
    // so it never meant the service was down. In a signed-in workspace it reads this way when the
    // window never handed the turn to the machine (adea#454, Dec 19 device run).
    case 'ADMISSION_SERVICE_UNAVAILABLE':
      return 'Nothing ran. This window didn’t hand the turn to the machine. Review to try again.'
    case 'FUNDING_CONFIRMATION_REQUIRED':
      return 'Nothing ran. No payer was confirmed for this turn.'
    case 'RUNTIME_RESPONSE_INVALID':
      return LEAD_TURN_ANSWER_INVALID_COPY
    case 'AUTHORITY_CHANGED':
      return 'Nothing ran. Your access to this workspace changed. Send again.'
    case 'RUNTIME_UNAVAILABLE':
      return 'Nothing ran. The workspace’s machine didn’t answer.'
    default:
      return undefined
  }
}
const LEAD_TURN_ANSWER_INVALID_COPY = 'Nothing ran. The machine’s answer couldn’t be checked.'

/** A prepared turn whose preparation lapsed before it was started. */
export const LEAD_TURN_EXPIRED_COPY = 'Not started in time. Review to try again.'

export type LeadTurnNotice = Readonly<{
  kind:
    | 'readiness'
    | 'publication'
    | 'model'
    | 'payer'
    | 'spend'
    | 'setup'
    | 'host'
    | 'provider'
    | 'failure'
    | 'read'
    | 'unknown'
    | 'version'
  text: string
}>

export type LeadTurnPresentation = Readonly<{
  label: string
  tone: LeadTurnTone
  /** A refusal or unconfirmed fact to explain. */
  notice: LeadTurnNotice | null
  /** A neutral one-line note for the state when there is no notice. */
  detail?: string
}>

/** Execution observation and public answer delivery are separate facts. */
export function leadTurnPresentation(
  turn: ApiLeadTurnStatus | null,
  preparationCurrent: boolean,
  /** The last refused readiness check this view observed, kept until the next check. */
  lastRefusal?: string | null,
  /** A turn saved moments ago that may still be preparing: no refusal yet means not refused. */
  settling = false,
  /** This computer's agent host did not answer the turn's prepare (lead-turn-state). */
  hostUnreachable = false,
  /** The machine left the turn undecided because its model provider failed (lead-turn-state). */
  providerUnreachable = false,
  /** Why the last prepare left the turn unprepared, as a bounded code (lead-turn-state). */
  setupFailure: string | null = null
): LeadTurnPresentation {
  if (!turn) return { label: 'Workspace lead', tone: 'neutral', notice: null }
  const label = labels[turn.state]
  const tone = tones[turn.state]
  // A follow-up waiting for the conversation's earlier turn: it prepares when that one finishes.
  if (turn.state === 'blocked' && !turn.dispatchId && turn.reasonCode === LEAD_TURN_HELD_REASON)
    return { label: 'Queued', tone: 'neutral', notice: null, detail: LEAD_TURN_HELD_COPY }
  // Final: an update means the machine can never serve this turn again.
  if (turn.state === 'failed' && turn.reasonCode === LEAD_TURN_RUNTIME_CHANGED_REASON)
    return { label, tone, notice: { kind: 'version', text: LEAD_TURN_RUNTIME_CHANGED_COPY } }
  const ended = turn.state === 'failed' && turn.reasonCode && FAILURE_PRESENTATION[turn.reasonCode]
  if (ended) return { label: ended.label, tone, notice: { kind: 'failure', text: ended.text } }
  // The host's silence is the newest fact about an unprepared turn: it reads as that at once, never
  // as preparing or as a model connection problem.
  if (hostUnreachable && turn.state === 'blocked' && !turn.dispatchId)
    return {
      label: 'Not responding',
      tone: 'warn',
      notice: { kind: 'host', text: LEAD_TURN_HOST_UNREACHABLE_COPY },
    }
  // The machine's own refusal is the newest fact about why the turn did not prepare: it reads
  // before Adea's record of the turn or a readiness check this view made earlier.
  const refusedByMachine =
    turn.state === 'blocked' && !turn.dispatchId && setupFailure ? setupFailure : null
  if (refusedByMachine === LEAD_TURN_SPEND_CAP_REFUSAL || turn.reasonCode === 'SPEND_CAP_REACHED')
    return {
      label: 'Spend limit reached',
      tone: 'bad',
      notice: { kind: 'spend', text: LEAD_TURN_SPEND_CAP_COPY },
    }
  const machineCopy = refusedByMachine ? leadTurnMachineRefusalCopy(refusedByMachine) : undefined
  if (machineCopy) return { label, tone, notice: { kind: 'setup', text: machineCopy } }
  const fresh = turn.reasonCode === 'MODEL_NOT_READY'
  const refusal = fresh
    ? turn.readinessReason
    : turn.state === 'blocked' &&
        !turn.reasonCode?.match(
          /^(REQUESTED_MODEL_MISMATCH|REQUESTED_PAYER_MISMATCH|PUBLICATION_WITHHELD|SPEND_CAP_REACHED)$/
        )
      ? lastRefusal
      : undefined
  if (fresh || refusal) {
    // Remedies come from the bounded vocabulary; an unknown reason reads as "could not verify".
    const remedy =
      modelReadinessRemedy(refusal)?.message ??
      modelReadinessRemedy('READINESS_UNAVAILABLE')!.message
    return {
      label,
      tone: turn.dispatchId ? tone : 'warn',
      notice: {
        kind: 'readiness',
        text: turn.dispatchId
          ? `Model access changed during this turn. Refresh to see the outcome. ${remedy}`
          : refusal === 'MODEL_UNAVAILABLE'
            ? LEAD_TURN_NO_MODEL_COPY
            : `Nothing ran. ${remedy}`,
      },
    }
  }
  if (turn.reasonCode === 'PUBLICATION_WITHHELD')
    return {
      label,
      tone,
      notice: { kind: 'publication', text: 'Answer withheld by authorization' },
    }
  if (turn.reasonCode === 'REQUESTED_MODEL_MISMATCH')
    return {
      label,
      tone: 'warn',
      notice: { kind: 'model', text: 'Couldn’t prepare that model. Nothing ran.' },
    }
  if (turn.reasonCode === 'REQUESTED_PAYER_MISMATCH')
    return {
      label,
      tone: 'warn',
      notice: {
        kind: 'payer',
        text: 'The payer you picked can’t pay for this turn. Nothing ran. Send again with another payer or model.',
      },
    }
  // A prepare that already failed says why at once, never "Preparing" for the settle wait.
  if (turn.state === 'blocked' && settling && !turn.dispatchId && !setupFailure)
    return { label: 'Preparing', tone: 'live', notice: null }
  if (turn.state === 'blocked')
    return {
      label,
      tone,
      notice: {
        kind: 'setup',
        text: leadTurnSetupCopy(turn.reasonCode, turn.dispatchId ? null : setupFailure),
      },
    }
  if (turn.availability === 'unavailable')
    return {
      label: `Last seen: ${label}`,
      tone: 'warn',
      notice: { kind: 'read', text: 'Live status unavailable' },
    }
  // The machine said why the run stopped: its model provider failed. That reads as
  // the provider, never as an unknown state to refresh.
  if (turn.state === 'unknown' && providerUnreachable)
    return {
      label: LEAD_TURN_PROVIDER_UNREACHABLE_LABEL,
      tone: 'warn',
      notice: { kind: 'provider', text: LEAD_TURN_PROVIDER_UNREACHABLE_COPY },
    }
  if (turn.state === 'unknown')
    return { label, tone, notice: { kind: 'unknown', text: LEAD_TURN_UNKNOWN_COPY } }
  if (turn.state === 'prepared' && !preparationCurrent && setupFailure)
    return {
      label: 'Expired',
      tone: 'neutral',
      notice: { kind: 'setup', text: leadTurnSetupCopy(turn.reasonCode, setupFailure) },
    }
  if (turn.state === 'prepared' && !preparationCurrent)
    return { label: 'Expired', tone: 'neutral', notice: null, detail: LEAD_TURN_EXPIRED_COPY }
  const detail =
    turn.state === 'dispatch_pending' && !turn.dispatchId
      ? 'Waiting for receipt'
      : turn.state === 'awaiting_input'
        ? 'The lead is waiting for input'
        : turn.state === 'cancelling'
          ? 'Charges confirmed once it stops'
          : undefined
  return detail ? { label, tone, notice: null, detail } : { label, tone, notice: null }
}
