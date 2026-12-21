import { sql } from 'drizzle-orm'
import { check, index, integer, jsonb, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { agents } from './agents'
import { timestampColumns } from './conventions'
import { channels } from './conversations'
import { users } from './identity'
import { appSchema } from './schema'
import { workspaces } from './workspaces'

/** A fact's text sealed under the workspace content key, bound to its row id and `agent-memory`. */
export type SealedAgentMemoryText = Readonly<{
  workspaceId: string
  messageId: string
  field: 'agent-memory'
  ckv: number
  nonce: string
  ciphertext: string
}>

/**
 * What an Agent remembers about one person in a signed-in workspace (adea#440): the facts it is given
 * in that person's own chats with it, and the facts it proposed that wait for their review. A row
 * belongs to one person (`owner_user_id`) and one Agent; nobody else reads it, and no other Agent is
 * given it. The text is sealed under the workspace content key, bound to the row's id and the field
 * `agent-memory`: Adea stores it and never holds a key that opens it.
 *
 * A rejected or forgotten row keeps only its id, key and dates, never the text, so a proposal the
 * person already answered is never filed again when its turn is read once more.
 */
export const agentMemory = appSchema.table(
  'agent_memory',
  {
    /** Chosen by the session that sealed the text, which binds the seal to it. */
    id: uuid('id').primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** `pending` waits for review; `active` is given to turns; the others keep no text. */
    status: text('status').$type<'pending' | 'active' | 'rejected' | 'forgotten'>().notNull(),
    revision: integer('revision').default(1).notNull(),
    textSealed: jsonb('text_sealed').$type<SealedAgentMemoryText>(),
    /** `user` (typed in Customize) or `conversation` (proposed in a chat, a Task's or another). */
    sourceKind: text('source_kind').$type<'user' | 'conversation'>().notNull(),
    sourceChannelId: uuid('source_channel_id').references(() => channels.id, {
      onDelete: 'set null',
    }),
    /** The proposal's idempotency key: a turn's intent and its tool call, or a manual save's key. */
    proposalKey: text('proposal_key'),
    ...timestampColumns(),
  },
  (table) => [
    uniqueIndex('agent_memory_owner_key_unique')
      .on(table.agentId, table.ownerUserId, table.proposalKey)
      .where(sql`${table.proposalKey} is not null`),
    index('agent_memory_owner_idx').on(table.workspaceId, table.agentId, table.ownerUserId),
    check(
      'agent_memory_status_known',
      sql`${table.status} in ('pending', 'active', 'rejected', 'forgotten')`
    ),
    check(
      'agent_memory_text_matches_status',
      sql`(${table.status} in ('pending', 'active')) = (${table.textSealed} is not null)`
    ),
    check('agent_memory_source_kind_known', sql`${table.sourceKind} in ('user', 'conversation')`),
    check('agent_memory_revision_positive', sql`${table.revision} >= 1`),
    check(
      'agent_memory_proposal_key_bounded',
      sql`${table.proposalKey} is null or length(${table.proposalKey}) between 1 and 300`
    ),
  ]
)

/**
 * A named model and effort an Agent can run with in a signed-in workspace (adea#437). The model is
 * one of the workspace machine's connections (`connection_ref`, `provider_model`); Adea never holds
 * a key. An Agent picks one (`agents.model_profile_id`); its turns ask for that model and effort
 * unless the person picks another in the composer. Deleting one leaves its Agents on the default.
 */
export const agentModelProfiles = appSchema.table(
  'agent_model_profiles',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    connectionRef: text('connection_ref').notNull(),
    providerModel: text('provider_model').notNull(),
    thinkingLevel: text('thinking_level'),
    revision: integer('revision').default(1).notNull(),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    ...timestampColumns(),
  },
  (table) => [
    uniqueIndex('agent_model_profiles_workspace_name_unique').on(
      table.workspaceId,
      sql`lower(${table.name})`
    ),
    check('agent_model_profiles_name_bounded', sql`length(btrim(${table.name})) between 1 and 40`),
    check(
      'agent_model_profiles_model_bounded',
      sql`length(${table.connectionRef}) between 1 and 200 and length(${table.providerModel}) between 1 and 200`
    ),
    check(
      'agent_model_profiles_thinking_level_known',
      sql`${table.thinkingLevel} is null or ${table.thinkingLevel} in ('off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')`
    ),
    check('agent_model_profiles_revision_positive', sql`${table.revision} >= 1`),
  ]
)
