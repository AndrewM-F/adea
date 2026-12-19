import { describe, expect, test } from 'bun:test'
import {
  defaultNotificationPreferences,
  type NotificationPreferenceValues,
} from '@adea-ai/types/notification-preferences'

import {
  ACTIVITY_NOTIFICATION_BODIES,
  COALESCE_LIMIT,
  decideActivityDelivery,
  quietHoursActive,
  wallClockMinutes,
  type ActivityEvent,
  type DeliveryContext,
} from '../src/chat/notifications'

const event = (overrides: Partial<ActivityEvent> = {}): ActivityEvent => ({
  id: 'lead:intent-1:attempt-1:awaiting_input',
  kind: 'ready_for_review',
  source: 'agent',
  scopeKey: 'local:workspace-1',
  agentId: 'agent-1',
  link: { channelId: 'channel-1' },
  ...overrides,
})

const context = (
  overrides: Partial<Omit<DeliveryContext, 'preferences'>> & {
    preferences?: Partial<NotificationPreferenceValues>
  } = {}
): DeliveryContext => ({
  now: new Date('2026-07-01T15:00:00Z'),
  foreground: false,
  systemTimeZone: 'UTC',
  recentSends: 0,
  ...overrides,
  preferences: { ...defaultNotificationPreferences, ...overrides.preferences },
})

const overnight = (timeZone: string) => ({
  enabled: true,
  from: '22:00',
  to: '07:00',
  timeZone,
})

describe('history-only by default', () => {
  test('an unchanged result and a quiet check never notify', () => {
    expect(decideActivityDelivery(event({ kind: 'unchanged' }), context())).toEqual({
      status: 'quiet',
      reason: 'no_change',
    })
    expect(decideActivityDelivery(event({ kind: 'check_quiet' }), context())).toEqual({
      status: 'quiet',
      reason: 'quiet_check',
    })
  })

  test('a finding, a review and a decision notify', () => {
    expect(decideActivityDelivery(event({ kind: 'check_actionable' }), context()).status).toBe(
      'actionable'
    )
    expect(decideActivityDelivery(event(), context())).toEqual({
      status: 'actionable',
      reason: 'meaningful_change',
    })
    expect(decideActivityDelivery(event({ kind: 'awaiting_approval' }), context())).toEqual({
      status: 'actionable',
      reason: 'decision_needed',
    })
  })

  test('a healthy finish notifies only when the agent switch is on and the person started it', () => {
    expect(decideActivityDelivery(event({ kind: 'completed' }), context()).reason).toBe('opted_out')
    const on = { agentNotifications: { 'agent-1': { ...choices(), finished: true } } }
    expect(
      decideActivityDelivery(event({ kind: 'completed' }), context({ preferences: on })).reason
    ).toBe('opted_out')
    expect(
      decideActivityDelivery(
        event({ kind: 'completed', startedByPerson: true }),
        context({ preferences: on })
      )
    ).toEqual({ status: 'actionable', reason: 'selected_completion' })
  })
})

function choices() {
  return {
    needsDecision: true,
    readyForReview: true,
    finished: false,
    automationFinding: true,
  }
}

describe('opt-out', () => {
  test("an agent's switch off keeps its events in history only", () => {
    const off = { agentNotifications: { 'agent-1': { ...choices(), needsDecision: false } } }
    expect(
      decideActivityDelivery(event({ kind: 'awaiting_input' }), context({ preferences: off }))
    ).toEqual({ status: 'quiet', reason: 'opted_out' })
    // Another agent keeps the defaults.
    expect(
      decideActivityDelivery(
        event({ kind: 'awaiting_input', agentId: 'agent-2' }),
        context({ preferences: off })
      ).status
    ).toBe('actionable')
  })

  test('the device-wide switch wins over an agent that is on', () => {
    expect(
      decideActivityDelivery(
        event({ kind: 'awaiting_approval' }),
        context({ preferences: { notifyApprovals: false } })
      ).reason
    ).toBe('opted_out')
  })
})

describe('foreground suppression', () => {
  test('nothing interrupts while the work is on screen; history keeps it', () => {
    for (const kind of ['awaiting_approval', 'ready_for_review', 'failed'] as const)
      expect(decideActivityDelivery(event({ kind }), context({ foreground: true }))).toEqual({
        status: 'quiet',
        reason: 'foreground',
      })
  })
})

describe('quiet hours across time zones', () => {
  test('the wall clock follows the zone, DST included', () => {
    // 15:00 UTC on 1 July: New York is on EDT (UTC-4), Puerto Rico has no DST (UTC-4).
    const july = new Date('2026-07-01T15:00:00Z')
    expect(wallClockMinutes(july, 'America/New_York')).toBe(11 * 60)
    expect(wallClockMinutes(july, 'America/Puerto_Rico')).toBe(11 * 60)
    // 15:00 UTC on 15 January: New York is on EST (UTC-5), Puerto Rico stays UTC-4.
    const january = new Date('2026-01-15T15:00:00Z')
    expect(wallClockMinutes(january, 'America/New_York')).toBe(10 * 60)
    expect(wallClockMinutes(january, 'America/Puerto_Rico')).toBe(11 * 60)
    expect(wallClockMinutes(july, 'Asia/Kolkata')).toBe(20 * 60 + 30)
  })

  test('an overnight window holds on both sides of midnight in its own zone', () => {
    // 02:30 UTC is 22:30 in New York (EDT) and 03:30 in London (BST).
    const late = new Date('2026-07-01T02:30:00Z')
    expect(quietHoursActive(overnight('America/New_York'), late, 'UTC')).toBe(true)
    expect(quietHoursActive(overnight('Europe/London'), late, 'UTC')).toBe(true)
    // 12:00 UTC is 08:00 in New York and 13:00 in London: both awake.
    const noon = new Date('2026-07-01T12:00:00Z')
    expect(quietHoursActive(overnight('America/New_York'), noon, 'UTC')).toBe(false)
    expect(quietHoursActive(overnight('Europe/London'), noon, 'UTC')).toBe(false)
    // 21:30 UTC is 22:30 in London (quiet) but 06:30 the next day in Tokyo (quiet too) and
    // 17:30 in New York (not quiet).
    const evening = new Date('2026-07-01T21:30:00Z')
    expect(quietHoursActive(overnight('Europe/London'), evening, 'UTC')).toBe(true)
    expect(quietHoursActive(overnight('Asia/Tokyo'), evening, 'UTC')).toBe(true)
    expect(quietHoursActive(overnight('America/New_York'), evening, 'UTC')).toBe(false)
  })

  test('a DST change moves the window with the wall clock', () => {
    const quiet = overnight('America/New_York')
    // 11:30 UTC: 07:30 EDT in July (awake), 06:30 EST in January (still quiet).
    expect(quietHoursActive(quiet, new Date('2026-07-01T11:30:00Z'), 'UTC')).toBe(false)
    expect(quietHoursActive(quiet, new Date('2026-01-15T11:30:00Z'), 'UTC')).toBe(true)
    // The night the clocks spring forward (8 March 2026, 02:00 EST to 03:00 EDT).
    expect(quietHoursActive(quiet, new Date('2026-03-08T07:30:00Z'), 'UTC')).toBe(true)
    expect(quietHoursActive(quiet, new Date('2026-03-08T11:05:00Z'), 'UTC')).toBe(false)
  })

  test('no zone follows the computer, and a same-day window works', () => {
    const quiet = { enabled: true, from: '09:00', to: '17:00', timeZone: '' }
    const at = new Date('2026-07-01T15:00:00Z')
    expect(quietHoursActive(quiet, at, 'America/New_York')).toBe(true)
    expect(quietHoursActive(quiet, at, 'Asia/Tokyo')).toBe(false)
    expect(quietHoursActive({ ...quiet, enabled: false }, at, 'America/New_York')).toBe(false)
  })

  test('ordinary updates wait; approvals and input are the explicit exception', () => {
    const preferences = { quietHours: overnight('America/New_York') }
    const now = new Date('2026-07-01T03:00:00Z')
    expect(decideActivityDelivery(event(), context({ preferences, now }))).toEqual({
      status: 'deferred',
      reason: 'quiet_hours',
    })
    for (const kind of ['awaiting_approval', 'awaiting_input'] as const)
      expect(decideActivityDelivery(event({ kind }), context({ preferences, now }))).toEqual({
        status: 'actionable',
        reason: 'decision_needed',
      })
  })
})

describe('bounded coalescing', () => {
  test('past the bound ordinary updates wait for one summary; decisions still go out', () => {
    const busy = context({ recentSends: COALESCE_LIMIT })
    expect(decideActivityDelivery(event(), busy)).toEqual({
      status: 'deferred',
      reason: 'coalesced',
    })
    expect(decideActivityDelivery(event({ kind: 'awaiting_input' }), busy).status).toBe(
      'actionable'
    )
  })
})

describe('preview', () => {
  test('notification text is fixed and carries nothing from the task', () => {
    for (const body of Object.values(ACTIVITY_NOTIFICATION_BODIES)) {
      expect(body.length).toBeLessThan(60)
      expect(body).not.toMatch(/token|secret|password|\/Users\/|memory/i)
    }
  })
})
