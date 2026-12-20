import { sql } from 'drizzle-orm'
import { boolean, check, index, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core'

import { entityId, timestampColumns } from './conventions'
import { appSchema } from './schema'

export const users = appSchema.table(
  'users',
  {
    id: entityId(),
    displayName: text('display_name'),
    isTemporary: boolean('is_temporary').default(false).notNull(),
    disabledAt: timestamp('disabled_at', { mode: 'date', withTimezone: true }),
    ...timestampColumns(),
  },
  (table) => [index('users_active_idx').on(table.disabledAt)]
)

/**
 * The account's own profile: the name and photo its person chose in Settings › Account. One row per
 * user, kept apart from `users` so member lists never load a photo. The photo is a small data URL
 * (PNG, JPEG or WebP, at most 512 px square and 256 KB) that the account route checked; the row
 * goes with the account (`on delete cascade`, and account deletion removes it outright).
 */
export const userProfiles = appSchema.table(
  'user_profiles',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    displayName: text('display_name'),
    photo: text('photo'),
    ...timestampColumns(),
  },
  (table) => [
    check(
      'user_profiles_display_name_bounded',
      sql`${table.displayName} is null or (length(${table.displayName}) between 1 and 40)`
    ),
    check(
      'user_profiles_photo_bounded',
      sql`${table.photo} is null or (length(${table.photo}) <= 350000 and ${table.photo} ~ '^data:image/(png|jpeg|webp).base64,')`
    ),
  ]
)

export const temporaryUserSessions = appSchema.table(
  'temporary_user_sessions',
  {
    id: entityId(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    credentialDigest: text('credential_digest').notNull(),
    expiresAt: timestamp('expires_at', { mode: 'date', withTimezone: true }).notNull(),
    claimedAt: timestamp('claimed_at', { mode: 'date', withTimezone: true }),
    claimedByUserId: uuid('claimed_by_user_id').references(() => users.id, {
      onDelete: 'restrict',
    }),
    ...timestampColumns(),
  },
  (table) => [
    unique('temporary_user_sessions_credential_digest_unique').on(table.credentialDigest),
    check(
      'temporary_user_sessions_credential_digest_nonempty',
      sql`length(btrim(${table.credentialDigest})) > 0`
    ),
    check(
      'temporary_user_sessions_claim_consistent',
      sql`(${table.claimedAt} is null) = (${table.claimedByUserId} is null)`
    ),
    index('temporary_user_sessions_user_idx').on(table.userId, table.claimedAt),
    index('temporary_user_sessions_expiry_idx').on(table.expiresAt, table.claimedAt),
  ]
)

export const authIdentities = appSchema.table(
  'auth_identities',
  {
    id: entityId(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    subject: text('subject').notNull(),
    revokedAt: timestamp('revoked_at', { mode: 'date', withTimezone: true }),
    ...timestampColumns(),
  },
  (table) => [
    unique('auth_identities_provider_subject_unique').on(table.provider, table.subject),
    check('auth_identities_provider_nonempty', sql`length(btrim(${table.provider})) > 0`),
    check('auth_identities_subject_nonempty', sql`length(btrim(${table.subject})) > 0`),
    index('auth_identities_user_idx').on(table.userId),
  ]
)
