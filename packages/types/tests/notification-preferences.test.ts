import { describe, expect, test } from 'bun:test'

import {
  defaultNotificationPreferences,
  normalizeNotificationPreferences,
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
    })
  })
})
