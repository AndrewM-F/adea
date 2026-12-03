import { expect, test } from 'bun:test'

import { notificationCountLabel } from '../src/components/notifications-control'

// The bell's badge is a corner mark: nothing at zero, the count, or 9+ past nine.
test('the bell counts what needs the person', () => {
  expect(notificationCountLabel(0)).toBeUndefined()
  expect(notificationCountLabel(3)).toBe('3')
  expect(notificationCountLabel(9)).toBe('9')
  expect(notificationCountLabel(12)).toBe('9+')
})
