// Which background updates interrupt the person, and which only go to history (adea#439). Pure:
// the caller owns the delivery record, the clock, focus and the destinations. A Task's state
// change, an Octy turn, a harness run or an automation check all arrive as one `ActivityEvent`
// with a stable source id, so a replayed fact is recognised by its id, never re-decided as new.
import {
  agentNotificationChoices,
  type AgentNotificationEvent,
  type NotificationPreferenceValues,
  type QuietHours,
} from '@adea-ai/types/notification-preferences'

export type ActivityKind =
  | 'awaiting_approval'
  | 'awaiting_input'
  | 'ready_for_review'
  | 'completed'
  | 'failed'
  | 'check_actionable'
  | 'check_quiet'
  | 'unchanged'

/** Where the visible delivery reason links back to: the scoped conversation, task or run. */
export type ActivityLink = Readonly<{
  workspaceId?: string
  channelId?: string
  messageId?: string
  taskId?: string
  runtimeSessionId?: string
  runId?: string
}>

export type ActivityEvent = Readonly<{
  /** Stable source event id: the same fact replayed after a reconnect carries the same id. */
  id: string
  kind: ActivityKind
  /** A harness run in a conversation, an agent's task or turn, or an automation's check. */
  source: 'run' | 'agent' | 'automation'
  /** The account and workspace the event belongs to; another account's events never notify. */
  scopeKey: string
  /** The agent the task or turn belongs to, when it has one; its own switches then apply. */
  agentId?: string
  /** The person started this work themselves (their message, or a card they queued). */
  startedByPerson?: boolean
  link: ActivityLink
}>

/** What the persistent record says happened to one event at one destination. */
export type DeliveryStatus = 'actionable' | 'quiet' | 'deferred' | 'sent' | 'failed'

export type DeliveryReason =
  | 'decision_needed'
  | 'meaningful_change'
  | 'selected_completion'
  | 'summary'
  | 'no_change'
  | 'quiet_check'
  | 'opted_out'
  | 'foreground'
  | 'quiet_hours'
  | 'coalesced'
  | 'muted_destination'
  | 'revoked_destination'
  | 'transport_failed'

export type DeliveryDecision = Readonly<{
  status: Extract<DeliveryStatus, 'actionable' | 'quiet' | 'deferred'>
  reason: DeliveryReason
}>

export type DeliveryContext = Readonly<{
  preferences: Pick<
    NotificationPreferenceValues,
    | 'notifyApprovals'
    | 'notifyInput'
    | 'notifyFinished'
    | 'notifyErrors'
    | 'quietHours'
    | 'agentNotifications'
  >
  now: Date
  /** ADEA is in front and showing this work: the in-app record already tells the person. */
  foreground: boolean
  /** The computer's own zone, used when quiet hours name none. */
  systemTimeZone: string
  /** Notifications already sent to this destination inside `COALESCE_WINDOW_MS`. */
  recentSends: number
}>

/** At most `COALESCE_LIMIT` ordinary notifications per window; the rest wait for one summary. */
export const COALESCE_WINDOW_MS = 10 * 60_000
export const COALESCE_LIMIT = 3

/** Approvals and input requests break through quiet hours and coalescing: work is blocked on them. */
export function isDecisionKind(kind: ActivityKind): boolean {
  return kind === 'awaiting_approval' || kind === 'awaiting_input'
}

const GLOBAL_SWITCH: Readonly<Partial<Record<ActivityKind, keyof DeliveryContext['preferences']>>> =
  {
    awaiting_approval: 'notifyApprovals',
    awaiting_input: 'notifyInput',
    completed: 'notifyFinished',
    ready_for_review: 'notifyFinished',
    failed: 'notifyErrors',
  }

const AGENT_SWITCH: Readonly<Partial<Record<ActivityKind, AgentNotificationEvent>>> = {
  awaiting_approval: 'needsDecision',
  awaiting_input: 'needsDecision',
  ready_for_review: 'readyForReview',
  failed: 'readyForReview',
  completed: 'finished',
  check_actionable: 'automationFinding',
}

function optedIn(event: ActivityEvent, preferences: DeliveryContext['preferences']): boolean {
  const global = GLOBAL_SWITCH[event.kind]
  if (global && preferences[global] === false) return false
  if (event.agentId === undefined) return true
  const choice = AGENT_SWITCH[event.kind]
  if (!choice) return true
  const choices = agentNotificationChoices(preferences, event.agentId)
  if (!choices[choice]) return false
  // A healthy finish interrupts only for work the person started; Octy's own follow-ups stay quiet.
  return event.kind !== 'completed' || event.startedByPerson === true
}

function clockMinutes(value: string): number {
  const [hours, minutes] = value.split(':').map(Number)
  return (hours ?? 0) * 60 + (minutes ?? 0)
}

/** The wall-clock minute of the day in `timeZone`, DST included; an unknown zone reads as UTC. */
export function wallClockMinutes(now: Date, timeZone: string): number {
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now)
  } catch {
    return now.getUTCHours() * 60 + now.getUTCMinutes()
  }
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? 0) % 24
  const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? 0)
  return hour * 60 + minute
}

/** Whether quiet hours hold at `now`. A window whose end is before its start runs overnight. */
export function quietHoursActive(quiet: QuietHours, now: Date, systemTimeZone: string): boolean {
  if (!quiet.enabled || quiet.from === quiet.to) return false
  const minute = wallClockMinutes(now, quiet.timeZone || systemTimeZone)
  const from = clockMinutes(quiet.from)
  const to = clockMinutes(quiet.to)
  return from < to ? minute >= from && minute < to : minute >= from || minute < to
}

/**
 * Decide one event. Unchanged results and quiet checks only go to history; everything else
 * follows the person's switches, then focus, then quiet hours (approvals and input excepted),
 * then the coalescing bound.
 */
export function decideActivityDelivery(
  event: ActivityEvent,
  context: DeliveryContext
): DeliveryDecision {
  if (event.kind === 'unchanged') return { status: 'quiet', reason: 'no_change' }
  if (event.kind === 'check_quiet') return { status: 'quiet', reason: 'quiet_check' }
  if (!optedIn(event, context.preferences)) return { status: 'quiet', reason: 'opted_out' }
  if (context.foreground) return { status: 'quiet', reason: 'foreground' }
  const decision = isDecisionKind(event.kind)
  if (
    !decision &&
    quietHoursActive(context.preferences.quietHours, context.now, context.systemTimeZone)
  )
    return { status: 'deferred', reason: 'quiet_hours' }
  if (!decision && context.recentSends >= COALESCE_LIMIT)
    return { status: 'deferred', reason: 'coalesced' }
  return {
    status: 'actionable',
    reason: decision
      ? 'decision_needed'
      : event.kind === 'completed'
        ? 'selected_completion'
        : 'meaningful_change',
  }
}

/** Fixed, value-free notification text: no task title, memory, credential or connector data. */
export const ACTIVITY_NOTIFICATION_BODIES: Readonly<Record<ActivityKind, string>> = Object.freeze({
  awaiting_approval: 'A task needs your approval.',
  awaiting_input: 'A task needs your input.',
  ready_for_review: 'A task is ready for review.',
  completed: 'A task finished.',
  failed: 'A task hit an error.',
  check_actionable: 'An automation found something.',
  check_quiet: 'An automation checked in.',
  unchanged: 'Nothing changed.',
})

export const ACTIVITY_SUMMARY_BODY = 'You have updates from while you were away.'
