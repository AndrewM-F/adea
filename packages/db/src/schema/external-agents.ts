import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core'

import { agents } from './agents'
import { entityId, timestampColumns } from './conventions'
import { users } from './identity'
import { appSchema } from './schema'
import { workspaces } from './workspaces'

/**
 * External durable agents (#387): an agent that lives with its provider (a Grok Bot, an OpenAI
 * dot) and talks to one person's Adea chat. Adea's server is only the relay the provider can reach:
 * it keeps the link, a short-lived claim per message, and each reply sealed to the person's device
 * until that device takes it. It never keeps message or reply text readable, and it never holds a
 * provider key. The chat, its transcript and the participant stay on the device.
 */
export const externalAgentProvider = appSchema.enum('external_agent_provider', [
  'grok_bot',
  'openai_dot',
])

export const externalAgentConnectionState = appSchema.enum('external_agent_connection_state', [
  // Linked, but no reply has come back yet: not ready until a real round trip.
  'pending',
  'ready',
  'revoked',
])

export const externalAgentDeliveryPurpose = appSchema.enum('external_agent_delivery_purpose', [
  'message',
  // The connect round trip: the agent answers it to prove the link works.
  'ping',
])

export const externalAgentDeliveryState = appSchema.enum('external_agent_delivery_state', [
  // Recorded before it is dispatched, so a retry is the same delivery.
  'queued',
  // The provider took the request (a 2xx); its agent has not answered yet.
  'sent',
  'failed',
  'answered',
  'cancelled',
])

export const externalAgentConnections = appSchema.table(
  'external_agent_connections',
  {
    id: entityId(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: externalAgentProvider('provider').notNull(),
    state: externalAgentConnectionState('state').default('pending').notNull(),
    /** SHA-256 (hex) of the connector token the provider presents; the token itself is never kept. */
    tokenDigest: text('token_digest').notNull(),
    /** The device's X25519 public key (base64url) every reply is sealed to. */
    recipientKey: text('recipient_key').notNull(),
    /** Display only: what the provider calls its agent. Never authorizes anything. */
    label: text('label').notNull(),
    readyAt: timestamp('ready_at', { mode: 'date', withTimezone: true }),
    revokedAt: timestamp('revoked_at', { mode: 'date', withTimezone: true }),
    ...timestampColumns(),
  },
  (table) => [
    unique('external_agent_connections_token_unique').on(table.tokenDigest),
    index('external_agent_connections_user_idx').on(table.userId),
    check('external_agent_connections_token_digest', sql`${table.tokenDigest} ~ '^[0-9a-f]{64}$'`),
    check(
      'external_agent_connections_recipient_key',
      sql`${table.recipientKey} ~ '^[A-Za-z0-9_-]{43}$'`
    ),
    check('external_agent_connections_label', sql`char_length(${table.label}) between 1 and 80`),
    check(
      'external_agent_connections_revoked',
      sql`(${table.state} = 'revoked') = (${table.revokedAt} is not null)`
    ),
  ]
)

export const externalAgentDeliveries = appSchema.table(
  'external_agent_deliveries',
  {
    id: entityId(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => externalAgentConnections.id, { onDelete: 'cascade' }),
    /** The device's own key for what it sends (its message id), so a retry is the same delivery. */
    deliveryKey: text('delivery_key').notNull(),
    purpose: externalAgentDeliveryPurpose('purpose').notNull(),
    /** The chat's provider-neutral reference, `conv_` and 64 hex. */
    conversationRef: text('conversation_ref').notNull(),
    /** SHA-256 (hex) of the claim handed to the agent with the message; the claim is never kept. */
    claimDigest: text('claim_digest').notNull(),
    state: externalAgentDeliveryState('state').default('queued').notNull(),
    failureCode: text('failure_code'),
    /** After this a reply still lands, marked late; the claim itself dies at `claim_expires_at`. */
    answerDueAt: timestamp('answer_due_at', { mode: 'date', withTimezone: true }).notNull(),
    claimExpiresAt: timestamp('claim_expires_at', { mode: 'date', withTimezone: true }).notNull(),
    ...timestampColumns(),
  },
  (table) => [
    unique('external_agent_deliveries_key_unique').on(table.connectionId, table.deliveryKey),
    unique('external_agent_deliveries_claim_unique').on(table.claimDigest),
    check('external_agent_deliveries_key', sql`${table.deliveryKey} ~ '^[A-Za-z0-9._:-]{1,128}$'`),
    check(
      'external_agent_deliveries_conversation_ref',
      sql`${table.conversationRef} ~ '^conv_[a-f0-9]{64}$'`
    ),
    check('external_agent_deliveries_claim_digest', sql`${table.claimDigest} ~ '^[0-9a-f]{64}$'`),
    check(
      'external_agent_deliveries_failure',
      sql`(${table.state} = 'failed') = (${table.failureCode} is not null)`
    ),
    check(
      'external_agent_deliveries_due_order',
      sql`${table.answerDueAt} <= ${table.claimExpiresAt}`
    ),
  ]
)

export const externalAgentReplies = appSchema.table(
  'external_agent_replies',
  {
    id: entityId(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => externalAgentConnections.id, { onDelete: 'cascade' }),
    deliveryId: uuid('delivery_id')
      .notNull()
      .references(() => externalAgentDeliveries.id, { onDelete: 'cascade' }),
    /** The agent's own id for its reply; a repeat of the same id is the same reply. */
    replyId: text('reply_id').notNull(),
    /** HPKE-sealed to the recipient key (base64url). Cleared when acknowledged, retaining the reply id. */
    sealed: jsonb('sealed').$type<{ enc: string; ciphertext: string }>(),
    late: boolean('late').default(false).notNull(),
    createdAt: timestamp('created_at', { mode: 'date', withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('external_agent_replies_reply_unique').on(table.connectionId, table.replyId),
    index('external_agent_replies_connection_idx').on(table.connectionId, table.createdAt),
    check('external_agent_replies_reply_id', sql`${table.replyId} ~ '^[A-Za-z0-9._:-]{1,128}$'`),
  ]
)

/**
 * OAuth clients a provider registered for itself (RFC 7591) to sign in to Adea's MCP server: an
 * OpenAI dot's plugin, or a Grok connector that uses OAuth. Public clients only (PKCE, no secret).
 * The id is derived from the redirect URIs, so the same client registering again is the same row.
 */
export const externalAgentOAuthClients = appSchema.table(
  'external_agent_oauth_clients',
  {
    clientId: text('client_id').primaryKey(),
    clientName: text('client_name').notNull(),
    redirectUris: jsonb('redirect_uris').$type<string[]>().notNull(),
    createdAt: timestamp('created_at', { mode: 'date', withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check('external_agent_oauth_clients_id', sql`${table.clientId} ~ '^xcl_[a-f0-9]{40}$'`),
    check(
      'external_agent_oauth_clients_name',
      sql`char_length(${table.clientName}) between 1 and 120`
    ),
  ]
)

export const externalAgentOAuthGrantKind = appSchema.enum('external_agent_oauth_grant_kind', [
  // A one-time authorization code, good for minutes.
  'code',
  'access',
  'refresh',
])

/**
 * What the OAuth flow issued for one link: codes, access and refresh tokens, each kept only as its
 * SHA-256. Revoking the link deletes them.
 */
export const externalAgentOAuthGrants = appSchema.table(
  'external_agent_oauth_grants',
  {
    id: entityId(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => externalAgentConnections.id, { onDelete: 'cascade' }),
    clientId: text('client_id')
      .notNull()
      .references(() => externalAgentOAuthClients.clientId, { onDelete: 'cascade' }),
    kind: externalAgentOAuthGrantKind('kind').notNull(),
    tokenDigest: text('token_digest').notNull(),
    /** A code only: the redirect URI and PKCE challenge it was issued for. */
    redirectUri: text('redirect_uri'),
    codeChallenge: text('code_challenge'),
    expiresAt: timestamp('expires_at', { mode: 'date', withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { mode: 'date', withTimezone: true }),
    createdAt: timestamp('created_at', { mode: 'date', withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('external_agent_oauth_grants_token_unique').on(table.tokenDigest),
    index('external_agent_oauth_grants_connection_idx').on(table.connectionId),
    check('external_agent_oauth_grants_digest', sql`${table.tokenDigest} ~ '^[0-9a-f]{64}$'`),
    check(
      'external_agent_oauth_grants_code_fields',
      sql`(${table.kind} = 'code') = (${table.redirectUri} is not null and ${table.codeChallenge} is not null)`
    ),
  ]
)

/**
 * An OpenAI dot's MCP Events subscription. The relay checked its callback with a challenge, then
 * sealed the callback URL and signing secret to the person's device: only that device can open
 * them and post an event. The relay keeps the seal, the callback's hash (to know a callback it
 * already checked) and when the subscription ends.
 */
export const externalAgentSubscriptions = appSchema.table(
  'external_agent_subscriptions',
  {
    /** `sub_` and 40 hex, derived from the link, callback, event and its arguments. */
    id: text('id').primaryKey(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => externalAgentConnections.id, { onDelete: 'cascade' }),
    eventName: text('event_name').notNull(),
    callbackDigest: text('callback_digest').notNull(),
    sealed: jsonb('sealed').$type<{ enc: string; ciphertext: string }>().notNull(),
    refreshBefore: timestamp('refresh_before', { mode: 'date', withTimezone: true }).notNull(),
    verifiedAt: timestamp('verified_at', { mode: 'date', withTimezone: true }).notNull(),
    ...timestampColumns(),
  },
  (table) => [
    index('external_agent_subscriptions_connection_idx').on(table.connectionId),
    check('external_agent_subscriptions_id', sql`${table.id} ~ '^sub_[a-f0-9]{40}$'`),
    check(
      'external_agent_subscriptions_callback_digest',
      sql`${table.callbackDigest} ~ '^[0-9a-f]{64}$'`
    ),
  ]
)

/**
 * A workspace agent that is one of the person's external agents, in a signed-in workspace. The
 * agent row is pinned to the device lead profile and never takes a lead turn: the desktop that made
 * the link carries its messages to the provider and posts the provider's replies as the agent,
 * sealed under the workspace content key. One link names at most one workspace agent, and only the
 * link's owner can mark it set up or post its replies.
 */
export const externalAgentBindings = appSchema.table(
  'external_agent_bindings',
  {
    agentId: uuid('agent_id')
      .primaryKey()
      .references(() => agents.id, { onDelete: 'cascade' }),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => externalAgentConnections.id, { onDelete: 'cascade' }),
    /** The person finished the provider's side (its webhook or its event subscription). */
    setupDone: boolean('setup_done').default(false).notNull(),
    ...timestampColumns(),
  },
  (table) => [
    unique('external_agent_bindings_connection_unique').on(table.connectionId),
    index('external_agent_bindings_workspace_idx').on(table.workspaceId),
  ]
)

/**
 * A short-lived copy of a file the person attached in an external-agent chat, uploaded by their
 * desktop so the agent can download it. Readable by octy.ink while it is kept. Deleted by the
 * sweep after `expires_at` (about 15 minutes), not on the first download, so a retry still works.
 */
export const externalAgentSharedFiles = appSchema.table(
  'external_agent_shared_files',
  {
    id: entityId(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => externalAgentConnections.id, { onDelete: 'cascade' }),
    /** SHA-256 (hex) of the download token in the URL; the token itself is never kept. */
    tokenDigest: text('token_digest').notNull(),
    name: text('name').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    /** The file bytes, base64. */
    content: text('content').notNull(),
    expiresAt: timestamp('expires_at', { mode: 'date', withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { mode: 'date', withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('external_agent_shared_files_token_unique').on(table.tokenDigest),
    index('external_agent_shared_files_connection_idx').on(table.connectionId),
    index('external_agent_shared_files_expiry_idx').on(table.expiresAt),
    check('external_agent_shared_files_token_digest', sql`${table.tokenDigest} ~ '^[0-9a-f]{64}$'`),
    check(
      'external_agent_shared_files_size',
      sql`${table.sizeBytes} >= 0 and ${table.sizeBytes} <= 26214400`
    ),
  ]
)
