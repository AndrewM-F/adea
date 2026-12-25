// Delivers background updates under the policy (delivery-policy.ts) and the persistent record
// (activity-ledger.ts), adea#439. Every event goes to history, as one ledger row per destination;
// only an actionable one reaches a destination, once. Quiet-hours and coalesced rows wait and go
// out later as one summary. Another account's events, replays and racing publishers send nothing.
import {
  ACTIVITY_NOTIFICATION_BODIES,
  ACTIVITY_SUMMARY_BODY,
  COALESCE_LIMIT,
  COALESCE_WINDOW_MS,
  decideActivityDelivery,
  quietHoursActive,
  type ActivityEvent,
  type ChatNotificationKind,
  type DeliveryReason,
  type DeliveryStatus,
} from '@adea-ai/dev-view/chat/notifications'
import {
  defaultNotificationPreferences,
  type NotificationPreferenceValues,
} from '@adea-ai/types/notification-preferences'

import {
  withMemoryFallback,
  type ActivityDeliveryRecord,
  type ActivityLedger,
} from './activity-ledger'
import { noticeTarget, type NoticeTarget } from './desktop-notices'
import { RUN_NOTIFICATION_BODIES } from './harness-run-notifications'

/** `muted`: the OS or the person turned this destination off. `revoked`: it is no longer approved. */
export type ActivityDestinationState = 'ready' | 'muted' | 'revoked'

/** Fixed, value-free text, with the event it is for (absent for a summary). */
export type ActivityNotification = Readonly<{
  title: string
  body: string
  event?: ActivityEvent
  /** Where a click on it opens; absent for a summary of several updates. */
  target?: NoticeTarget
}>

export type ActivityDestination = Readonly<{
  id: string
  /**
   * Its devices each choose their own kinds, quiet hours and bound where it sends (Octy): this
   * computer's do not apply to it. An agent's own switches still do.
   */
  ownChoices?: boolean
  state(): ActivityDestinationState
  /** True only when the transport accepted the request; anything else is a failed delivery. */
  send(notification: ActivityNotification): boolean
}>

type ActivityOutcome = Readonly<{
  destination: string
  status: DeliveryStatus
  reason: DeliveryReason | 'replay'
}>

export type ActivityDelivery = Readonly<{
  deliver(event: ActivityEvent): readonly ActivityOutcome[]
  /** Send one summary for waiting rows once quiet hours and the coalescing window allow. */
  flush(): number
}>

const TITLE = 'ADEA'

/** The computer's own zone; quiet hours that name none follow it. */
export function systemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

/** This computer's choices, as far as they are this destination's. */
function choicesFor(
  destination: ActivityDestination,
  preferences: NotificationPreferenceValues
): NotificationPreferenceValues {
  if (!destination.ownChoices) return preferences
  return {
    ...defaultNotificationPreferences,
    agentNotifications: preferences.agentNotifications,
  }
}

function send(destination: ActivityDestination, notification: ActivityNotification): boolean {
  try {
    return destination.send(notification) === true
  } catch {
    return false
  }
}

/** A single waiting update keeps its own text; a conversation's run says so (it names its session). */
function waitingBody(record: ActivityDeliveryRecord): string {
  const run = record.link.runtimeSessionId
    ? (RUN_NOTIFICATION_BODIES as Readonly<Partial<Record<string, string>>>)[record.kind]
    : undefined
  return run ?? ACTIVITY_NOTIFICATION_BODIES[record.kind]
}

export function createActivityDelivery(options: {
  ledger: ActivityLedger
  destinations: () => readonly ActivityDestination[]
  preferences: () => NotificationPreferenceValues
  /** The account and workspace scopes this shell serves now; any other scope's events are dropped. */
  scopes: () => readonly string[]
  /** ADEA is in front and already showing this event's work. */
  foreground: (event: ActivityEvent) => boolean
  /** The person is using ADEA now: updates that waited show there and need no summary. */
  attended?: () => boolean
  now?: () => number
  timeZone?: () => string
}): ActivityDelivery {
  const now = options.now ?? (() => Date.now())
  const zone = options.timeZone ?? systemTimeZone
  // A record that cannot be written (a full disk) must not cost the person the update itself.
  const ledger = withMemoryFallback(options.ledger, now)

  /** Whether the person turned this kind off, for everything or for its agent, while it waited. */
  function optedOut(
    record: ActivityDeliveryRecord,
    preferences: NotificationPreferenceValues
  ): boolean {
    const decision = decideActivityDelivery(
      {
        id: record.eventId,
        kind: record.kind,
        source: 'agent',
        scopeKey: record.scopeKey,
        ...(record.agentId === null ? {} : { agentId: record.agentId }),
        // Only an update that could interrupt was left waiting.
        startedByPerson: true,
        link: record.link,
      },
      {
        preferences,
        now: new Date(now()),
        foreground: false,
        systemTimeZone: zone(),
        recentSends: 0,
      }
    )
    return decision.reason === 'opted_out'
  }

  function flushDestination(destination: ActivityDestination, scopeKey: string): number {
    if (destination.state() !== 'ready') return 0
    const preferences = choicesFor(destination, options.preferences())
    const waiting = ledger.deferred(destination.id, scopeKey).filter((record) => {
      if (!optedOut(record, preferences)) return true
      ledger.settle(record.eventId, destination.id, 'quiet', 'opted_out')
      return false
    })
    if (!waiting.length) return 0
    // First: what waits is seen in ADEA during quiet hours too, and is no news after them.
    if (options.attended?.()) {
      for (const record of waiting)
        ledger.settle(record.eventId, destination.id, 'quiet', 'foreground')
      return 0
    }
    if (quietHoursActive(preferences.quietHours, new Date(now()), zone())) return 0
    if (ledger.sentSince(destination.id, now() - COALESCE_WINDOW_MS) >= COALESCE_LIMIT) return 0
    const only = waiting.length === 1 ? waiting[0] : undefined
    const sent = send(destination, {
      title: TITLE,
      body: only ? waitingBody(only) : ACTIVITY_SUMMARY_BODY,
      target: only && noticeTarget(only.link, only.scopeKey),
    })
    const at = now()
    for (const record of waiting)
      ledger.settle(
        record.eventId,
        destination.id,
        sent ? 'sent' : 'failed',
        sent ? 'summary' : 'transport_failed',
        at
      )
    return sent ? 1 : 0
  }

  function flush(): number {
    let sent = 0
    for (const scopeKey of new Set(options.scopes()))
      for (const destination of options.destinations())
        sent += flushDestination(destination, scopeKey)
    return sent
  }

  function deliver(event: ActivityEvent): readonly ActivityOutcome[] {
    // Another account's or workspace's event is not this shell's to announce, or to record.
    const scopeKey = event.scopeKey
    if (!scopeKey || !options.scopes().includes(scopeKey)) return []
    const preferences = options.preferences()
    const foreground = options.foreground(event)
    const outcomes: ActivityOutcome[] = []
    for (const destination of options.destinations()) {
      const existing = ledger.get(event.id, destination.id)
      if (existing) {
        outcomes.push({ destination: destination.id, status: existing.status, reason: 'replay' })
        continue
      }
      const decision = decideActivityDelivery(event, {
        preferences: choicesFor(destination, preferences),
        now: new Date(now()),
        foreground,
        systemTimeZone: zone(),
        recentSends: destination.ownChoices
          ? 0
          : ledger.sentSince(destination.id, now() - COALESCE_WINDOW_MS),
      })
      const state = destination.state()
      // A muted or revoked destination keeps the history row and is never sent to.
      const recorded =
        decision.status !== 'quiet' && state !== 'ready'
          ? {
              status: 'quiet' as const,
              reason:
                state === 'muted'
                  ? ('muted_destination' as const)
                  : ('revoked_destination' as const),
            }
          : decision
      const claimed = ledger.claim({
        eventId: event.id,
        destination: destination.id,
        scopeKey,
        kind: event.kind,
        agentId: event.agentId ?? null,
        status: recorded.status,
        reason: recorded.reason,
        link: event.link,
      })
      // Another publisher claimed it first: it owns the send.
      if (!claimed) {
        outcomes.push({ destination: destination.id, status: recorded.status, reason: 'replay' })
        continue
      }
      if (recorded.status !== 'actionable') {
        outcomes.push({ destination: destination.id, ...recorded })
        continue
      }
      const sent = send(destination, {
        title: TITLE,
        body: ACTIVITY_NOTIFICATION_BODIES[event.kind],
        event,
        target: noticeTarget(event.link, scopeKey),
      })
      ledger.settle(
        event.id,
        destination.id,
        sent ? 'sent' : 'failed',
        sent ? undefined : 'transport_failed'
      )
      outcomes.push({
        destination: destination.id,
        status: sent ? 'sent' : 'failed',
        reason: sent ? recorded.reason : 'transport_failed',
      })
    }
    return outcomes
  }

  return { deliver, flush }
}

/** The scope key of a dev-runtime account and workspace. */
export function runtimeScopeKey(scope: Readonly<{ accountId: string; workspaceId: string }>) {
  return `runtime:${JSON.stringify([scope.accountId, scope.workspaceId])}`
}

/**
 * A harness run's transition as an activity event. The intent id names the run, its version and
 * the kind, so the same transition observed twice is one event.
 */
export function harnessRunActivityEvent(
  intent: Readonly<{ id: string; kind: ChatNotificationKind; runtimeSessionId: string }>,
  scopeKey: string
): ActivityEvent {
  return {
    id: `run:${intent.id}`,
    kind: intent.kind,
    source: 'run',
    scopeKey,
    // A conversation's turn is the person's own: its finish is a completion they asked for.
    startedByPerson: true,
    link: { runtimeSessionId: intent.runtimeSessionId },
  }
}
