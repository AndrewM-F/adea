import { sql } from 'drizzle-orm'
import { check, jsonb, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { leadTurnIntents } from './lead-turns'
import { appSchema } from './schema'

/** Final machine refusals are evidence, never successful publication receipts. */
export const leadPublicationRefusals = appSchema.table(
  'lead_publication_refusals',
  {
    intentId: uuid('intent_id')
      .notNull()
      .references(() => leadTurnIntents.id, { onDelete: 'restrict' }),
    subject: text('subject').notNull(),
    dispatchId: text('dispatch_id').notNull(),
    preparationRef: text('preparation_ref').notNull(),
    deviceId: text('device_id').notNull(),
    code: text('code').notNull(),
    reasonCode: text('reason_code').notNull(),
    refusalId: text('refusal_id').notNull(),
    refusedAt: text('refused_at'),
    evidence: jsonb('evidence')
      .$type<{ result: Record<string, unknown>; plaintext: string }>()
      .notNull(),
    recordedAt: timestamp('recorded_at', { mode: 'date', withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.intentId, table.subject] }),
    check(
      'lead_publication_refusals_subject_valid',
      sql`(${table.subject} = 'lead' and ${table.code} = 'PI_LEAD_PUBLICATION_REFUSED') or (${table.subject} ~ '^dlg_[0-9A-HJKMNP-TV-Z]{26}$' and ${table.code} = 'PI_CHILD_PUBLICATION_REFUSED')`
    ),
    check(
      'lead_publication_refusals_digest_valid',
      sql`${table.refusalId} ~ '^sha256:[a-f0-9]{64}$'`
    ),
    check(
      'lead_publication_refusals_reason_valid',
      sql`${table.reasonCode} ~ '^[A-Z][A-Z0-9_]{2,63}$'`
    ),
  ]
)
