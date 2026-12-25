// This machine's own conversation store: channels, messages, lead turns and read state, in a
// SQLite file under the app data directory. It is the source of truth for the personal workspace's
// Agent view, so conversations work with no account and no network. Message bodies are stored only
// sealed (under this machine's content key), exactly as the hosted store keeps them, so a signed-in
// machine can later copy them to Adea without ever holding plaintext there.
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { goodCopyPath, placeGoodCopy, removeStore, setAsideStore } from '../store-good-copy'
import type {
  ChannelBinding,
  ChannelDelivery,
  MessagingActivity,
  MessagingReceipt,
  MessagingBinding,
  TelegramBinding,
} from './messaging/contract'
import type { Scope } from '../../../../../packages/types/src/dev-runtime'

import type {
  ChannelSummary,
  ConversationParticipantRef,
  MessageBodyStatus,
  MessageSenderRef,
  ProjectSummary,
  SealedMessageBody,
  TaskSummary,
} from '../../../../../packages/types/src/index'

export type ProjectChannelBinding = Readonly<{ scope: Scope; projectId: string; primary: boolean }>

export type StoredChannel = Readonly<{
  id: string
  kind: ChannelSummary['kind']
  title: string
  agentId: string | null
  version: number
  lifecycleState: ChannelSummary['lifecycleState']
  visibility: ChannelSummary['visibility']
  sortOrder: number
  createdAt: string
  updatedAt: string
  /** The key the creating request carried, so a repeat converges on one channel. */
  idempotencyKey: string | null
}>

export type StoredMessage = Readonly<{
  id: string
  channelId: string
  sequence: number
  sender: MessageSenderRef
  bodySealed: SealedMessageBody | null
  bodyStatus: MessageBodyStatus | null
  mentions: readonly ConversationParticipantRef[]
  replyToMessageId: string | null
  threadRootMessageId: string | null
  version: number
  deleted: boolean
  deletedAt: string | null
  editedAt: string | null
  createdAt: string
  updatedAt: string
  idempotencyKey: string | null
}>

export type StoredLeadTurn = Readonly<{
  intentId: string
  channelId: string
  messageId: string
  /**
   * The agent that takes the turn. Set for a group's turns, where each addressed agent takes its
   * own turn for the same message; null for a direct conversation's, whose agent is the channel's.
   */
  agentId?: string | null
  /** The product projection the client reads (`ApiLeadTurnStatus`), kept as JSON. */
  status: Record<string, unknown>
  /** The requested model picks and Mode the turn was composed with, if any. */
  requested: Record<string, unknown> | null
  /**
   * The directly paired machine the turn runs on, or null for this machine's own host. Fixed at
   * admission: the turn continues and publishes there even after the person picks another host.
   */
  host?: string | null
  /** History imported from a Home backup carries no execution authority. */
  restored?: boolean
  /**
   * The whole prompt the turn's host is given (the agent, what it keeps, the conversation so far
   * and the message), sealed under this machine's key. Written once, when the turn is first handed
   * to its host, so every later delivery of the same intent carries the same prompt.
   */
  promptSealed?: SealedMessageBody
  /**
   * What the turn's intent carries sealed for its host, beside the prompt: the prompt sealed again
   * for a host that serves another workspace, and, for a host that keeps each conversation's
   * session, the conversation's reference and the agent's instructions. Kept with the prompt, so
   * every later delivery of the same intent is the same intent.
   */
  delivery?: LeadTurnDelivery
  admittedAt: string
}>

type Seal = Readonly<{ ckv: number; nonce: string; ciphertext: string }>

/** What a turn's intent carries sealed for its host, beside the prompt this machine keeps. */
export type LeadTurnDelivery = Readonly<{
  hostPrompt?: Seal
  conversationRef?: string
  sealedContext?: Seal
  /** The newest answer of another agent that a group turn's prompt holds, by its place. */
  groupSeen?: number
}>

/**
 * A named agent this machine runs besides its lead (Octy). Its identity and instructions are its
 * own; every turn it takes runs on this machine's Pi host like the lead's, introduced by them.
 */
export type StoredAgent = Readonly<{
  id: string
  name: string
  /** What the person told the agent it does; its turns are introduced by it. */
  roleSummary: string | null
  /** `draft`: imported from a setup and not enabled yet; it takes no turns (#443). */
  lifecycleState: 'active' | 'archived' | 'draft'
  revision: number
  sortOrder: number
  createdAt: string
  updatedAt: string
  idempotencyKey: string | null
}>

/**
 * One fact an agent keeps across all of its conversations. Text is sealed; the agent it belongs to
 * is the only one whose turns are given it.
 */
export type StoredAgentMemory = Readonly<{
  id: string
  agentId: string
  textSealed: SealedMessageBody
  /** The conversation message it was saved from, if any. */
  sourceMessageId: string | null
  createdAt: string
  idempotencyKey: string | null
  /**
   * `active` is memory the agent is given; `pending` is a fact the agent proposed that the person
   * has not reviewed yet, given to no turn. A row from before proposals is `active`.
   */
  status: StoredAgentMemoryStatus
  /** Bumped by every reviewed or manual change, so a stale review or edit refuses. */
  revision: number
  /** Where the fact came from, recorded by the path that wrote it (never by caller input). */
  sourceKind: StoredAgentMemorySourceKind
  /** The conversation a proposal came from, if any. */
  sourceChannelId: string | null
  /** The task a proposal came from, if any. */
  sourceTaskId: string | null
  updatedAt: string
}>

/** One saved revision of an agent's profile settings, sealed (its instructions are the person's). */
export type StoredAgentProfile = Readonly<{
  agentId: string
  revision: number
  bodySealed: SealedMessageBody
  createdAt: string
}>
export type StoredAgentMemoryStatus = 'active' | 'pending'
/** `user`: written by the person; `message`: saved from a message; `conversation`/`task`: proposed by the agent. */
export type StoredAgentMemorySourceKind = 'user' | 'message' | 'conversation' | 'task'

export type StoredReadState = Readonly<{
  channelId: string
  lastReadSequence: number
  manuallyUnread: boolean
  readAt: string | null
  updatedAt: string | null
}>

/**
 * An agent that lives with a provider (a Grok Bot, an OpenAI dot), linked through Adea's relay
 * (#387). The agent row is an ordinary named agent; this is its link. The device's reply key and the
 * provider's webhook key are in the OS credential store, never here.
 */
export type StoredExternalLink = Readonly<{
  agentId: string
  /** Signed-in links only: the Adea workspace the agent is in. */
  workspaceId?: string
  connectionId: string
  provider: 'grok_bot' | 'openai_dot'
  /** pending until the agent answered a ping through the relay; revoked once unlinked. */
  state: 'pending' | 'ready' | 'revoked'
  /** Whether the provider's webhook (Grok) is saved, so messages can be sent to it. */
  webhookSet: boolean
  createdAt: string
  updatedAt: string
}>

/** One message (or ping) handed to an external agent, recorded before it is sent. */
export type StoredExternalDelivery = Readonly<{
  deliveryKey: string
  agentId: string
  connectionId: string
  channelId: string | null
  messageId: string | null
  purpose: 'message' | 'ping'
  /** The claim the agent answers with; the relay keeps only its hash. */
  claim: string
  state: 'queued' | 'sent' | 'failed' | 'answered' | 'cancelled'
  failureCode: string | null
  late: boolean
  attempts: number
  createdAt: string
  updatedAt: string
}>

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  summary TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, id)
);
-- The local Home's task board. A task is kept whole as its product summary, like a project; the
-- creating request's key makes a repeated create converge on one task.
CREATE TABLE IF NOT EXISTS tasks (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  summary TEXT NOT NULL,
  idempotency_key TEXT,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, idempotency_key)
);
-- What each keyed task write did, recorded with the write itself, so a retried command (its
-- response lost) gets the same answer instead of a version conflict, as on Adea.
CREATE TABLE IF NOT EXISTS task_mutations (
  workspace_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  task_id TEXT NOT NULL,
  command TEXT NOT NULL,
  result TEXT NOT NULL,
  PRIMARY KEY (workspace_id, idempotency_key)
);
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  agent_id TEXT,
  version INTEGER NOT NULL,
  lifecycle_state TEXT NOT NULL,
  visibility TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  idempotency_key TEXT UNIQUE
);
CREATE TABLE IF NOT EXISTS project_channel_bindings (
  channel_id TEXT PRIMARY KEY REFERENCES channels(id),
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  binding TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_channel_owners ON project_channel_bindings (workspace_id, project_id);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id),
  sequence INTEGER NOT NULL,
  sender TEXT NOT NULL,
  body_sealed TEXT,
  body_status TEXT,
  mentions TEXT NOT NULL,
  reply_to_message_id TEXT,
  thread_root_message_id TEXT,
  version INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT,
  edited_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  idempotency_key TEXT,
  UNIQUE (channel_id, sequence),
  UNIQUE (channel_id, idempotency_key)
);
-- A page of the main timeline or of one thread: channel, thread root (NULL for the timeline), then
-- order. Paging by channel and sequence alone uses the UNIQUE (channel_id, sequence) index, which
-- is why the older messages_by_channel index on the same columns is dropped below.
CREATE INDEX IF NOT EXISTS messages_by_thread ON messages (channel_id, thread_root_message_id, sequence);
DROP INDEX IF EXISTS messages_by_channel;
-- An agent's answer to one message, found without reading the channel.
CREATE INDEX IF NOT EXISTS messages_by_reply ON messages (reply_to_message_id)
  WHERE reply_to_message_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS lead_turns (
  intent_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id),
  message_id TEXT NOT NULL,
  status TEXT NOT NULL,
  requested TEXT,
  admitted_at TEXT NOT NULL,
  created_seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS lead_turns_by_channel ON lead_turns (channel_id, created_seq);
CREATE INDEX IF NOT EXISTS lead_turns_by_message ON lead_turns (message_id);
CREATE TABLE IF NOT EXISTS restored_home_history (
  workspace_id TEXT PRIMARY KEY,
  seal TEXT NOT NULL
);
-- Named agents besides the lead. The lead (Octy) is not a row: it always exists.
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role_summary TEXT,
  lifecycle_state TEXT NOT NULL,
  revision INTEGER NOT NULL,
  sort_order INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  idempotency_key TEXT UNIQUE
);
-- What each agent keeps across its conversations (the lead's rows use the lead's id).
CREATE TABLE IF NOT EXISTS agent_memory (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  text_sealed TEXT NOT NULL,
  source_message_id TEXT,
  created_at TEXT NOT NULL,
  idempotency_key TEXT,
  UNIQUE (agent_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS agent_memory_by_agent ON agent_memory (agent_id, created_at);
-- Each agent's profile settings, one row per saved revision (the lead's rows use the lead's id). A
-- revision is never changed: a turn keeps the one it was admitted with.
CREATE TABLE IF NOT EXISTS agent_profiles (
  agent_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  body_sealed TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, revision)
);
-- Channel authority is device-local. Bot credentials are kept separately in the OS vault.
CREATE TABLE IF NOT EXISTS messaging_bindings (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL UNIQUE,
  bot_id INTEGER NOT NULL UNIQUE,
  body TEXT NOT NULL,
  activity TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messaging_receipts (
  binding_id TEXT NOT NULL REFERENCES messaging_bindings(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL,
  state TEXT NOT NULL,
  PRIMARY KEY (binding_id, message_id)
);
-- Slack and Discord pairings through the same gateway, one per agent and provider. Telegram keeps
-- its own table above unchanged, so its saved pairings carry over with nothing to redo.
CREATE TABLE IF NOT EXISTS messaging_channel_bindings (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  account_id TEXT NOT NULL,
  body TEXT NOT NULL,
  activity TEXT NOT NULL,
  UNIQUE (agent_id, provider),
  UNIQUE (provider, account_id)
);
-- One row per provider message the gateway admitted: its identity (the dedupe key), the delivery
-- that carried it, its origin and reply target, and the binding revision it was admitted at.
CREATE TABLE IF NOT EXISTS messaging_channel_deliveries (
  binding_id TEXT NOT NULL REFERENCES messaging_channel_bindings(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  event_id TEXT,
  conversation_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  reply_target TEXT,
  binding_revision INTEGER NOT NULL,
  state TEXT NOT NULL,
  admitted_at INTEGER NOT NULL,
  PRIMARY KEY (binding_id, message_id)
);
-- An agent that lives with a provider, linked through Adea's relay (#387); keys are in the keychain.
CREATE TABLE IF NOT EXISTS external_agent_links (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id),
  connection_id TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL,
  state TEXT NOT NULL,
  webhook_set INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- What was handed to an external agent, recorded before it is sent, and what became of it.
CREATE TABLE IF NOT EXISTS external_agent_deliveries (
  delivery_key TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  connection_id TEXT NOT NULL,
  channel_id TEXT REFERENCES channels(id),
  message_id TEXT,
  purpose TEXT NOT NULL,
  claim TEXT NOT NULL,
  state TEXT NOT NULL,
  failure_code TEXT,
  late INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS external_agent_deliveries_by_channel
  ON external_agent_deliveries (channel_id, created_at);
CREATE INDEX IF NOT EXISTS external_agent_deliveries_open ON external_agent_deliveries (state);
-- The same, for links made from this machine in a signed-in workspace (the agent and its chat are
-- Adea's there): the workspace is kept with the link, and nothing points at this machine's rows.
CREATE TABLE IF NOT EXISTS cloud_external_links (
  agent_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  connection_id TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL,
  state TEXT NOT NULL,
  webhook_set INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cloud_external_deliveries (
  delivery_key TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  channel_id TEXT,
  message_id TEXT,
  purpose TEXT NOT NULL,
  claim TEXT NOT NULL,
  state TEXT NOT NULL,
  failure_code TEXT,
  late INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS cloud_external_deliveries_by_channel
  ON cloud_external_deliveries (channel_id, created_at);
CREATE INDEX IF NOT EXISTS cloud_external_deliveries_open ON cloud_external_deliveries (state);
-- Replies already handled by this device, awaiting removal from the relay. No content is stored.
CREATE TABLE IF NOT EXISTS external_reply_acknowledgements (
  connection_id TEXT NOT NULL,
  reply_id TEXT NOT NULL,
  PRIMARY KEY (connection_id, reply_id)
);
-- A group's agents, in the order they were chosen. A direct conversation's one agent is its
-- channel's agent_id; the person who owns this machine is in every conversation and not listed.
CREATE TABLE IF NOT EXISTS channel_agents (
  channel_id TEXT NOT NULL REFERENCES channels(id),
  agent_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (channel_id, agent_id)
);
-- The agents a person's group message addressed, in the order they were named. Only they run.
CREATE TABLE IF NOT EXISTS message_addresses (
  message_id TEXT PRIMARY KEY REFERENCES messages(id),
  channel_id TEXT NOT NULL REFERENCES channels(id),
  agent_ids TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS read_state (
  channel_id TEXT PRIMARY KEY REFERENCES channels(id),
  last_read_sequence INTEGER NOT NULL,
  manually_unread INTEGER NOT NULL DEFAULT 0,
  read_at TEXT,
  updated_at TEXT
);
`

type Row = Record<string, unknown>

/** Where the person is in one conversation, and what it holds (`channelReads`). */
type ChannelRead = StoredReadState &
  Readonly<{ latestSequence: number; latestActivityAt?: string; unread: number }>
// One damaged record never hides the ones beside it. It is read as what is left of it, or left out
// of a list, and its row stays as it is.
/** A JSON column, or `damaged` when it no longer parses. */
function jsonOf<T>(value: unknown, damaged: T): T {
  try {
    return JSON.parse(value as string) as T
  } catch {
    return damaged
  }
}
/** The object in a JSON column; nothing when it does not parse or is something else. */
const recordOf = (value: unknown): Row | undefined => {
  const parsed = jsonOf<unknown>(value, undefined)
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Row)
    : undefined
}
/** The rows whose JSON column still parses. */
const parsedRows = <T>(rows: Row[], column: string): T[] =>
  rows.flatMap((row) => jsonOf<T | undefined>(row[column], undefined) ?? [])
/** Stands for a seal that no longer parses: it names no workspace, so nothing ever opens it. */
const UNREADABLE_SEAL = {} as SealedMessageBody
/** Who sent a message whose sender no longer parses: its seal still tells an answer apart. */
const unknownSender = (body: SealedMessageBody | null): MessageSenderRef =>
  body && (body.field === 'answer' || body.field?.startsWith('conclusion:'))
    ? { kind: 'agent', agentId: 'unreadable' }
    : { kind: 'system', systemId: 'unreadable' }
/** The rows' summaries. One that is damaged is left out, and stays stored; it never hides the rest. */
const summariesOf = <Summary extends { id: string; createdAt: string }>(rows: Row[]): Summary[] =>
  rows.flatMap((row) => {
    try {
      const summary = JSON.parse(row.summary as string) as Summary | null
      return typeof summary?.id === 'string' && typeof summary.createdAt === 'string'
        ? [summary]
        : []
    } catch {
      return []
    }
  })

const channelOf = (row: Row): StoredChannel => ({
  id: row.id as string,
  kind: row.kind as StoredChannel['kind'],
  title: row.title as string,
  agentId: (row.agent_id as string | null) ?? null,
  version: row.version as number,
  lifecycleState: row.lifecycle_state as StoredChannel['lifecycleState'],
  visibility: row.visibility as StoredChannel['visibility'],
  sortOrder: row.sort_order as number,
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
  idempotencyKey: (row.idempotency_key as string | null) ?? null,
})

const messageOf = (row: Row): StoredMessage => {
  const bodySealed = jsonOf<SealedMessageBody | null>(row.body_sealed, null)
  const sender = recordOf(row.sender)
  return {
    id: row.id as string,
    channelId: row.channel_id as string,
    sequence: row.sequence as number,
    sender:
      typeof sender?.kind === 'string' ? (sender as MessageSenderRef) : unknownSender(bodySealed),
    bodySealed,
    bodyStatus: jsonOf<MessageBodyStatus | null>(row.body_status, null),
    mentions: jsonOf<ConversationParticipantRef[]>(row.mentions, []),
    replyToMessageId: (row.reply_to_message_id as string | null) ?? null,
    threadRootMessageId: (row.thread_root_message_id as string | null) ?? null,
    version: row.version as number,
    deleted: row.deleted === 1,
    deletedAt: (row.deleted_at as string | null) ?? null,
    editedAt: (row.edited_at as string | null) ?? null,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    idempotencyKey: (row.idempotency_key as string | null) ?? null,
  }
}

const readableJson = (value: unknown, otherwise: string | null) => {
  try {
    if (typeof value === 'string' && JSON.parse(value) !== null) return value
  } catch {
    // Damaged.
  }
  return otherwise
}

/** A message of the archive: a part of it that is damaged is left out, and hides nothing else. */
const archivedMessageOf = (row: Row): StoredMessage =>
  messageOf({
    ...row,
    sender: readableJson(row.sender, '{}'),
    body_sealed: readableJson(row.body_sealed, null),
    body_status: readableJson(row.body_status, null),
    mentions: readableJson(row.mentions, '[]'),
  })

const agentOf = (row: Row): StoredAgent => ({
  id: row.id as string,
  name: row.name as string,
  roleSummary: (row.role_summary as string | null) ?? null,
  lifecycleState: row.lifecycle_state as StoredAgent['lifecycleState'],
  revision: row.revision as number,
  sortOrder: row.sort_order as number,
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
  idempotencyKey: (row.idempotency_key as string | null) ?? null,
})

const AGENT_MEMORY_SOURCE_KINDS: readonly StoredAgentMemorySourceKind[] = [
  'user',
  'message',
  'conversation',
  'task',
]
const agentMemoryOf = (row: Row): StoredAgentMemory => {
  const sourceMessageId = (row.source_message_id as string | null) ?? null
  const kind = row.source_kind as StoredAgentMemorySourceKind | null
  return {
    id: row.id as string,
    agentId: row.agent_id as string,
    textSealed: jsonOf(row.text_sealed, UNREADABLE_SEAL),
    sourceMessageId,
    createdAt: row.created_at as string,
    idempotencyKey: (row.idempotency_key as string | null) ?? null,
    status: row.status === 'pending' ? 'pending' : 'active',
    revision: typeof row.revision === 'number' ? row.revision : 1,
    // A fact from before sources were recorded: saved from a message, or written by the person.
    sourceKind:
      kind && AGENT_MEMORY_SOURCE_KINDS.includes(kind)
        ? kind
        : sourceMessageId
          ? 'message'
          : 'user',
    sourceChannelId: (row.source_channel_id as string | null) ?? null,
    sourceTaskId: (row.source_task_id as string | null) ?? null,
    updatedAt: (row.updated_at as string | null) ?? (row.created_at as string),
  }
}

const agentProfileOf = (row: Row): StoredAgentProfile => ({
  agentId: row.agent_id as string,
  revision: row.revision as number,
  bodySealed: jsonOf(row.body_sealed, UNREADABLE_SEAL),
  createdAt: row.created_at as string,
})

const externalLinkOf = (row: Row): StoredExternalLink => ({
  agentId: row.agent_id as string,
  ...(typeof row.workspace_id === 'string' ? { workspaceId: row.workspace_id } : {}),
  connectionId: row.connection_id as string,
  provider: row.provider as StoredExternalLink['provider'],
  state: row.state as StoredExternalLink['state'],
  webhookSet: row.webhook_set === 1,
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
})

const externalDeliveryOf = (row: Row): StoredExternalDelivery => ({
  deliveryKey: row.delivery_key as string,
  agentId: row.agent_id as string,
  connectionId: row.connection_id as string,
  channelId: (row.channel_id as string | null) ?? null,
  messageId: (row.message_id as string | null) ?? null,
  purpose: row.purpose as StoredExternalDelivery['purpose'],
  claim: row.claim as string,
  state: row.state as StoredExternalDelivery['state'],
  failureCode: (row.failure_code as string | null) ?? null,
  late: row.late === 1,
  attempts: row.attempts as number,
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
})

const wholeTurnOf = (row: Row): StoredLeadTurn => ({
  intentId: row.intent_id as string,
  channelId: row.channel_id as string,
  messageId: row.message_id as string,
  status: JSON.parse(row.status as string) as Record<string, unknown>,
  requested: row.requested
    ? (JSON.parse(row.requested as string) as Record<string, unknown>)
    : null,
  host: (row.host as string | null | undefined) ?? null,
  agentId: (row.agent_id as string | null | undefined) ?? null,
  ...(row.prompt_sealed
    ? { promptSealed: JSON.parse(row.prompt_sealed as string) as SealedMessageBody }
    : {}),
  ...(row.delivery ? { delivery: JSON.parse(row.delivery as string) as LeadTurnDelivery } : {}),
  admittedAt: row.admitted_at as string,
  ...(row.restored === 1 ? { restored: true } : {}),
})
/** A turn whose record is damaged stays in its conversation as one nobody can run or answer. */
const turnOf = (row: Row): StoredLeadTurn => {
  try {
    return wholeTurnOf(row)
  } catch {
    return {
      intentId: row.intent_id as string,
      channelId: row.channel_id as string,
      messageId: row.message_id as string,
      status: {
        schemaVersion: 'adea-lead-turn/v1',
        intentId: row.intent_id,
        messageId: row.message_id,
        availability: 'unavailable',
        state: 'unknown',
      },
      requested: null,
      agentId: (row.agent_id as string | null | undefined) ?? null,
      admittedAt: row.admitted_at as string,
      restored: true,
    }
  }
}

/** A project whose record is damaged keeps its place, under the name an unnamed import gets. */
const projectOf = (row: Row): ProjectSummary => ({
  name: `Local project ${(row.id as string).slice(0, 8)}`,
  iconKey: 'folder',
  sourceKind: 'none',
  accent: null,
  lifecycleState: 'active',
  visibility: 'workspace',
  sortOrder: 0,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
  version: 1,
  ...recordOf(row.summary),
  id: row.id as string,
  workspaceId: row.workspace_id as string,
})
/** Who a project conversation belongs to; nothing when that cannot be read in full. */
const bindingOf = (row: Row): ProjectChannelBinding | undefined => {
  const binding = recordOf(row.binding)
  const scope = binding?.scope as Partial<Scope> | null | undefined
  return typeof binding?.projectId === 'string' &&
    typeof scope?.accountId === 'string' &&
    typeof scope.workspaceId === 'string' &&
    typeof scope.runtimeNodeId === 'string'
    ? (binding as ProjectChannelBinding)
    : undefined
}
const UNKNOWN_OWNER = { accountId: '', runtimeNodeId: '' }

/** One field of a turn's status in SQL: null for a damaged status, which would fail the whole read. */
const turnField = (path: string, status = 'status') =>
  `CASE WHEN json_valid(${status}) THEN json_extract(${status}, '${path}') END`

/** The lead_turns_unfinished index's own condition: a query that repeats it word for word reads it. */
const unfinished = (status = 'status') =>
  `${turnField('$.state', status)} NOT IN ('completed', 'failed', 'cancelled')`

export class LocalStoreConflict extends Error {
  constructor(readonly code: 'VERSION_CONFLICT' | 'NOT_FOUND') {
    super(code)
    this.name = 'LocalStoreConflict'
  }
}

type ExternalLinkTable = 'external_agent_links' | 'cloud_external_links'
/** The agent id of a link still being made: it has no agent yet, so it is listed nowhere. */
const unfinishedLink = (connectionId: string) => `unfinished:${connectionId}`
type ExternalDeliveryTable = 'external_agent_deliveries' | 'cloud_external_deliveries'

/** The link and delivery rows of one kind of external agent link, local or signed-in. */
function externalAgentTables(
  db: Database,
  links: ExternalLinkTable,
  deliveries: ExternalDeliveryTable
) {
  const one = (sql: string, ...params: (string | number | null)[]) =>
    db.query(sql).get(...params) as Row | null
  const all = (sql: string, ...params: (string | number | null)[]) =>
    db.query(sql).all(...params) as Row[]
  const signedIn = links === 'cloud_external_links'
  const externalLink = (agentId: string): StoredExternalLink | undefined => {
    const row = one(`SELECT * FROM ${links} WHERE agent_id = ?`, agentId)
    return row ? externalLinkOf(row) : undefined
  }
  const externalDelivery = (deliveryKey: string): StoredExternalDelivery | undefined => {
    const row = one(`SELECT * FROM ${deliveries} WHERE delivery_key = ?`, deliveryKey)
    return row ? externalDeliveryOf(row) : undefined
  }
  function updateExternalDelivery(
    deliveryKey: string,
    patch: Partial<Pick<StoredExternalDelivery, 'state' | 'failureCode' | 'late' | 'attempts'>>,
    now: string
  ): StoredExternalDelivery | undefined {
    const current = externalDelivery(deliveryKey)
    if (!current) return undefined
    const next = { ...current, ...patch }
    db.query(
      `UPDATE ${deliveries} SET state = ?, failure_code = ?, late = ?, attempts = ?,
         updated_at = ? WHERE delivery_key = ?`
    ).run(
      next.state,
      next.state === 'failed' ? next.failureCode : null,
      next.late ? 1 : 0,
      next.attempts,
      now,
      deliveryKey
    )
    return externalDelivery(deliveryKey)
  }
  function rememberReplyAcknowledgement(connectionId: string, replyId: string) {
    db.query(
      'INSERT OR IGNORE INTO external_reply_acknowledgements (connection_id, reply_id) VALUES (?, ?)'
    ).run(connectionId, replyId)
  }
  return {
    externalLinks(): StoredExternalLink[] {
      return all(`SELECT * FROM ${links} ORDER BY created_at`)
        .map(externalLinkOf)
        .filter((link) => link.agentId !== unfinishedLink(link.connectionId))
    },
    /** Links whose agent was never made: the app stopped, or the disk was full, in between. */
    unfinishedExternalLinks(): StoredExternalLink[] {
      return all(`SELECT * FROM ${links}`)
        .map(externalLinkOf)
        .filter((link) => link.agentId === unfinishedLink(link.connectionId))
    },
    /**
     * Records a signed-in workspace's link before its agent is made there, so a stop in between is
     * found again. A link of this machine's own needs none: it commits together with its agent.
     */
    beginExternalLink(link: Omit<StoredExternalLink, 'agentId'>): void {
      if (signedIn) this.insertExternalLink({ ...link, agentId: unfinishedLink(link.connectionId) })
    },
    /** Links the agent `make` answers; one made on this machine commits with its link or not at all. */
    finishExternalLink<T extends string | Promise<string>>(
      link: Omit<StoredExternalLink, 'agentId'>,
      make: () => T
    ): T {
      const finish = (agentId: string) =>
        db.transaction(() => {
          this.forgetUnfinishedExternalLink(link.connectionId)
          this.insertExternalLink({ ...link, agentId })
          return agentId
        })()
      return db.transaction(() => {
        const made = make()
        return typeof made === 'string' ? finish(made) : made.then(finish)
      })() as T
    },
    forgetUnfinishedExternalLink(connectionId: string): void {
      db.query(`DELETE FROM ${links} WHERE agent_id = ?`).run(unfinishedLink(connectionId))
    },
    externalLink,
    insertExternalLink(link: StoredExternalLink): StoredExternalLink {
      if (signedIn) {
        if (!link.workspaceId) throw new Error('external link workspace missing')
        db.query(
          `INSERT INTO ${links} (agent_id, workspace_id, connection_id, provider, state, webhook_set,
             created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          link.agentId,
          link.workspaceId,
          link.connectionId,
          link.provider,
          link.state,
          link.webhookSet ? 1 : 0,
          link.createdAt,
          link.updatedAt
        )
      } else
        db.query(
          `INSERT INTO ${links} (agent_id, connection_id, provider, state, webhook_set,
             created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(
          link.agentId,
          link.connectionId,
          link.provider,
          link.state,
          link.webhookSet ? 1 : 0,
          link.createdAt,
          link.updatedAt
        )
      return externalLink(link.agentId)!
    },
    updateExternalLink(
      agentId: string,
      patch: Partial<Pick<StoredExternalLink, 'state' | 'webhookSet'>>,
      now: string
    ): StoredExternalLink | undefined {
      const current = externalLink(agentId)
      if (!current) return undefined
      // A revoked link stays revoked: a late answered ping never brings it back.
      const state = current.state === 'revoked' ? 'revoked' : (patch.state ?? current.state)
      db.query(
        `UPDATE ${links} SET state = ?, webhook_set = ?, updated_at = ? WHERE agent_id = ?`
      ).run(state, (patch.webhookSet ?? current.webhookSet) ? 1 : 0, now, agentId)
      return externalLink(agentId)
    },
    externalDelivery,
    /** Records a delivery once; a repeat with the same key answers the first. */
    insertExternalDelivery(delivery: StoredExternalDelivery): StoredExternalDelivery {
      db.query(
        `INSERT INTO ${deliveries} (delivery_key, agent_id, connection_id, channel_id,
           message_id, purpose, claim, state, failure_code, late, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (delivery_key) DO NOTHING`
      ).run(
        delivery.deliveryKey,
        delivery.agentId,
        delivery.connectionId,
        delivery.channelId,
        delivery.messageId,
        delivery.purpose,
        delivery.claim,
        delivery.state,
        delivery.failureCode,
        delivery.late ? 1 : 0,
        delivery.attempts,
        delivery.createdAt,
        delivery.updatedAt
      )
      return externalDelivery(delivery.deliveryKey)!
    },
    updateExternalDelivery,
    rememberReplyAcknowledgement,
    completeExternalReply(
      deliveryKey: string,
      replyId: string,
      late: boolean,
      now: string
    ): StoredExternalDelivery | undefined {
      return db
        .transaction(() => {
          const delivery = externalDelivery(deliveryKey)
          if (!delivery) return undefined
          rememberReplyAcknowledgement(delivery.connectionId, replyId)
          if (delivery.state === 'answered' || delivery.state === 'cancelled') return delivery
          return updateExternalDelivery(deliveryKey, { state: 'answered', late }, now)
        })
        .immediate()
    },
    pendingReplyAcknowledgements(connectionId: string): string[] {
      return all(
        'SELECT reply_id FROM external_reply_acknowledgements WHERE connection_id = ?',
        connectionId
      ).map((row) => row.reply_id as string)
    },
    forgetReplyAcknowledgements(connectionId: string, replyIds: readonly string[]) {
      db.transaction(() => {
        const remove = db.query(
          'DELETE FROM external_reply_acknowledgements WHERE connection_id = ? AND reply_id = ?'
        )
        for (const replyId of replyIds) remove.run(connectionId, replyId)
      })()
    },
    /** The last check sent over a link. */
    latestExternalPing(agentId: string): StoredExternalDelivery | undefined {
      const [row] = all(
        `SELECT * FROM ${deliveries} WHERE agent_id = ? AND purpose = 'ping'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        agentId
      )
      return row ? externalDeliveryOf(row) : undefined
    },
    /** A chat's deliveries, newest first. */
    channelExternalDeliveries(channelId: string, limit: number): StoredExternalDelivery[] {
      return all(
        `SELECT * FROM ${deliveries} WHERE channel_id = ?
         ORDER BY created_at DESC, delivery_key DESC LIMIT ?`,
        channelId,
        limit
      ).map(externalDeliveryOf)
    },
    /** Deliveries still waiting to be sent or answered. */
    openExternalDeliveries(): StoredExternalDelivery[] {
      return all(
        `SELECT * FROM ${deliveries} WHERE state IN ('queued', 'sent')
         ORDER BY created_at`
      ).map(externalDeliveryOf)
    },
  }
}

/** One kind of external agent link's rows: this machine's own, or a signed-in workspace's. */
export type ExternalAgentTables = ReturnType<typeof externalAgentTables>

function channelDeliveryFromRow(row: Row): ChannelDelivery {
  return {
    bindingId: row.binding_id as string,
    messageId: row.message_id as string,
    eventId: (row.event_id as string | null) ?? null,
    conversationId: row.conversation_id as string,
    senderId: row.sender_id as string,
    replyTarget: (row.reply_target as string | null) ?? null,
    bindingRevision: row.binding_revision as number,
    state: row.state as ChannelDelivery['state'],
    admittedAt: row.admitted_at as number,
  }
}

// Only the archive reader below can pass an already-open read-only database. Ordinary callers
// still use the live initialization path and receive the same inferred store API.
const ARCHIVE_OPEN = Symbol('legacy-archive-open')
type ArchiveOpen = Readonly<{ key: typeof ARCHIVE_OPEN; db: Database }>

/** Where the personal workspace's conversations live on this machine. */
export const localAgentStorePath = (dataDir: string) =>
  join(dataDir, 'local-agent', 'conversations.sqlite')

/** Sets up a store and brings one from an older Adea up to date. */
/** A turn's status in SQL, or null when it no longer parses: one damaged turn never fails a query. */
const STATUS = 'CASE WHEN json_valid(status) THEN status END'

function prepareStore(db: Database): void {
  // Another process (the CLI, a second window) may hold a write briefly: wait rather than fail.
  db.exec('PRAGMA busy_timeout = 2000')
  db.exec('PRAGMA journal_mode = WAL')
  // With WAL, NORMAL syncs at checkpoints, not on every commit; a power loss can drop the last
  // commits but never corrupts the file.
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA foreign_keys = ON')
  // One at a time: two processes that open an older store together would both add a column.
  db.transaction(() => {
    db.exec(SCHEMA)
    const addMissing = (table: 'lead_turns' | 'agent_memory', columns: Record<string, string>) => {
      const rows = db.query(`PRAGMA table_info(${table})`).all() as Row[]
      const present = new Set(rows.map((row) => row.name))
      for (const [name, definition] of Object.entries(columns)) {
        if (!present.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
      }
    }
    addMissing('lead_turns', {
      // Stores from before turns could run on a directly paired machine: their turns ran here.
      host: 'TEXT',
      restored: 'INTEGER NOT NULL DEFAULT 0',
      prompt_sealed: 'TEXT',
      delivery: 'TEXT',
      // Stores from before group turns: every turn was its channel's agent's.
      agent_id: 'TEXT',
    })
    // Stores from before memory was reviewed: every fact was active and the person's own.
    addMissing('agent_memory', {
      status: "TEXT NOT NULL DEFAULT 'active'",
      revision: 'INTEGER NOT NULL DEFAULT 1',
      source_kind: 'TEXT',
      source_channel_id: 'TEXT',
      source_task_id: 'TEXT',
      updated_at: 'TEXT',
    })
    // Only the few turns still open are in the first; both match their query's own expressions.
    // Older ones could not be made, or written to, beside a turn whose status is damaged.
    db.exec('DROP INDEX IF EXISTS lead_turns_open; DROP INDEX IF EXISTS lead_turns_by_dispatch')
    db.exec(`CREATE INDEX IF NOT EXISTS lead_turns_unfinished ON lead_turns (channel_id, created_seq)
      WHERE restored = 0 AND ${unfinished()}`)
    db.exec(
      `CREATE INDEX IF NOT EXISTS lead_turns_dispatched ON lead_turns (json_extract(${STATUS}, '$.dispatchId'))`
    )
    db.exec('CREATE INDEX IF NOT EXISTS lead_turns_by_sequence ON lead_turns (created_seq)')
  }).immediate()
}

/** Opens (and creates) the store at `path`; `:memory:` keeps it in memory for tests. */
export function openLocalAgentStore(path: string, archive?: ArchiveOpen) {
  const archiveDb = archive?.key === ARCHIVE_OPEN ? archive.db : undefined
  if (!archiveDb && path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = archiveDb ?? new Database(path)
  if (!archiveDb) {
    try {
      prepareStore(db)
    } catch (error) {
      // Each request tries to open the store again: a damaged one must not use up the open files.
      db.close()
      throw error
    }
  }

  const readMessage = archiveDb ? archivedMessageOf : messageOf
  const one = (sql: string, ...params: (string | number | null)[]) =>
    db.query(sql).get(...params) as Row | null
  const all = (sql: string, ...params: (string | number | null)[]) =>
    db.query(sql).all(...params) as Row[]

  return {
    close: () => db.close(),
    /** Runs `work` as one transaction: one commit for many writes, and no interleaved writer. */
    transaction<T>(work: () => T): T {
      return db.transaction(work).immediate()
    },

    homeBackupRows(workspaceId: string, limit: number) {
      return db.transaction(() => {
        const channels = all(
          `SELECT channels.* FROM channels LEFT JOIN project_channel_bindings AS binding
           ON channels.id = binding.channel_id
           WHERE channels.kind <> 'project' OR binding.workspace_id = ?
           ORDER BY sort_order, created_at LIMIT ?`,
          workspaceId,
          limit
        ).map(channelOf)
        const messages = all(
          `SELECT messages.* FROM messages JOIN channels ON messages.channel_id = channels.id
           LEFT JOIN project_channel_bindings AS binding ON channels.id = binding.channel_id
           WHERE channels.kind <> 'project' OR binding.workspace_id = ?
           ORDER BY channel_id, sequence LIMIT ?`,
          workspaceId,
          limit
        ).map(messageOf)
        const turns = all('SELECT * FROM lead_turns ORDER BY created_seq LIMIT ?', limit).map(
          turnOf
        )
        return { channels, messages, turns }
      })()
    },
    hasHomeBackupData(workspaceId: string): boolean {
      return Boolean(
        one(`SELECT 1 FROM channels LIMIT 1`) ||
        one('SELECT 1 FROM projects WHERE workspace_id = ? LIMIT 1', workspaceId) ||
        one('SELECT 1 FROM tasks WHERE workspace_id = ? LIMIT 1', workspaceId) ||
        this.restoredHomeHistory(workspaceId)
      )
    },
    restoredHomeHistory(workspaceId: string): string | undefined {
      return one('SELECT seal FROM restored_home_history WHERE workspace_id = ?', workspaceId)
        ?.seal as string | undefined
    },
    insertRestoredHomeHistory(workspaceId: string, seal: string): void {
      db.query('INSERT INTO restored_home_history (workspace_id, seal) VALUES (?, ?)').run(
        workspaceId,
        seal
      )
    },

    // Product metadata only. Core remains the authority for repository bindings and sessions.
    listProjects(workspaceId: string): ProjectSummary[] {
      return all(
        'SELECT workspace_id, id, summary FROM projects WHERE workspace_id = ? AND deleted = 0',
        workspaceId
      )
        .map(projectOf)
        .toSorted((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))
    },
    project(
      workspaceId: string,
      id: string
    ): { summary: ProjectSummary; deleted: boolean } | undefined {
      const row = one(
        'SELECT workspace_id, id, summary, deleted FROM projects WHERE workspace_id = ? AND id = ?',
        workspaceId,
        id
      )
      return row
        ? {
            summary: projectOf(row),
            deleted: Boolean(row.deleted),
          }
        : undefined
    },
    /** Whether the project is kept here, deleted or not, readable or not. */
    hasProject(workspaceId: string, id: string): boolean {
      return Boolean(
        one('SELECT 1 FROM projects WHERE workspace_id = ? AND id = ?', workspaceId, id)
      )
    },
    insertProject(project: ProjectSummary): void {
      db.query('INSERT INTO projects (workspace_id, id, summary) VALUES (?, ?, ?)').run(
        project.workspaceId,
        project.id,
        JSON.stringify(project)
      )
    },
    /** Saves a project. A damaged record is kept as it is, so that it can still be repaired. */
    saveProject(project: ProjectSummary, deleted = false): void {
      db.query(
        `UPDATE projects SET summary = CASE WHEN json_valid(summary) THEN ? ELSE summary END,
           deleted = ? WHERE workspace_id = ? AND id = ?`
      ).run(JSON.stringify(project), Number(deleted), project.workspaceId, project.id)
    },

    // ---- tasks ----------------------------------------------------------------------------
    listTasks(workspaceId: string): TaskSummary[] {
      return summariesOf<TaskSummary>(
        all('SELECT summary FROM tasks WHERE workspace_id = ?', workspaceId)
      ).toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    },
    /** A task on this machine by id alone: this machine keeps one workspace's board. */
    taskById(id: string): TaskSummary | undefined {
      const row = one('SELECT summary FROM tasks WHERE id = ? LIMIT 1', id)
      return row ? summariesOf<TaskSummary>([row])[0] : undefined
    },
    /** The task whose conversation a channel is, if any: never a job, which names the chat that asked. */
    taskOfChannel(channelId: string): TaskSummary | undefined {
      return summariesOf<TaskSummary>(all('SELECT summary FROM tasks')).find(
        (task) => !task.job && task.conversation?.channelId === channelId
      )
    },
    task(workspaceId: string, id: string): TaskSummary | undefined {
      const row = one(
        'SELECT summary FROM tasks WHERE workspace_id = ? AND id = ?',
        workspaceId,
        id
      )
      return row ? summariesOf<TaskSummary>([row])[0] : undefined
    },
    taskByKey(workspaceId: string, key: string): TaskSummary | undefined {
      const row = one(
        'SELECT summary FROM tasks WHERE workspace_id = ? AND idempotency_key = ?',
        workspaceId,
        key
      )
      return row ? summariesOf<TaskSummary>([row])[0] : undefined
    },
    /** Whether a task was recorded under `key`, also one whose record is damaged. */
    taskKeyTaken: (workspaceId: string, key: string): boolean =>
      Boolean(
        one('SELECT 1 FROM tasks WHERE workspace_id = ? AND idempotency_key = ?', workspaceId, key)
      ),
    insertTask(task: TaskSummary, idempotencyKey: string | null): TaskSummary {
      db.query(
        'INSERT INTO tasks (workspace_id, id, summary, idempotency_key) VALUES (?, ?, ?, ?)'
      ).run(task.workspaceId, task.id, JSON.stringify(task), idempotencyKey)
      return task
    },
    /** What the keyed task write `key` did, if it ran. */
    taskMutation(
      workspaceId: string,
      key: string
    ): { taskId: string; command: string; result: TaskSummary } | undefined {
      const row = one(
        'SELECT task_id, command, result FROM task_mutations WHERE workspace_id = ? AND idempotency_key = ?',
        workspaceId,
        key
      )
      return row
        ? {
            taskId: row.task_id as string,
            command: row.command as string,
            result: JSON.parse(row.result as string) as TaskSummary,
          }
        : undefined
    },
    /**
     * Replaces a task whose stored version is still `expectedVersion`, and records the write's
     * `receipt` in the same transaction.
     */
    saveTask(
      task: TaskSummary,
      expectedVersion: number,
      receipt?: Readonly<{ key: string; command: string }>
    ): TaskSummary {
      return this.transaction(() => {
        const current = this.task(task.workspaceId, task.id)
        if (!current) throw new LocalStoreConflict('NOT_FOUND')
        if (current.version !== expectedVersion) throw new LocalStoreConflict('VERSION_CONFLICT')
        db.query('UPDATE tasks SET summary = ? WHERE workspace_id = ? AND id = ?').run(
          JSON.stringify(task),
          task.workspaceId,
          task.id
        )
        if (receipt)
          db.query(
            'INSERT INTO task_mutations (workspace_id, idempotency_key, task_id, command, result) VALUES (?, ?, ?, ?, ?)'
          ).run(task.workspaceId, receipt.key, task.id, receipt.command, JSON.stringify(task))
        return task
      })
    },

    projectChannelBinding(channelId: string): ProjectChannelBinding | undefined {
      const row = one(
        'SELECT binding FROM project_channel_bindings WHERE channel_id = ?',
        channelId
      )
      // A binding that cannot be read names no owner, so its conversation opens for nobody.
      return row ? bindingOf(row) : undefined
    },
    projectChannelOwner(workspaceId: string, projectId: string): Scope | undefined {
      const rows = all(
        'SELECT binding FROM project_channel_bindings WHERE workspace_id = ? AND project_id = ?',
        workspaceId,
        projectId
      )
      const [bound] = rows.flatMap((row) => bindingOf(row) ?? [])
      // Conversations whose owner cannot be read belong to somebody, never to whoever asks.
      return bound?.scope ?? (rows.length ? { ...UNKNOWN_OWNER, workspaceId } : undefined)
    },
    insertProjectChannel(channel: StoredChannel, binding: ProjectChannelBinding): StoredChannel {
      return this.transaction(() => {
        const owner = this.projectChannelOwner(binding.scope.workspaceId, binding.projectId)
        if (
          owner &&
          (owner.accountId !== binding.scope.accountId ||
            owner.runtimeNodeId !== binding.scope.runtimeNodeId)
        )
          throw new LocalStoreConflict('VERSION_CONFLICT')
        this.insertChannel(channel)
        db.query(
          'INSERT INTO project_channel_bindings (channel_id, workspace_id, project_id, binding) VALUES (?, ?, ?, ?)'
        ).run(channel.id, binding.scope.workspaceId, binding.projectId, JSON.stringify(binding))
        return channel
      })
    },

    messagingBindings(): TelegramBinding[] {
      return parsedRows(all('SELECT body FROM messaging_bindings'), 'body')
    },
    messagingBinding(id: string): TelegramBinding | undefined {
      const row = one('SELECT body FROM messaging_bindings WHERE id = ?', id)
      return row ? parsedRows<TelegramBinding>([row], 'body')[0] : undefined
    },
    insertMessagingBinding(binding: TelegramBinding): void {
      db.query(
        "INSERT INTO messaging_bindings (id, agent_id, bot_id, body, activity) VALUES (?, ?, ?, ?, 'waiting_for_pairing')"
      ).run(binding.id, binding.agentId, binding.botId, JSON.stringify(binding))
    },
    updateMessagingBinding(binding: TelegramBinding): void {
      db.query('UPDATE messaging_bindings SET body = ? WHERE id = ?').run(
        JSON.stringify(binding),
        binding.id
      )
    },
    /** An agent's connections whose record no longer parses: what its columns still say of them. */
    damagedMessagingBindings(agentId: string): Pick<MessagingBinding, 'id' | 'provider'>[] {
      return all(
        `SELECT id, 'telegram' AS provider, body FROM messaging_bindings WHERE agent_id = ?
         UNION ALL
         SELECT id, provider, body FROM messaging_channel_bindings WHERE agent_id = ?`,
        agentId,
        agentId
      )
        .filter((row) => !parsedRows([row], 'body').length)
        .map(({ id, provider }) => ({ id, provider }) as Pick<MessagingBinding, 'id' | 'provider'>)
    },
    messagingActivity(id: string): MessagingActivity | undefined {
      return (
        one('SELECT activity FROM messaging_bindings WHERE id = ?', id) ??
        one('SELECT activity FROM messaging_channel_bindings WHERE id = ?', id)
      )?.activity as MessagingActivity | undefined
    },
    saveMessagingActivity(id: string, activity: MessagingActivity): void {
      db.query('UPDATE messaging_bindings SET activity = ? WHERE id = ?').run(activity, id)
      db.query('UPDATE messaging_channel_bindings SET activity = ? WHERE id = ?').run(activity, id)
    },
    removeMessagingBinding(id: string): void {
      db.query('DELETE FROM messaging_bindings WHERE id = ?').run(id)
      db.query('DELETE FROM messaging_channel_bindings WHERE id = ?').run(id)
    },
    messagingChannelBindings(): ChannelBinding[] {
      return parsedRows(all('SELECT body FROM messaging_channel_bindings'), 'body')
    },
    messagingChannelBinding(id: string): ChannelBinding | undefined {
      const row = one('SELECT body FROM messaging_channel_bindings WHERE id = ?', id)
      return row ? parsedRows<ChannelBinding>([row], 'body')[0] : undefined
    },
    insertMessagingChannelBinding(binding: ChannelBinding): void {
      db.query(
        "INSERT INTO messaging_channel_bindings (id, agent_id, provider, account_id, body, activity) VALUES (?, ?, ?, ?, ?, 'waiting_for_pairing')"
      ).run(
        binding.id,
        binding.agentId,
        binding.provider,
        binding.account.id,
        JSON.stringify(binding)
      )
    },
    updateMessagingChannelBinding(binding: ChannelBinding): void {
      db.query('UPDATE messaging_channel_bindings SET body = ? WHERE id = ?').run(
        JSON.stringify(binding),
        binding.id
      )
    },
    channelDelivery(bindingId: string, messageId: string): ChannelDelivery | undefined {
      const row = one(
        'SELECT * FROM messaging_channel_deliveries WHERE binding_id = ? AND message_id = ?',
        bindingId,
        messageId
      )
      return row ? channelDeliveryFromRow(row) : undefined
    },
    /** Records an admitted message once; false when the same message was already admitted. */
    admitChannelDelivery(delivery: ChannelDelivery): boolean {
      return (
        db
          .query(
            `INSERT INTO messaging_channel_deliveries
               (binding_id, message_id, event_id, conversation_id, sender_id, reply_target,
                binding_revision, state, admitted_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (binding_id, message_id) DO NOTHING`
          )
          .run(
            delivery.bindingId,
            delivery.messageId,
            delivery.eventId,
            delivery.conversationId,
            delivery.senderId,
            delivery.replyTarget,
            delivery.bindingRevision,
            delivery.state,
            delivery.admittedAt
          ).changes > 0
      )
    },
    saveChannelDeliveryState(
      bindingId: string,
      messageId: string,
      state: ChannelDelivery['state']
    ): void {
      db.query(
        'UPDATE messaging_channel_deliveries SET state = ? WHERE binding_id = ? AND message_id = ?'
      ).run(state, bindingId, messageId)
    },
    /** Admitted messages whose reply is not settled yet, in the order they were admitted. */
    openChannelDeliveries(bindingId: string): ChannelDelivery[] {
      return all(
        `SELECT * FROM messaging_channel_deliveries
          WHERE binding_id = ? AND state IN ('received', 'sending')
          ORDER BY admitted_at, rowid`,
        bindingId
      ).map(channelDeliveryFromRow)
    },
    pruneChannelDeliveries(bindingId: string, before: number): void {
      db.query(
        `DELETE FROM messaging_channel_deliveries
          WHERE binding_id = ? AND admitted_at < ? AND state IN ('sent', 'settled')`
      ).run(bindingId, before)
    },
    messagingReceipt(bindingId: string, messageId: number): MessagingReceipt | undefined {
      const row = one(
        'SELECT state FROM messaging_receipts WHERE binding_id = ? AND message_id = ?',
        bindingId,
        messageId
      )
      return row
        ? { bindingId, messageId, state: row.state as MessagingReceipt['state'] }
        : undefined
    },
    saveMessagingReceipt(receipt: MessagingReceipt): void {
      db.query(
        `INSERT INTO messaging_receipts (binding_id, message_id, state) VALUES (?, ?, ?)
         ON CONFLICT (binding_id, message_id) DO UPDATE SET state = excluded.state`
      ).run(receipt.bindingId, receipt.messageId, receipt.state)
    },
    pruneMessagingReceipts(bindingId: string, through: number): void {
      db.query('DELETE FROM messaging_receipts WHERE binding_id = ? AND message_id <= ?').run(
        bindingId,
        through
      )
    },

    // ---- channels -------------------------------------------------------------------------
    listChannels(): StoredChannel[] {
      return all(
        'SELECT * FROM channels WHERE lifecycle_state = ? ORDER BY sort_order, created_at',
        'active'
      ).map(channelOf)
    },
    channel(id: string): StoredChannel | undefined {
      const row = one('SELECT * FROM channels WHERE id = ?', id)
      return row ? channelOf(row) : undefined
    },
    channelByKey(key: string): StoredChannel | undefined {
      const row = one('SELECT * FROM channels WHERE idempotency_key = ?', key)
      return row ? channelOf(row) : undefined
    },
    insertChannel(channel: StoredChannel): StoredChannel {
      db.query(
        `INSERT INTO channels (id, kind, title, agent_id, version, lifecycle_state, visibility,
           sort_order, created_at, updated_at, idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        channel.id,
        channel.kind,
        channel.title,
        channel.agentId,
        channel.version,
        channel.lifecycleState,
        channel.visibility,
        channel.sortOrder,
        channel.createdAt,
        channel.updatedAt,
        channel.idempotencyKey
      )
      return channel
    },
    /** Creates a group with its agents, in one commit. */
    insertGroupChannel(channel: StoredChannel, agentIds: readonly string[]): StoredChannel {
      return db
        .transaction(() => {
          this.insertChannel(channel)
          agentIds.forEach((agentId, position) =>
            db
              .query('INSERT INTO channel_agents (channel_id, agent_id, position) VALUES (?, ?, ?)')
              .run(channel.id, agentId, position)
          )
          return channel
        })
        .immediate()
    },
    /** A group's agents in the order they were chosen; empty for any other conversation. */
    channelAgents(channelId: string): string[] {
      return all(
        'SELECT agent_id FROM channel_agents WHERE channel_id = ? ORDER BY position',
        channelId
      ).map((row) => row.agent_id as string)
    },
    updateChannel(
      id: string,
      expectedVersion: number,
      patch: Partial<Pick<StoredChannel, 'title' | 'visibility' | 'lifecycleState'>>,
      now: string
    ): StoredChannel {
      const current = this.channel(id)
      if (!current) throw new LocalStoreConflict('NOT_FOUND')
      if (current.version !== expectedVersion) throw new LocalStoreConflict('VERSION_CONFLICT')
      const next = { ...current, ...patch, version: current.version + 1, updatedAt: now }
      db.query(
        `UPDATE channels SET title = ?, visibility = ?, lifecycle_state = ?, version = ?,
           updated_at = ? WHERE id = ?`
      ).run(next.title, next.visibility, next.lifecycleState, next.version, next.updatedAt, id)
      return next
    },

    // ---- messages -------------------------------------------------------------------------
    messageByKey(channelId: string, key: string): StoredMessage | undefined {
      const row = one(
        'SELECT * FROM messages WHERE channel_id = ? AND idempotency_key = ?',
        channelId,
        key
      )
      return row ? readMessage(row) : undefined
    },
    message(id: string): StoredMessage | undefined {
      const row = one('SELECT * FROM messages WHERE id = ?', id)
      return row ? readMessage(row) : undefined
    },
    latestSequence(channelId: string): number {
      return (
        (one('SELECT MAX(sequence) AS s FROM messages WHERE channel_id = ?', channelId)?.s as
          | number
          | null) ?? 0
      )
    },
    insertRestoredMessage(message: StoredMessage): void {
      db.query(
        `INSERT INTO messages (id, channel_id, sequence, sender, body_sealed, body_status,
           mentions, reply_to_message_id, thread_root_message_id, version, deleted, deleted_at,
           edited_at, created_at, updated_at, idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        message.id,
        message.channelId,
        message.sequence,
        JSON.stringify(message.sender),
        message.bodySealed ? JSON.stringify(message.bodySealed) : null,
        null,
        JSON.stringify(message.mentions),
        message.replyToMessageId,
        message.threadRootMessageId,
        message.version,
        Number(message.deleted),
        message.deletedAt,
        message.editedAt,
        message.createdAt,
        message.updatedAt,
        null
      )
    },
    /** Appends a message at the channel's next sequence. */
    appendMessage(
      message: Omit<StoredMessage, 'sequence' | 'version' | 'deleted' | 'deletedAt' | 'editedAt'>
    ): StoredMessage {
      // One immediate transaction: the next sequence is read and taken under the same write lock
      // (another process sharing the file cannot take it in between), and the append commits once.
      return db
        .transaction(() => {
          const sequence = this.latestSequence(message.channelId) + 1
          db.query(
            `INSERT INTO messages (id, channel_id, sequence, sender, body_sealed, body_status, mentions,
           reply_to_message_id, thread_root_message_id, version, created_at, updated_at,
           idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
          ).run(
            message.id,
            message.channelId,
            sequence,
            JSON.stringify(message.sender),
            message.bodySealed ? JSON.stringify(message.bodySealed) : null,
            message.bodyStatus ? JSON.stringify(message.bodyStatus) : null,
            JSON.stringify(message.mentions),
            message.replyToMessageId,
            message.threadRootMessageId,
            message.createdAt,
            message.updatedAt,
            message.idempotencyKey
          )
          db.query('UPDATE channels SET updated_at = ? WHERE id = ?').run(
            message.updatedAt,
            message.channelId
          )
          return this.message(message.id)!
        })
        .immediate()
    },
    /**
     * A page of a channel's messages, ascending: forward, backward from a sequence, or the tail. A
     * thread's page holds its replies, not the message the thread is about, as on Adea.
     */
    listMessages(
      channelId: string,
      page: Readonly<{
        afterSequence?: number
        beforeSequence?: number
        tail?: boolean
        limit: number
        threadRootMessageId?: string
      }>
    ): Readonly<{ messages: StoredMessage[]; more: boolean }> {
      const thread = page.threadRootMessageId
      const threadSql = thread
        ? 'AND thread_root_message_id = ?'
        : 'AND thread_root_message_id IS NULL'
      const threadParams = thread ? [thread] : []
      const take = page.limit + 1
      let rows: Row[]
      if (page.beforeSequence !== undefined || page.tail) {
        rows = all(
          `SELECT * FROM messages WHERE channel_id = ? ${threadSql} ${
            page.beforeSequence !== undefined ? 'AND sequence < ?' : ''
          } ORDER BY sequence DESC LIMIT ?`,
          channelId,
          ...threadParams,
          ...(page.beforeSequence !== undefined ? [page.beforeSequence] : []),
          take
        )
        const more = rows.length > page.limit
        return { messages: rows.slice(0, page.limit).toReversed().map(readMessage), more }
      }
      rows = all(
        `SELECT * FROM messages WHERE channel_id = ? ${threadSql} AND sequence > ?
         ORDER BY sequence ASC LIMIT ?`,
        channelId,
        ...threadParams,
        page.afterSequence ?? 0,
        take
      )
      return {
        messages: rows.slice(0, page.limit).map(readMessage),
        more: rows.length > page.limit,
      }
    },
    /** An agent's first answer to one message, as the message it replied to records it. */
    agentReply(channelId: string, replyToMessageId: string, agentId: string) {
      // `+` keeps the lookup on the few replies: in sequence order SQLite reads the whole channel.
      const row = one(
        `SELECT * FROM messages WHERE +channel_id = ? AND reply_to_message_id = ?
           AND CASE WHEN json_valid(sender) THEN json_extract(sender, '$.agentId') END = ? ORDER BY sequence LIMIT 1`,
        channelId,
        replyToMessageId,
        agentId
      )
      return row ? readMessage(row) : undefined
    },
    editMessage(
      id: string,
      expectedVersion: number,
      bodySealed: SealedMessageBody,
      now: string
    ): StoredMessage {
      const current = this.message(id)
      if (!current) throw new LocalStoreConflict('NOT_FOUND')
      if (current.version !== expectedVersion) throw new LocalStoreConflict('VERSION_CONFLICT')
      db.query(
        `UPDATE messages SET body_sealed = ?, version = version + 1, edited_at = ?, updated_at = ?
         WHERE id = ?`
      ).run(JSON.stringify(bodySealed), now, now, id)
      return this.message(id)!
    },
    deleteMessage(id: string, expectedVersion: number, now: string): StoredMessage {
      const current = this.message(id)
      if (!current) throw new LocalStoreConflict('NOT_FOUND')
      if (current.version !== expectedVersion) throw new LocalStoreConflict('VERSION_CONFLICT')
      db.query(
        `UPDATE messages SET deleted = 1, deleted_at = ?, body_sealed = NULL, body_status = NULL,
           version = version + 1, updated_at = ? WHERE id = ?`
      ).run(now, now, id)
      return this.message(id)!
    },

    // ---- lead turns -----------------------------------------------------------------------
    leadTurn(intentId: string): StoredLeadTurn | undefined {
      const row = one('SELECT * FROM lead_turns WHERE intent_id = ?', intentId)
      return row ? turnOf(row) : undefined
    },
    /** Turns from a previous Telegram binding can finish after a reconnect. */
    openMessagingTurns(agentId: string, except: string): StoredLeadTurn[] {
      return all(
        `SELECT t.* FROM lead_turns t JOIN channels c ON c.id = t.channel_id
         WHERE c.agent_id = ? AND c.idempotency_key GLOB 'messaging:*' AND t.intent_id <> ?
         AND (json_extract(CASE WHEN json_valid(t.status) THEN t.status END, '$.dispatchId') IS NOT NULL
           OR json_extract(CASE WHEN json_valid(t.status) THEN t.status END, '$.state') IN ('dispatch_pending', 'starting', 'running', 'awaiting_input', 'cancelling'))
         AND json_extract(CASE WHEN json_valid(t.status) THEN t.status END, '$.state') NOT IN ('completed', 'failed', 'cancelled', 'timed_out')
         ORDER BY t.created_seq`,
        agentId,
        except
      ).map(turnOf)
    },
    leadTurnForMessage(messageId: string): StoredLeadTurn | undefined {
      const row = one(
        'SELECT * FROM lead_turns WHERE message_id = ? ORDER BY created_seq LIMIT 1',
        messageId
      )
      return row ? turnOf(row) : undefined
    },
    /** Every turn a message started, in the order they were admitted (one per agent in a group). */
    messageLeadTurns(messageId: string): StoredLeadTurn[] {
      return all(
        'SELECT * FROM lead_turns WHERE message_id = ? ORDER BY created_seq',
        messageId
      ).map(turnOf)
    },
    /** The agents a group message addressed, in order; undefined for a message that named none. */
    messageAddress(messageId: string): string[] | undefined {
      const row = one('SELECT agent_ids FROM message_addresses WHERE message_id = ?', messageId)
      return row ? jsonOf<string[]>(row.agent_ids, []) : undefined
    },
    insertMessageAddress(messageId: string, channelId: string, agentIds: readonly string[]): void {
      db.query(
        `INSERT INTO message_addresses (message_id, channel_id, agent_ids) VALUES (?, ?, ?)
           ON CONFLICT (message_id) DO NOTHING`
      ).run(messageId, channelId, JSON.stringify(agentIds))
    },
    /** A group's addressed messages, oldest first, with whom each addressed. */
    channelAddresses(channelId: string): { messageId: string; agentIds: string[] }[] {
      return all(
        `SELECT a.message_id, a.agent_ids FROM message_addresses a
           JOIN messages m ON m.id = a.message_id
           WHERE a.channel_id = ? ORDER BY m.sequence`,
        channelId
      ).map((row) => ({
        messageId: row.message_id as string,
        agentIds: jsonOf<string[]>(row.agent_ids, []),
      }))
    },
    /** The turn a host dispatched as `dispatchId`, as its status recorded it. */
    leadTurnForDispatch(dispatchId: string): StoredLeadTurn | undefined {
      const row = one(
        `SELECT * FROM lead_turns WHERE json_extract(${STATUS}, '$.dispatchId') = ?`,
        dispatchId
      )
      return row ? turnOf(row) : undefined
    },
    /** The channel's turns, newest first. */
    channelLeadTurns(channelId: string, limit: number): StoredLeadTurn[] {
      return all(
        'SELECT * FROM lead_turns WHERE channel_id = ? ORDER BY created_seq DESC LIMIT ?',
        channelId,
        limit
      ).map(turnOf)
    },
    /** The channel's newest turn of this machine; with `agentId`, that agent's. */
    latestLeadTurn(channelId: string, agentId?: string): StoredLeadTurn | undefined {
      const row = one(
        `SELECT * FROM lead_turns WHERE channel_id = ? AND restored = 0
           ${agentId === undefined ? '' : 'AND agent_id = ?'}
           ORDER BY created_seq DESC LIMIT 1`,
        ...(agentId === undefined ? [channelId] : [channelId, agentId])
      )
      return row ? turnOf(row) : undefined
    },
    insertLeadTurn(turn: StoredLeadTurn): StoredLeadTurn {
      const next = (one('SELECT MAX(created_seq) AS s FROM lead_turns')?.s as number | null) ?? 0
      db.query(
        `INSERT INTO lead_turns (intent_id, channel_id, message_id, status, requested, admitted_at,
           created_seq, host, restored, agent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        turn.intentId,
        turn.channelId,
        turn.messageId,
        JSON.stringify(turn.status),
        turn.requested ? JSON.stringify(turn.requested) : null,
        turn.admittedAt,
        next + 1,
        turn.host ?? null,
        Number(turn.restored === true),
        turn.agentId ?? null
      )
      return turn
    },
    /**
     * Keeps the turn's first composed prompt and what its intent carries sealed for its host; a
     * later composition never replaces them. Returns the kept turn.
     */
    keepLeadTurnPrompt(
      intentId: string,
      sealed: SealedMessageBody,
      delivery?: LeadTurnDelivery
    ): StoredLeadTurn | undefined {
      db.query(
        'UPDATE lead_turns SET prompt_sealed = ?, delivery = ? WHERE intent_id = ? AND prompt_sealed IS NULL'
      ).run(JSON.stringify(sealed), delivery ? JSON.stringify(delivery) : null, intentId)
      return this.leadTurn(intentId)
    },
    /**
     * The channel's turns that have not settled, oldest first. With `agentId`, only that agent's (a
     * group's agents take their turns side by side, each one at a time).
     */
    openLeadTurns(channelId: string, agentId?: string): StoredLeadTurn[] {
      return all(
        `SELECT * FROM lead_turns WHERE channel_id = ? AND restored = 0
           AND ${unfinished()}
           AND ${turnField('$.state')} <> 'timed_out'
           ${agentId === undefined ? '' : 'AND agent_id = ?'}
           ORDER BY created_seq`,
        ...(agentId === undefined ? [channelId] : [channelId, agentId])
      ).map(turnOf)
    },
    /** The conversations with a turn at work or waiting on the person, whichever turn came last. */
    liveTurnChannels(): ReadonlySet<string> {
      return new Set(
        all(
          `SELECT channel_id FROM lead_turns WHERE restored = 0 AND ${unfinished()}
             AND ${turnField('$.state')} IN ('running', 'awaiting_input')`
        ).map((row) => row.channel_id as string)
      )
    },
    /** The turns under way in conversations of this machine's own, by intent. */
    runningLeadTurns(): string[] {
      return all(
        `SELECT t.intent_id FROM lead_turns t JOIN channels c ON c.id = t.channel_id
         WHERE t.restored = 0 AND ${unfinished('t.status')} AND c.lifecycle_state = 'active'
           AND (c.idempotency_key IS NULL OR c.idempotency_key NOT GLOB 'messaging:*')
           AND ${turnField('$.state', 't.status')} IN ('dispatch_pending', 'starting', 'running', 'cancelling')`
      ).map((row) => String(row.intent_id))
    },
    /** The turns waiting on the person in conversations of this machine's own, by intent. */
    waitingLeadTurns(): string[] {
      return all(
        `SELECT t.intent_id FROM lead_turns t JOIN channels c ON c.id = t.channel_id
         WHERE t.restored = 0 AND ${unfinished('t.status')} AND c.lifecycle_state = 'active'
           AND (c.idempotency_key IS NULL OR c.idempotency_key NOT GLOB 'messaging:*')
           AND ${turnField('$.state', 't.status')} = 'awaiting_input'`
      ).map((row) => String(row.intent_id))
    },
    /** The turns a host (null: this machine's own) was given since then that may still hold budget. */
    undecidedLeadTurns(host: string | null, since: string): StoredLeadTurn[] {
      return all(
        `SELECT * FROM lead_turns
         WHERE restored = 0 AND host IS ? AND admitted_at > ?
           AND json_extract(${STATUS}, '$.dispatchId') IS NOT NULL
           AND json_extract(${STATUS}, '$.state') IN ('starting', 'running', 'unknown')
         ORDER BY created_seq`,
        host,
        since
      ).map(turnOf)
    },
    /** Whether a turn admitted since then is under way, or waits on the person, on this host. */
    leadTurnUnderWay(runtimeNodeRefId: string, since: string): boolean {
      return Boolean(
        one(
          `SELECT 1 AS found FROM lead_turns
           WHERE restored = 0 AND ${unfinished()} AND host IS NULL AND admitted_at > ?
             AND ${turnField('$.runtimeNodeRefId')} = ?
             AND ${turnField('$.state')}
               IN ('dispatch_pending', 'starting', 'running', 'awaiting_input', 'cancelling')
           LIMIT 1`,
          since,
          runtimeNodeRefId
        )
      )
    },
    saveLeadTurnStatus(intentId: string, status: Record<string, unknown>): void {
      db.query('UPDATE lead_turns SET status = ? WHERE intent_id = ?').run(
        JSON.stringify(status),
        intentId
      )
    },

    // ---- agents ---------------------------------------------------------------------------
    /** The roster: active agents and drafts not enabled yet; archived ones only when asked. */
    listAgents(includeArchived = false): StoredAgent[] {
      return all(
        `SELECT * FROM agents ${includeArchived ? '' : "WHERE lifecycle_state IN ('active', 'draft')"}
         ORDER BY sort_order, created_at`
      ).map(agentOf)
    },
    agent(id: string): StoredAgent | undefined {
      const row = one('SELECT * FROM agents WHERE id = ?', id)
      return row ? agentOf(row) : undefined
    },
    agentByKey(key: string): StoredAgent | undefined {
      const row = one('SELECT * FROM agents WHERE idempotency_key = ?', key)
      return row ? agentOf(row) : undefined
    },
    insertAgent(agent: Omit<StoredAgent, 'sortOrder'>): StoredAgent {
      const next = (one('SELECT MAX(sort_order) AS s FROM agents')?.s as number | null) ?? 0
      db.query(
        `INSERT INTO agents (id, name, role_summary, lifecycle_state, revision, sort_order,
           created_at, updated_at, idempotency_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        agent.id,
        agent.name,
        agent.roleSummary,
        agent.lifecycleState,
        agent.revision,
        next + 1,
        agent.createdAt,
        agent.updatedAt,
        agent.idempotencyKey
      )
      return this.agent(agent.id)!
    },
    updateAgent(
      id: string,
      expectedRevision: number,
      patch: Partial<Pick<StoredAgent, 'name' | 'roleSummary' | 'lifecycleState'>>,
      now: string
    ): StoredAgent {
      const current = this.agent(id)
      if (!current) throw new LocalStoreConflict('NOT_FOUND')
      if (current.revision !== expectedRevision) throw new LocalStoreConflict('VERSION_CONFLICT')
      const next = { ...current, ...patch }
      db.query(
        `UPDATE agents SET name = ?, role_summary = ?, lifecycle_state = ?, revision = revision + 1,
           updated_at = ? WHERE id = ? AND revision = ?`
      ).run(next.name, next.roleSummary, next.lifecycleState, now, id, expectedRevision)
      return this.agent(id)!
    },

    // ---- agent profiles -------------------------------------------------------------------
    /** The agent's latest saved profile; undefined until the first save. */
    agentProfile(agentId: string): StoredAgentProfile | undefined {
      const row = one(
        'SELECT * FROM agent_profiles WHERE agent_id = ? ORDER BY revision DESC LIMIT 1',
        agentId
      )
      return row ? agentProfileOf(row) : undefined
    },
    /** One revision of the agent's profile, the one a turn was admitted with. */
    agentProfileAt(agentId: string, revision: number): StoredAgentProfile | undefined {
      const row = one(
        'SELECT * FROM agent_profiles WHERE agent_id = ? AND revision = ?',
        agentId,
        revision
      )
      return row ? agentProfileOf(row) : undefined
    },
    /**
     * Saves revision `expectedRevision + 1`, only over the one the editor opened (0 before the
     * first save); the body was sealed for that revision.
     */
    insertAgentProfile(
      agentId: string,
      expectedRevision: number,
      bodySealed: SealedMessageBody,
      now: string
    ): StoredAgentProfile {
      return this.transaction(() => {
        const current = this.agentProfile(agentId)?.revision ?? 0
        if (current !== expectedRevision) throw new LocalStoreConflict('VERSION_CONFLICT')
        const revision = current + 1
        db.query(
          'INSERT INTO agent_profiles (agent_id, revision, body_sealed, created_at) VALUES (?, ?, ?, ?)'
        ).run(agentId, revision, JSON.stringify(bodySealed), now)
        return this.agentProfileAt(agentId, revision)!
      })
    },

    // ---- agent memory ---------------------------------------------------------------------
    /** The agent's facts and proposals, oldest first. Only `active` rows are memory. */
    agentMemory(agentId: string, status?: StoredAgentMemoryStatus): StoredAgentMemory[] {
      return (
        status
          ? all(
              'SELECT * FROM agent_memory WHERE agent_id = ? AND status = ? ORDER BY created_at, id',
              agentId,
              status
            )
          : all('SELECT * FROM agent_memory WHERE agent_id = ? ORDER BY created_at, id', agentId)
      ).map(agentMemoryOf)
    },
    agentMemoryEntry(id: string): StoredAgentMemory | undefined {
      const row = one('SELECT * FROM agent_memory WHERE id = ?', id)
      return row ? agentMemoryOf(row) : undefined
    },
    agentMemoryByKey(agentId: string, key: string): StoredAgentMemory | undefined {
      const row = one(
        'SELECT * FROM agent_memory WHERE agent_id = ? AND idempotency_key = ?',
        agentId,
        key
      )
      return row ? agentMemoryOf(row) : undefined
    },
    agentMemoryCount(agentId: string, status?: StoredAgentMemoryStatus): number {
      const row = status
        ? one(
            'SELECT COUNT(*) AS n FROM agent_memory WHERE agent_id = ? AND status = ?',
            agentId,
            status
          )
        : one('SELECT COUNT(*) AS n FROM agent_memory WHERE agent_id = ?', agentId)
      return (row?.n ?? 0) as number
    },
    insertAgentMemory(entry: StoredAgentMemory): StoredAgentMemory {
      db.query(
        `INSERT INTO agent_memory (id, agent_id, text_sealed, source_message_id, created_at,
           idempotency_key, status, revision, source_kind, source_channel_id, source_task_id,
           updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        entry.id,
        entry.agentId,
        JSON.stringify(entry.textSealed),
        entry.sourceMessageId,
        entry.createdAt,
        entry.idempotencyKey,
        entry.status,
        entry.revision,
        entry.sourceKind,
        entry.sourceChannelId,
        entry.sourceTaskId,
        entry.updatedAt
      )
      return entry
    },
    /**
     * Applies one reviewed or manual change to exactly the revision the person saw: new text (when
     * given) and the status it ends in. Answers undefined, changing nothing, when the row is gone,
     * belongs to another agent, or moved on since.
     */
    reviseAgentMemory(
      id: string,
      agentId: string,
      expectedRevision: number,
      next: Readonly<{ textSealed?: SealedMessageBody; status: StoredAgentMemoryStatus }>,
      now: string
    ): StoredAgentMemory | undefined {
      const changed = db
        .query(
          `UPDATE agent_memory SET text_sealed = COALESCE(?, text_sealed), status = ?,
             revision = revision + 1, updated_at = ?
           WHERE id = ? AND agent_id = ? AND revision = ?`
        )
        .run(
          next.textSealed ? JSON.stringify(next.textSealed) : null,
          next.status,
          now,
          id,
          agentId,
          expectedRevision
        ).changes
      return changed > 0 ? this.agentMemoryEntry(id) : undefined
    },
    deleteAgentMemory(id: string): boolean {
      return db.query('DELETE FROM agent_memory WHERE id = ?').run(id).changes > 0
    },
    /** Forgets every fact and proposal of one agent, and no other agent's. Answers how many. */
    resetAgentMemory(agentId: string): number {
      return db.query('DELETE FROM agent_memory WHERE agent_id = ?').run(agentId).changes
    },

    // ---- external agents (#387) -------------------------------------------------------------
    ...externalAgentTables(db, 'external_agent_links', 'external_agent_deliveries'),
    /**
     * Links made from this machine for a signed-in workspace: the agent and its chat live with
     * Adea there, so nothing here refers to this machine's own agents or channels.
     */
    signedIn: externalAgentTables(db, 'cloud_external_links', 'cloud_external_deliveries'),

    // ---- read state -----------------------------------------------------------------------
    readState(channelId: string): StoredReadState {
      const row = one('SELECT * FROM read_state WHERE channel_id = ?', channelId)
      return row
        ? {
            channelId,
            lastReadSequence: row.last_read_sequence as number,
            manuallyUnread: row.manually_unread === 1,
            readAt: (row.read_at as string | null) ?? null,
            updatedAt: (row.updated_at as string | null) ?? null,
          }
        : { channelId, lastReadSequence: 0, manuallyUnread: false, readAt: null, updatedAt: null }
    },
    /**
     * Every conversation's read mark with its newest sequence, when its newest top-level message
     * still there was sent, and how many of the first hundred top-level messages after the mark are
     * unread: not deleted and not the person's own. One statement for all of them (or for `only`),
     * counted in SQL, so no message is decoded.
     */
    channelReads(only?: string): ReadonlyMap<string, ChannelRead> {
      const rows = all(
        `SELECT c.id, r.last_read_sequence, r.manually_unread, r.read_at, r.updated_at,
           (SELECT MAX(sequence) FROM messages WHERE channel_id = c.id) AS latest,
           (SELECT created_at FROM messages
             WHERE channel_id = c.id AND thread_root_message_id IS NULL AND deleted = 0
             ORDER BY sequence DESC LIMIT 1) AS activity_at,
           (SELECT COUNT(*) FROM (
               SELECT deleted, sender FROM messages
               WHERE channel_id = c.id AND thread_root_message_id IS NULL
                 AND sequence > COALESCE(r.last_read_sequence, 0)
               ORDER BY sequence ASC LIMIT 100
             ) WHERE deleted = 0
               AND CASE WHEN json_valid(sender) THEN json_extract(sender, '$.kind') END IS NOT 'user'
           ) AS unread
         FROM channels c LEFT JOIN read_state r ON r.channel_id = c.id
         ${only === undefined ? '' : 'WHERE c.id = ?'}`,
        ...(only === undefined ? [] : [only])
      )
      return new Map(
        rows.map((row) => [
          row.id as string,
          {
            channelId: row.id as string,
            lastReadSequence: (row.last_read_sequence as number | null) ?? 0,
            manuallyUnread: row.manually_unread === 1,
            readAt: (row.read_at as string | null) ?? null,
            updatedAt: (row.updated_at as string | null) ?? null,
            latestSequence: (row.latest as number | null) ?? 0,
            ...(row.activity_at ? { latestActivityAt: row.activity_at as string } : {}),
            unread: row.unread as number,
          },
        ])
      )
    },
    saveReadState(state: StoredReadState): void {
      db.query(
        `INSERT INTO read_state (channel_id, last_read_sequence, manually_unread, read_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (channel_id) DO UPDATE SET last_read_sequence = excluded.last_read_sequence,
           manually_unread = excluded.manually_unread, read_at = excluded.read_at,
           updated_at = excluded.updated_at`
      ).run(
        state.channelId,
        state.lastReadSequence,
        state.manuallyUnread ? 1 : 0,
        state.readAt,
        state.updatedAt
      )
    },
  }
}

export type LocalAgentStore = ReturnType<typeof openLocalAgentStore>

/**
 * Opens this machine's own store. One that SQLite says is damaged is moved aside whole, as
 * `<name>.corrupt-<time>` with its journal beside it, and a new one is started: the damaged file
 * would otherwise refuse every chat, project and task on every start. The new one starts from the last
 * good copy (../store-good-copy.ts) when there is one. Any other failure (a full
 * disk, a lock, no permission) says nothing about what is saved, so it is thrown.
 */
export function openDeviceAgentStore(
  path: string,
  log?: (line: string) => void,
  replaced?: (kept: string, copyFrom?: string) => void
): LocalAgentStore {
  try {
    // An empty file opens as a new store, which no store of ours ever was: its content was lost.
    if (
      statSync(path, { throwIfNoEntry: false })?.size === 0 &&
      existsSync(goodCopyPath(path)) &&
      !statSync(`${path}-wal`, { throwIfNoEntry: false })?.size
    )
      throw Object.assign(new Error('the store is empty'), { code: 'SQLITE_CORRUPT' })
    return openLocalAgentStore(path)
  } catch (error) {
    const code = String((error as { code?: unknown }).code)
    if (!/^SQLITE_(CORRUPT|NOTADB)/.test(code)) throw error
    const kept = setAsideStore(path)
    log?.(`local agent: the conversation store was damaged (${code}) and kept as ${basename(kept)}`)
    try {
      const copyFrom = placeGoodCopy(path)
      if (copyFrom) {
        const store = openLocalAgentStore(path)
        log?.('local agent: the conversation store was brought back from its last good copy')
        replaced?.(kept, copyFrom)
        return store
      }
    } catch (copyError) {
      log?.(`local agent: the last good copy could not be used (${(copyError as Error).message})`)
      removeStore(path)
    }
    replaced?.(kept)
    return openLocalAgentStore(path)
  }
}

// An archive is a closed, owner-provided copy with a verified digest, not a
// second local writer or a live database path. None of the create/migrate/WAL
// setup above runs here.
const ARCHIVE_CHUNK = 4 * 1024 * 1024
/** A copy up to this size is hashed at once, in a few hundredths of a second. */
const ARCHIVE_WARM_BYTES = 16 * 1024 * 1024
/** A file changed this recently could change again without its times showing it. */
const ARCHIVE_SETTLED_MS = 2_000
// Every read checks the copy before and after. A file whose identity, size and times are unchanged
// has unchanged bytes, so a long history is hashed once, not twice for each page.
const digests = new Map<string, Readonly<{ stat: string; sha256: string }>>()

function archiveFile(path: string) {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n || realpathSync(path) !== path)
    throw new Error('legacy_archive_unavailable')
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false }))
      throw new Error('legacy_archive_unavailable')
  }
  const identity = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
  const settlesIn = Number(stat.ctimeMs) + ARCHIVE_SETTLED_MS + 1 - Date.now()
  return { identity, settlesIn, size: Number(stat.size) }
}

/** A rollback-journal snapshot doesn't create or recover WAL sidecars on read. */
function assertArchiveHead(chunk: Buffer, size: number): void {
  if (
    chunk.subarray(0, 16).toString('ascii') !== 'SQLite format 3\0' ||
    size < 100 ||
    chunk[18] !== 1 ||
    chunk[19] !== 1
  )
    throw new Error('legacy_archive_unavailable')
}

/** Hashes a large copy in pieces, so that the synchronous checks of a read find it known and the
 * app never stands still for it. */
export async function warmArchiveDigest(path: string): Promise<void> {
  let { identity, settlesIn, size } = archiveFile(path)
  if (size <= ARCHIVE_WARM_BYTES || digests.get(path)?.stat === identity) return
  if (settlesIn > 0) {
    await new Promise((settled) => setTimeout(settled, settlesIn))
    ;({ identity, settlesIn } = archiveFile(path))
  }
  const hash = createHash('sha256')
  const chunk = Buffer.allocUnsafe(ARCHIVE_CHUNK)
  const file = await open(path, 'r')
  try {
    for (let first = true; ; first = false) {
      const { bytesRead } = await file.read(chunk, 0, ARCHIVE_CHUNK, null)
      if (first) assertArchiveHead(chunk, bytesRead)
      if (bytesRead === 0) break
      hash.update(chunk.subarray(0, bytesRead))
    }
  } finally {
    await file.close()
  }
  if (settlesIn <= 0 && archiveFile(path).identity === identity)
    digests.set(path, { stat: identity, sha256: hash.digest('hex') })
}

export function archiveDigest(path: string): string {
  const { identity, settlesIn } = archiveFile(path)
  const known = digests.get(path)
  if (known?.stat === identity) return known.sha256
  digests.delete(path)
  const hash = createHash('sha256')
  const chunk = Buffer.allocUnsafe(ARCHIVE_CHUNK)
  const file = openSync(path, 'r')
  try {
    for (let first = true; ; first = false) {
      const size = readSync(file, chunk, 0, ARCHIVE_CHUNK, null)
      if (first) assertArchiveHead(chunk, size)
      if (size === 0) break
      hash.update(chunk.subarray(0, size))
    }
  } finally {
    closeSync(file)
  }
  const sha256 = hash.digest('hex')
  if (settlesIn <= 0) digests.set(path, { stat: identity, sha256 })
  return sha256
}

export function openLocalAgentArchiveSnapshot(file: string, expectedSha256: string) {
  const path = resolve(file)
  const assertUnchanged = () => {
    if (!/^[a-f0-9]{64}$/.test(expectedSha256) || archiveDigest(path) !== expectedSha256)
      throw new Error('legacy_archive_unavailable')
  }
  assertUnchanged()
  const db = new Database(path, { readonly: true })
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF')
    // Reuse the live store's decoders and read queries, exposing none of its
    // writer, receipt, admission, or external credential APIs.
    const store = openLocalAgentStore(path, { key: ARCHIVE_OPEN, db })
    return {
      close: () => db.close(),
      assertUnchanged,
      channel: store.channel,
      message: store.message,
      listMessages: store.listMessages,
      readState: store.readState,
      latestSequence: store.latestSequence,
      channelAgents: store.channelAgents,
      messageAddress: store.messageAddress,
      agentName: (id: string) => store.agent(id)?.name,
      threadReplies: (channelId: string, rootId: string): number =>
        (
          db
            .query(
              'SELECT COUNT(*) AS n FROM messages WHERE channel_id = ? AND thread_root_message_id = ?'
            )
            .get(channelId, rootId) as { n: number }
        ).n,
      project: store.project,
      projectChannelBinding: store.projectChannelBinding,
      projectChannelOwner: store.projectChannelOwner,
      archiveChannels(limit: number): StoredChannel[] {
        return (
          db
            .query('SELECT * FROM channels ORDER BY sort_order, created_at, id LIMIT ?')
            .all(limit) as Row[]
        ).map(channelOf)
      },
      // Export includes thread replies and tombstones, not just top-level rows.
      archiveMessages(channelId: string, afterSequence: number, limit: number): StoredMessage[] {
        return (
          db
            .query(
              'SELECT * FROM messages WHERE channel_id = ? AND sequence > ? ORDER BY sequence LIMIT ?'
            )
            .all(channelId, afterSequence, limit) as Row[]
        ).map(archivedMessageOf)
      },
    }
  } catch (error) {
    db.close()
    throw error
  }
}

export type LocalAgentArchiveSnapshot = ReturnType<typeof openLocalAgentArchiveSnapshot>
