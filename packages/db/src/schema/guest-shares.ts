import { sql } from 'drizzle-orm'
import { boolean, check, index, integer, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core'

import { entityId, timestampColumns } from './conventions'
import { channels } from './conversations'
import { users } from './identity'
import { appSchema } from './schema'
import { workspaces } from './workspaces'

/**
 * Guest shares of one conversation (#409): a read-only, time-limited snapshot the owner chose and
 * sealed on their own device with a key that rides only in the link's fragment. Adea keeps the
 * ciphertext, the capability token as a SHA-256 digest, the one guest browser it is bound to (also a
 * digest), expiry, revocation and a small audit trail. It never keeps the snapshot readable, never
 * enrolls the guest in the workspace and grants no device, file, settings or execution authority.
 * Revoking clears the ciphertext at once.
 */
export const conversationGuestShares = appSchema.table(
  'conversation_guest_shares',
  {
    id: entityId(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** SHA-256 (hex) of the capability token in the link; the token itself is never kept. */
    tokenDigest: text('token_digest').notNull(),
    /** SHA-256 (hex) of the first guest browser's binding secret; null until first opened. */
    guestBindingDigest: text('guest_binding_digest'),
    /** The sealed snapshot (base64url AES-GCM); null once revoked or expired and swept. */
    sealed: text('sealed'),
    /** Whether the guest may leave suggestions for the owner to review. */
    allowFeedback: boolean('allow_feedback').default(false).notNull(),
    expiresAt: timestamp('expires_at', { mode: 'date', withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { mode: 'date', withTimezone: true }),
    firstOpenedAt: timestamp('first_opened_at', { mode: 'date', withTimezone: true }),
    lastOpenedAt: timestamp('last_opened_at', { mode: 'date', withTimezone: true }),
    openCount: integer('open_count').default(0).notNull(),
    /** Opens refused for a wrong browser binding; past the bound the share closes. */
    refusedOpens: integer('refused_opens').default(0).notNull(),
    ...timestampColumns(),
  },
  (table) => [
    unique('conversation_guest_shares_token_unique').on(table.tokenDigest),
    index('conversation_guest_shares_channel_idx').on(table.workspaceId, table.channelId),
    // The live and daily caps count a person's shares across workspaces (`shareCounts`); the
    // workspace's side of that count rides the channel index above.
    index('conversation_guest_shares_owner_idx').on(table.ownerUserId),
    // The sweep's first pass: expired shares that still hold ciphertext.
    index('conversation_guest_shares_sealed_expiry_idx')
      .on(table.expiresAt)
      .where(sql`${table.sealed} is not null`),
    // The sweep's last pass: rows whose share ended past the retention window.
    index('conversation_guest_shares_ended_idx').using(
      'btree',
      sql`coalesce(${table.revokedAt}, ${table.expiresAt})`
    ),
    check('conversation_guest_shares_token_digest', sql`${table.tokenDigest} ~ '^[0-9a-f]{64}$'`),
    check(
      'conversation_guest_shares_binding_digest',
      sql`${table.guestBindingDigest} is null or ${table.guestBindingDigest} ~ '^[0-9a-f]{64}$'`
    ),
    check(
      'conversation_guest_shares_sealed_bound',
      sql`${table.sealed} is null or (char_length(${table.sealed}) between 1 and 400000 and ${table.sealed} ~ '^[A-Za-z0-9_-]+$')`
    ),
    check(
      'conversation_guest_shares_revoked_cleared',
      sql`${table.revokedAt} is null or ${table.sealed} is null`
    ),
    check(
      'conversation_guest_shares_counts',
      sql`${table.openCount} >= 0 and ${table.refusedOpens} >= 0`
    ),
  ]
)

export const conversationGuestFeedbackState = appSchema.enum('conversation_guest_feedback_state', [
  // Waiting for the owner; nothing was sent anywhere.
  'pending',
  // The owner put it in their own draft. Sending it is the owner's own turn.
  'used',
  'dismissed',
])

/**
 * A suggestion a guest left on a share that allows it (#409 phase 2), sealed in the guest's browser
 * with the share's fragment key. It waits for the owner, who alone can turn it into a draft; it is
 * never sent to a model, never runs and never answers an approval.
 */
export const conversationGuestFeedback = appSchema.table(
  'conversation_guest_feedback',
  {
    id: entityId(),
    shareId: uuid('share_id')
      .notNull()
      .references(() => conversationGuestShares.id, { onDelete: 'cascade' }),
    sealed: text('sealed').notNull(),
    state: conversationGuestFeedbackState('state').default('pending').notNull(),
    decidedAt: timestamp('decided_at', { mode: 'date', withTimezone: true }),
    ...timestampColumns(),
  },
  (table) => [
    index('conversation_guest_feedback_share_idx').on(table.shareId, table.state),
    check(
      'conversation_guest_feedback_sealed_bound',
      sql`char_length(${table.sealed}) between 1 and 12000 and ${table.sealed} ~ '^[A-Za-z0-9_-]+$'`
    ),
  ]
)

/**
 * A workspace's own switch for guest links (#409 F5). No row means the links are allowed, as they
 * were before the switch existed. An owner or admin turns them off; that stops every live link in
 * the workspace at once and refuses new ones until they turn it back on.
 */
export const workspaceGuestSharePolicies = appSchema.table('workspace_guest_share_policies', {
  workspaceId: uuid('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  guestSharesEnabled: boolean('guest_shares_enabled').default(true).notNull(),
  updatedByUserId: uuid('updated_by_user_id').references(() => users.id, {
    onDelete: 'set null',
  }),
  ...timestampColumns(),
})

export const conversationGuestShareEventKind = appSchema.enum(
  'conversation_guest_share_event_kind',
  [
    // An owner made a link.
    'created',
    // The link was opened for the first time, which bound it to one browser.
    'opened',
    // The owner, a workspace change (archive, removal, deletion, the switch) or account deletion
    // stopped the link.
    'revoked',
    // The link closed itself after too many opens from other browsers.
    'closed',
    // An owner or admin turned guest links off or on for the workspace.
    'disabled',
    'enabled',
  ]
)

/**
 * The workspace's audit trail of guest links (#409 F5): who made, opened, stopped or closed which
 * link, and who switched links off or on. It holds ids and times only, never a token, key or
 * snapshot, and outlives the share's own row (no foreign key to it) until the sweep drops it after
 * GUEST_SHARE_EVENT_RETENTION_MS. Owners and admins read it from workspace settings.
 */
export const conversationGuestShareEvents = appSchema.table(
  'conversation_guest_share_events',
  {
    id: entityId(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** The link it is about; null for the workspace switch. */
    shareId: uuid('share_id'),
    /** Who made the link, while that account exists. */
    ownerUserId: uuid('owner_user_id').references(() => users.id, { onDelete: 'set null' }),
    /** Who did it, when a signed-in person did; null for a guest or the relay itself. */
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    kind: conversationGuestShareEventKind('kind').notNull(),
    createdAt: timestamp('created_at', { mode: 'date', withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('conversation_guest_share_events_workspace_idx').on(table.workspaceId, table.createdAt),
    index('conversation_guest_share_events_created_idx').on(table.createdAt),
  ]
)
