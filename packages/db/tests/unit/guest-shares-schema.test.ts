import { expect, test } from 'bun:test'

import { getTableConfig } from 'drizzle-orm/pg-core'

import {
  conversationGuestFeedback,
  conversationGuestShares,
  conversationGuestShareEvents,
  workspaceGuestSharePolicies,
} from '../../src/schema/guest-shares'

test('guest shares keep unique token digests and delete dependent feedback with the share', () => {
  const shares = getTableConfig(conversationGuestShares)
  expect(shares.uniqueConstraints.map(({ columns }) => columns.map(({ name }) => name))).toEqual([
    ['token_digest'],
  ])
  expect(shares.checks.map(({ name }) => name)).toContain(
    'conversation_guest_shares_revoked_cleared'
  )
  expect(shares.foreignKeys.map(({ onDelete }) => onDelete)).toEqual([
    'cascade',
    'cascade',
    'cascade',
  ])

  expect(
    shares.foreignKeys.map((key) => getTableConfig(key.reference().foreignTable).name)
  ).toEqual(['workspaces', 'channels', 'users'])

  const feedback = getTableConfig(conversationGuestFeedback)
  expect(feedback.foreignKeys).toHaveLength(1)
  expect(feedback.foreignKeys[0]?.onDelete).toBe('cascade')
  expect(feedback.foreignKeys[0]?.reference().foreignTable).toBe(conversationGuestShares)
  expect(feedback.checks.map(({ name }) => name)).toContain(
    'conversation_guest_feedback_sealed_bound'
  )
})

test('guest-link policy belongs to one workspace and retains no deleted editor reference', () => {
  const policy = getTableConfig(workspaceGuestSharePolicies)
  expect(workspaceGuestSharePolicies.workspaceId.primary).toBe(true)
  expect(workspaceGuestSharePolicies.guestSharesEnabled.default).toBe(true)
  expect(
    policy.foreignKeys.map((key) => [
      getTableConfig(key.reference().foreignTable).name,
      key.onDelete,
    ])
  ).toEqual([
    ['workspaces', 'cascade'],
    ['users', 'set null'],
  ])
})

test('guest-share audit indexes preserve workspace lookups and retention sweeps', () => {
  const events = getTableConfig(conversationGuestShareEvents)
  expect(events.indexes.map((index) => index.config.name)).toEqual([
    'conversation_guest_share_events_workspace_idx',
    'conversation_guest_share_events_created_idx',
  ])
  expect(
    events.foreignKeys.map((key) => [
      getTableConfig(key.reference().foreignTable).name,
      key.onDelete,
    ])
  ).toEqual([
    ['workspaces', 'cascade'],
    ['users', 'set null'],
    ['users', 'set null'],
  ])
  expect(conversationGuestShareEvents.shareId.notNull).toBe(false)
})
