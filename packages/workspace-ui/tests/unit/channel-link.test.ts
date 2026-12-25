import { expect, test } from 'bun:test'
import { channelLinkGone } from '../../src/channel-link'

test('a link to a deleted or archived conversation is over', () => {
  expect(channelLinkGone({ error: { status: 404 } })).toBe(true)
  expect(channelLinkGone({ error: { status: 403 } })).toBe(true)
  expect(channelLinkGone({ lifecycleState: 'archived' })).toBe(true)
})

test('a link waits for a conversation the list has yet to show, and through a failed read', () => {
  expect(channelLinkGone({})).toBe(false)
  expect(channelLinkGone({ lifecycleState: 'active' })).toBe(false)
  expect(channelLinkGone({ error: new TypeError('Failed to fetch') })).toBe(false)
  expect(channelLinkGone({ error: { status: 503 } })).toBe(false)
})
