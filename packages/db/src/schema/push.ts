import type {
  PushAppChannel,
  PushNoticeKind,
  PushPlatform,
  PushPreferences,
} from '@adea-ai/types/push'
import { sql } from 'drizzle-orm'
import { check, index, integer, jsonb, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core'

import { entityId, timestampColumns } from './conventions'
import { users } from './identity'
import { appSchema } from './schema'
import { workspaces } from './workspaces'

/**
 * A browser or phone that asked for notifications (adea#431): where to send them, and what it asked
 * for. Ending the sign-in it belongs to deletes the row, and so does a push service that says the address is gone. The
 * address lets whoever holds it send an empty push, so no route returns it.
 */
export const pushDevices = appSchema.table(
  'push_devices',
  {
    id: entityId(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The sign-in that registered it. Its id only: the auth service owns the session itself. */
    sessionId: text('session_id'),
    platform: text('platform').$type<PushPlatform>().notNull(),
    /** The Web Push endpoint, the APNs device token or the FCM registration token. */
    address: text('address').notNull(),
    /** Which APNs service the token belongs to. */
    channel: text('channel').$type<PushAppChannel>(),
    preferences: jsonb('preferences').$type<PushPreferences>().notNull(),
    /** The device's own zone, which quiet hours follow when they name none. */
    timeZone: text('time_zone').default('').notNull(),
    /** Ordinary notices held back by quiet hours or the sending limit, waiting for one summary. */
    held: integer('held').default(0).notNull(),
    windowStartedAt: timestamp('window_started_at', { mode: 'date', withTimezone: true }),
    windowSends: integer('window_sends').default(0).notNull(),
    lastSeenAt: timestamp('last_seen_at', { mode: 'date', withTimezone: true })
      .defaultNow()
      .notNull(),
    ...timestampColumns(),
  },
  (table) => [
    // One device belongs to the account that signed in on it last.
    unique('push_devices_address_unique').on(table.address),
    index('push_devices_user_idx').on(table.userId),
    index('push_devices_session_idx').on(table.sessionId),
    index('push_devices_seen_idx').on(table.lastSeenAt),
    index('push_devices_held_idx')
      .on(table.id)
      .where(sql`${table.held} > 0`),
    check('push_devices_platform_known', sql`${table.platform} in ('web', 'ios', 'android')`),
    check('push_devices_address_bounded', sql`length(${table.address}) between 1 and 2048`),
    check(
      'push_devices_channel_ios',
      sql`(${table.platform} = 'ios') = (${table.channel} is not null)`
    ),
    check('push_devices_counts_nonnegative', sql`${table.held} >= 0 and ${table.windowSends} >= 0`),
  ]
)

/**
 * One thing worth telling a person about, once. It holds ids and a kind, never a title or text, and
 * `event_key` is the stable name of the fact, so the same fact seen again after a reconnect, or by a
 * second machine, sends nothing.
 */
export const pushNotices = appSchema.table(
  'push_notices',
  {
    id: entityId(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<PushNoticeKind>().notNull(),
    eventKey: text('event_key').notNull(),
    workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    channelId: text('channel_id'),
    taskId: text('task_id'),
    runtimeSessionId: text('runtime_session_id'),
    createdAt: timestamp('created_at', { mode: 'date', withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { mode: 'date', withTimezone: true }).notNull(),
  },
  (table) => [
    unique('push_notices_event_unique').on(table.userId, table.eventKey),
    index('push_notices_user_idx').on(table.userId, table.createdAt),
    index('push_notices_workspace_idx').on(table.workspaceId),
    index('push_notices_expiry_idx').on(table.expiresAt),
    check('push_notices_event_key_bounded', sql`length(${table.eventKey}) between 1 and 200`),
    check(
      'push_notices_links_bounded',
      sql`coalesce(length(${table.channelId}), 0) <= 128 and coalesce(length(${table.taskId}), 0) <= 128 and coalesce(length(${table.runtimeSessionId}), 0) <= 128`
    ),
  ]
)
