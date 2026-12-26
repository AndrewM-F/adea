import { describe, expect, test } from 'bun:test'

import {
  AGENT_NOTIFICATION_LIMIT,
  agentNotificationChoices,
  defaultAgentNotificationChoices,
  defaultNotificationPreferences,
  defaultQuietHours,
  normalizeNotificationPreferences,
  quietHoursActive,
} from '../src/notification-preferences'

describe('notification preference projection', () => {
  test('defaults missing or malformed preference objects to on', () => {
    for (const value of [undefined, null, false, 'invalid', []]) {
      const preferences = normalizeNotificationPreferences(value)
      expect(preferences).toEqual(defaultNotificationPreferences)
      expect(Object.isFrozen(preferences)).toBe(true)
    }
  })

  test('keeps boolean choices, defaults malformed switches to on, and drops unrelated fields', () => {
    expect(
      normalizeNotificationPreferences({
        notifyApprovals: false,
        notifyFinished: 'no',
        notifyErrors: true,
        notificationSound: null,
        completionSound: 'siren',
        privateNotificationPreviews: false,
      })
    ).toEqual({
      notifyFinished: true,
      notifyApprovals: false,
      notifyInput: true,
      notifyErrors: true,
      notificationSound: true,
      completionSound: 'chime',
      quietHours: defaultQuietHours,
      agentNotifications: {},
    })
  })

  test('keeps valid quiet hours and drops a malformed clock or an unknown zone', () => {
    expect(
      normalizeNotificationPreferences({
        quietHours: { enabled: true, from: '21:30', to: '06:00', timeZone: 'America/Puerto_Rico' },
      }).quietHours
    ).toEqual({ enabled: true, from: '21:30', to: '06:00', timeZone: 'America/Puerto_Rico' })
    expect(
      normalizeNotificationPreferences({
        quietHours: { enabled: 'yes', from: '25:00', to: '7am', timeZone: 'Mars/Olympus' },
      }).quietHours
    ).toEqual(defaultQuietHours)
  })

  test('quiet hours start and end twice when New York repeats the 1 am hour', () => {
    const quiet = { enabled: true, from: '01:00', to: '01:30', timeZone: 'America/New_York' }
    const active = (utc: string) => quietHoursActive(quiet, new Date(utc), 'UTC')

    expect(active('2026-11-01T04:59:00Z')).toBe(false)
    expect(active('2026-11-01T05:00:00Z')).toBe(true)
    expect(active('2026-11-01T05:30:00Z')).toBe(false)
    expect(active('2026-11-01T06:00:00Z')).toBe(true)
    expect(active('2026-11-01T06:30:00Z')).toBe(false)
  })

  test('overnight quiet hours follow the computer across local midnight in Kathmandu', () => {
    const quiet = { enabled: true, from: '23:30', to: '00:30', timeZone: '' }
    const active = (utc: string) => quietHoursActive(quiet, new Date(utc), 'Asia/Kathmandu')

    // Nepal is 5 hours and 45 minutes ahead of UTC.
    expect(active('2026-07-01T17:44:00Z')).toBe(false)
    expect(active('2026-07-01T17:45:00Z')).toBe(true)
    expect(active('2026-07-01T18:15:00Z')).toBe(true)
    expect(active('2026-07-01T18:45:00Z')).toBe(false)
  })

  test('keeps per-agent choices, defaults missing switches, and refuses malformed agent ids', () => {
    const preferences = normalizeNotificationPreferences({
      agentNotifications: {
        'agent-1': { finished: false, readyForReview: 'no', automationFinding: false },
        '../etc': { finished: true },
      },
    })
    expect(preferences.agentNotifications).toEqual({
      'agent-1': { ...defaultAgentNotificationChoices, finished: false },
    })
    expect(agentNotificationChoices(preferences, 'agent-1').finished).toBe(false)
    expect(agentNotificationChoices(preferences, 'agent-2')).toEqual(
      defaultAgentNotificationChoices
    )
    expect(defaultAgentNotificationChoices.finished).toBe(true)
  })

  test('bounds how many agents keep their own choices', () => {
    const many = Object.fromEntries(
      Array.from({ length: AGENT_NOTIFICATION_LIMIT + 5 }, (_, index) => [
        `agent-${index}`,
        { finished: true },
      ])
    )
    const kept = normalizeNotificationPreferences({ agentNotifications: many }).agentNotifications
    expect(Object.keys(kept)).toHaveLength(AGENT_NOTIFICATION_LIMIT)
    expect(kept['agent-0']).toBeUndefined()
  })
})
