// This machine's own conversation store: channels, messages, lead turns and read state, in a
// SQLite file under the app data directory. It is the source of truth for the personal workspace's
// Agent view, so conversations work with no account and no network. Message bodies are stored only
// sealed (under this machine's content key), exactly as the hosted store keeps them, so a signed-in
// machine can later copy them to Adea without ever holding plaintext there.
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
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

/**
 * One read of project-chat ownership: bindings by channel, owners by project id, and project records.
 * Request-local: a caller uses it for one synchronous projection, never across an await or write it
 * expects to see in the same snapshot.
 */
export type ProjectChannelDirectory = Readonly<{
  bindings: Map<string, ProjectChannelBinding>
  owners: Map<string, Scope>
  projects: Map<string, Readonly<{ summary: ProjectSummary; deleted: boolean }>>
  listed: readonly ProjectSummary[]
}>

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
  // SQL NULL was always JSON.parse(null) -> null; returning it here skips the parse in row mappers.
  if (value === null) return null as unknown as T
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
const parsedRows = <T>(rows: Row[], column: string): T[] => {
  const parsed: T[] = []
  for (const row of rows) {
    const value = jsonOf<T | T[] | undefined>(row[column], undefined)
    if (value === null || value === undefined) continue
    // flatMap flattened a parsed array one level; keep that for stores that held one.
    if (Array.isArray(value)) for (const item of value) parsed.push(item as T)
    else parsed.push(value as T)
  }
  return parsed
}
/** Stands for a seal that no longer parses: it names no workspace, so nothing ever opens it. */
const UNREADABLE_SEAL = {} as SealedMessageBody
/** Who sent a message whose sender no longer parses: its seal still tells an answer apart. */
const unknownSender = (body: SealedMessageBody | null): MessageSenderRef =>
  body && (body.field === 'answer' || body.field?.startsWith('conclusion:'))
    ? { kind: 'agent', agentId: 'unreadable' }
    : { kind: 'system', systemId: 'unreadable' }
/** One row's summary; a damaged record is left out and stays stored. */
const summaryOf = <Summary extends { id: string; createdAt: string }>(
  row: Row
): Summary | undefined => {
  try {
    const summary = JSON.parse(row.summary as string) as Summary | null
    return typeof summary?.id === 'string' && typeof summary.createdAt === 'string'
      ? summary
      : undefined
  } catch {
    return undefined
  }
}
/** The rows' summaries. One that is damaged is left out, and stays stored; it never hides the rest. */
const summariesOf = <Summary extends { id: string; createdAt: string }>(rows: Row[]): Summary[] => {
  const summaries: Summary[] = []
  for (const row of rows) {
    const summary = summaryOf<Summary>(row)
    if (summary) summaries.push(summary)
  }
  return summaries
}
/** SQLite's BINARY text order: UTF-8 byte order is code point order, unlike UTF-16 code units. */
const compareText = (left: string, right: string): number => {
  if (left === right) return 0
  if (!/[\uD800-\uFFFF]/.test(left) && !/[\uD800-\uFFFF]/.test(right)) return left < right ? -1 : 1
  let leftAt = 0
  let rightAt = 0
  while (leftAt < left.length && rightAt < right.length) {
    const leftPoint = left.codePointAt(leftAt)!
    const rightPoint = right.codePointAt(rightAt)!
    if (leftPoint !== rightPoint) return leftPoint < rightPoint ? -1 : 1
    leftAt += leftPoint > 0xffff ? 2 : 1
    rightAt += rightPoint > 0xffff ? 2 : 1
  }
  return leftAt < left.length ? 1 : rightAt < right.length ? -1 : 0
}
/** SQLite's order for channels and agents, sorted here to avoid a temporary B-tree per read. */
const byOrderThenCreated = (left: Row, right: Row): number =>
  (left.sort_order as number) - (right.sort_order as number) ||
  compareText(left.created_at as string, right.created_at as string)
/** The epoch timestamp for an unreadable project, converted once rather than for every row. */
const EPOCH_ISO = new Date(0).toISOString()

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
    // Most messages name nobody; the common empty list needs no parse and stays a fresh array.
    mentions: row.mentions === '[]' ? [] : jsonOf<ConversationParticipantRef[]>(row.mentions, []),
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
  createdAt: EPOCH_ISO,
  updatedAt: EPOCH_ISO,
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
const TURN_STATE = turnField('$.state')
const TURN_STATE_ALIAS = turnField('$.state', 't.status')
const UNFINISHED = unfinished()
const UNFINISHED_ALIAS = unfinished('t.status')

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
    const row = one(
      `UPDATE ${deliveries} SET state = ?, failure_code = ?, late = ?, attempts = ?,
         updated_at = ? WHERE delivery_key = ? RETURNING *`,
      next.state,
      next.state === 'failed' ? next.failureCode : null,
      next.late ? 1 : 0,
      next.attempts,
      now,
      deliveryKey
    )
    return row ? externalDeliveryOf(row) : undefined
  }
  function rememberReplyAcknowledgement(connectionId: string, replyId: string) {
    db.query(
      'INSERT OR IGNORE INTO external_reply_acknowledgements (connection_id, reply_id) VALUES (?, ?)'
    ).run(connectionId, replyId)
  }
  return {
    externalLinks(): StoredExternalLink[] {
      const found: StoredExternalLink[] = []
      for (const row of all(`SELECT * FROM ${links} ORDER BY created_at`)) {
        const link = externalLinkOf(row)
        if (link.agentId !== unfinishedLink(link.connectionId)) found.push(link)
      }
      return found
    },
    /** Links whose agent was never made: the app stopped, or the disk was full, in between. */
    unfinishedExternalLinks(): StoredExternalLink[] {
      const found: StoredExternalLink[] = []
      for (const row of all(`SELECT * FROM ${links}`)) {
        const link = externalLinkOf(row)
        if (link.agentId === unfinishedLink(link.connectionId)) found.push(link)
      }
      return found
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
        const row = one(
          `INSERT INTO ${links} (agent_id, workspace_id, connection_id, provider, state, webhook_set,
             created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
          link.agentId,
          link.workspaceId,
          link.connectionId,
          link.provider,
          link.state,
          link.webhookSet ? 1 : 0,
          link.createdAt,
          link.updatedAt
        )
        return externalLinkOf(row!)
      }
      const row = one(
        `INSERT INTO ${links} (agent_id, connection_id, provider, state, webhook_set,
           created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        link.agentId,
        link.connectionId,
        link.provider,
        link.state,
        link.webhookSet ? 1 : 0,
        link.createdAt,
        link.updatedAt
      )
      return externalLinkOf(row!)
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
      const row = one(
        `UPDATE ${links} SET state = ?, webhook_set = ?, updated_at = ? WHERE agent_id = ? RETURNING *`,
        state,
        (patch.webhookSet ?? current.webhookSet) ? 1 : 0,
        now,
        agentId
      )
      return row ? externalLinkOf(row) : undefined
    },
    externalDelivery,
    /** Records a delivery once; a repeat with the same key answers the first. */
    insertExternalDelivery(delivery: StoredExternalDelivery): StoredExternalDelivery {
      const row = one(
        `INSERT INTO ${deliveries} (delivery_key, agent_id, connection_id, channel_id,
           message_id, purpose, claim, state, failure_code, late, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (delivery_key) DO NOTHING
         RETURNING *`,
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
      return row ? externalDeliveryOf(row) : externalDelivery(delivery.deliveryKey)!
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
    // A turn left open by a version whose turns ran outside Pi Roam has nothing left to end it.
    db.exec(`UPDATE lead_turns SET status = json_set(status, '$.state', 'cancelled')
      WHERE restored = 0 AND ${unfinished()} AND ${turnField('$.state')} <> 'timed_out'
        AND (host IS NULL OR host NOT GLOB 'pi-roam*')`)
  }).immediate()
}

/** Opens (and creates) the store at `path`; `:memory:` keeps it in memory for tests. */
export function openLocalAgentStore(path: string) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new Database(path)
  try {
    prepareStore(db)
  } catch (error) {
    // Each request tries to open the store again: a damaged one must not use up the open files.
    db.close()
    throw error
  }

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
    /** Whether a project's chats hold a message, or a task is filed under it. */
    projectInUse(workspaceId: string, projectId: string): boolean {
      if (
        one(
          `SELECT 1 FROM project_channel_bindings AS binding
             JOIN messages ON messages.channel_id = binding.channel_id
            WHERE binding.workspace_id = ? AND binding.project_id = ? LIMIT 1`,
          workspaceId,
          projectId
        ) !== null
      )
        return true
      for (const row of all('SELECT summary FROM tasks WHERE workspace_id = ?', workspaceId)) {
        if (summaryOf<TaskSummary>(row)?.projectId === projectId) return true
      }
      return false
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
      return row ? summaryOf<TaskSummary>(row) : undefined
    },
    /** The task whose conversation a channel is, if any: never a job, which names the chat that asked. */
    taskOfChannel(channelId: string): TaskSummary | undefined {
      for (const row of all('SELECT summary FROM tasks')) {
        const task = summaryOf<TaskSummary>(row)
        if (task && !task.job && task.conversation?.channelId === channelId) return task
      }
      return undefined
    },
    task(workspaceId: string, id: string): TaskSummary | undefined {
      const row = one(
        'SELECT summary FROM tasks WHERE workspace_id = ? AND id = ?',
        workspaceId,
        id
      )
      return row ? summaryOf<TaskSummary>(row) : undefined
    },
    taskByKey(workspaceId: string, key: string): TaskSummary | undefined {
      const row = one(
        'SELECT summary FROM tasks WHERE workspace_id = ? AND idempotency_key = ?',
        workspaceId,
        key
      )
      return row ? summaryOf<TaskSummary>(row) : undefined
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
      let found = false
      for (const row of rows) {
        found = true
        const binding = bindingOf(row)
        if (binding) return binding.scope
      }
      // Conversations whose owner cannot be read belong to somebody, never to whoever asks.
      return found ? { ...UNKNOWN_OWNER, workspaceId } : undefined
    },
    /**
     * The project-chat ownership rows one list or refresh needs, read once instead of asking per
     * conversation. Same damaged-row handling as the single-row readers above.
     */
    projectDirectory(workspaceId: string): ProjectChannelDirectory {
      const bindings = new Map<string, ProjectChannelBinding>()
      const owners = new Map<string, Scope | null>()
      for (const row of all(
        'SELECT channel_id, workspace_id, project_id, binding FROM project_channel_bindings ORDER BY rowid'
      )) {
        const binding = bindingOf(row)
        if (binding) bindings.set(row.channel_id as string, binding)
        if (row.workspace_id !== workspaceId) continue
        const projectId = row.project_id as string
        const owner = owners.get(projectId)
        if (owner === undefined) owners.set(projectId, binding ? binding.scope : null)
        else if (owner === null && binding) owners.set(projectId, binding.scope)
      }
      for (const [projectId, owner] of owners)
        if (owner === null) owners.set(projectId, { ...UNKNOWN_OWNER, workspaceId })
      const projects = new Map<string, Readonly<{ summary: ProjectSummary; deleted: boolean }>>()
      const listed: ProjectSummary[] = []
      for (const row of all(
        'SELECT workspace_id, id, summary, deleted FROM projects WHERE workspace_id = ?',
        workspaceId
      )) {
        const summary = projectOf(row)
        const deleted = Boolean(row.deleted)
        projects.set(row.id as string, { summary, deleted })
        if (!deleted) listed.push(summary)
      }
      const ordered = listed.toSorted(
        (a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id)
      )
      return { bindings, owners: owners as Map<string, Scope>, projects, listed: ordered }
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
      const channels: StoredChannel[] = []
      for (const row of all('SELECT * FROM channels WHERE lifecycle_state = ?', 'active').toSorted(
        byOrderThenCreated
      ))
        channels.push(channelOf(row))
      return channels
    },
    channel(id: string): StoredChannel | undefined {
      const row = one('SELECT * FROM channels WHERE id = ?', id)
      return row ? channelOf(row) : undefined
    },
    channelByKey(key: string): StoredChannel | undefined {
      const row = one('SELECT * FROM channels WHERE idempotency_key = ?', key)
      return row ? channelOf(row) : undefined
    },
    /** Channels whose key starts with `prefix`, across lifecycles, in list order. */
    channelsByKeyPrefix(prefix: string): StoredChannel[] {
      const channels: StoredChannel[] = []
      for (const row of all(
        'SELECT * FROM channels WHERE substr(idempotency_key, 1, ?) = ?',
        prefix.length,
        prefix
      ).toSorted(byOrderThenCreated))
        channels.push(channelOf(row))
      return channels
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
      const insertAgent = db.query(
        'INSERT INTO channel_agents (channel_id, agent_id, position) VALUES (?, ?, ?)'
      )
      return db
        .transaction(() => {
          this.insertChannel(channel)
          agentIds.forEach((agentId, position) => insertAgent.run(channel.id, agentId, position))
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
    /** Every group's agents in one read, each in its chosen order. */
    channelAgentsByChannel(): ReadonlyMap<string, string[]> {
      const agents = new Map<string, string[]>()
      for (const row of all(
        'SELECT channel_id, agent_id FROM channel_agents ORDER BY channel_id, position'
      )) {
        const channelId = row.channel_id as string
        const list = agents.get(channelId)
        if (list) list.push(row.agent_id as string)
        else agents.set(channelId, [row.agent_id as string])
      }
      return agents
    },
    updateChannel(
      id: string,
      expectedVersion: number,
      patch: Partial<Pick<StoredChannel, 'title' | 'visibility' | 'lifecycleState'>>,
      now: string
    ): StoredChannel {
      const row = one(
        `UPDATE channels SET title = COALESCE(?, title), visibility = COALESCE(?, visibility),
           lifecycle_state = COALESCE(?, lifecycle_state), version = version + 1, updated_at = ?
         WHERE id = ? AND version = ? RETURNING *`,
        patch.title ?? null,
        patch.visibility ?? null,
        patch.lifecycleState ?? null,
        now,
        id,
        expectedVersion
      )
      if (row) return channelOf(row)
      const current = this.channel(id)
      if (!current) throw new LocalStoreConflict('NOT_FOUND')
      throw new LocalStoreConflict('VERSION_CONFLICT')
    },

    // ---- messages -------------------------------------------------------------------------
    messageByKey(channelId: string, key: string): StoredMessage | undefined {
      const row = one(
        'SELECT * FROM messages WHERE channel_id = ? AND idempotency_key = ?',
        channelId,
        key
      )
      return row ? messageOf(row) : undefined
    },
    message(id: string): StoredMessage | undefined {
      const row = one('SELECT * FROM messages WHERE id = ?', id)
      return row ? messageOf(row) : undefined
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
          const sender = JSON.stringify(message.sender)
          const bodySealed = message.bodySealed ? JSON.stringify(message.bodySealed) : null
          const bodyStatus = message.bodyStatus ? JSON.stringify(message.bodyStatus) : null
          const mentions = JSON.stringify(message.mentions)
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
            sender,
            bodySealed,
            bodyStatus,
            mentions,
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
          return messageOf({
            id: message.id,
            channel_id: message.channelId,
            sequence,
            sender,
            body_sealed: bodySealed,
            body_status: bodyStatus,
            mentions,
            reply_to_message_id: message.replyToMessageId,
            thread_root_message_id: message.threadRootMessageId,
            version: 1,
            deleted: 0,
            deleted_at: null,
            edited_at: null,
            created_at: message.createdAt,
            updated_at: message.updatedAt,
            idempotency_key: message.idempotencyKey,
          })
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
        const count = Math.max(0, Math.min(rows.length, page.limit))
        const messages: StoredMessage[] = []
        for (let index = count - 1; index >= 0; index -= 1) messages.push(messageOf(rows[index]!))
        return { messages, more }
      }
      rows = all(
        `SELECT * FROM messages WHERE channel_id = ? ${threadSql} AND sequence > ?
         ORDER BY sequence ASC LIMIT ?`,
        channelId,
        ...threadParams,
        page.afterSequence ?? 0,
        take
      )
      const count = Math.max(0, Math.min(rows.length, page.limit))
      const messages: StoredMessage[] = []
      for (let index = 0; index < count; index += 1) messages.push(messageOf(rows[index]!))
      return { messages, more: rows.length > page.limit }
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
      return row ? messageOf(row) : undefined
    },
    editMessage(
      id: string,
      expectedVersion: number,
      bodySealed: SealedMessageBody,
      now: string
    ): StoredMessage {
      const row = one(
        `UPDATE messages SET body_sealed = ?, version = version + 1, edited_at = ?, updated_at = ?
         WHERE id = ? AND version = ? RETURNING *`,
        JSON.stringify(bodySealed),
        now,
        now,
        id,
        expectedVersion
      )
      if (row) return messageOf(row)
      const current = this.message(id)
      if (!current) throw new LocalStoreConflict('NOT_FOUND')
      throw new LocalStoreConflict('VERSION_CONFLICT')
    },
    deleteMessage(id: string, expectedVersion: number, now: string): StoredMessage {
      const row = one(
        `UPDATE messages SET deleted = 1, deleted_at = ?, body_sealed = NULL, body_status = NULL,
           version = version + 1, updated_at = ? WHERE id = ? AND version = ? RETURNING *`,
        now,
        now,
        id,
        expectedVersion
      )
      if (row) return messageOf(row)
      const current = this.message(id)
      if (!current) throw new LocalStoreConflict('NOT_FOUND')
      throw new LocalStoreConflict('VERSION_CONFLICT')
    },

    // ---- lead turns -----------------------------------------------------------------------
    leadTurn(intentId: string): StoredLeadTurn | undefined {
      const row = one('SELECT * FROM lead_turns WHERE intent_id = ?', intentId)
      return row ? turnOf(row) : undefined
    },
    /** Turns from a previous Telegram binding can finish after a reconnect. */
    openMessagingTurns(agentId: string, except: string): StoredLeadTurn[] {
      const rows = all(
        `SELECT t.* FROM lead_turns t JOIN channels c ON c.id = t.channel_id
         WHERE c.agent_id = ? AND c.idempotency_key GLOB 'messaging:*' AND t.intent_id <> ?
         AND (json_extract(CASE WHEN json_valid(t.status) THEN t.status END, '$.dispatchId') IS NOT NULL
           OR ${TURN_STATE_ALIAS} IN ('dispatch_pending', 'starting', 'running', 'awaiting_input', 'cancelling'))
         AND ${TURN_STATE_ALIAS} NOT IN ('completed', 'failed', 'cancelled', 'timed_out')
         ORDER BY t.created_seq`,
        agentId,
        except
      )
      const turns: StoredLeadTurn[] = []
      for (const row of rows) turns.push(turnOf(row))
      return turns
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
      const rows = all(
        'SELECT * FROM lead_turns WHERE message_id = ? ORDER BY created_seq',
        messageId
      )
      const turns: StoredLeadTurn[] = []
      for (const row of rows) turns.push(turnOf(row))
      return turns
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
      const rows = all(
        `SELECT a.message_id, a.agent_ids FROM message_addresses a
           JOIN messages m ON m.id = a.message_id
           WHERE a.channel_id = ? ORDER BY m.sequence`,
        channelId
      )
      const addresses: { messageId: string; agentIds: string[] }[] = []
      for (const row of rows) {
        addresses.push({
          messageId: row.message_id as string,
          agentIds: jsonOf<string[]>(row.agent_ids, []),
        })
      }
      return addresses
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
      const rows = all(
        'SELECT * FROM lead_turns WHERE channel_id = ? ORDER BY created_seq DESC LIMIT ?',
        channelId,
        limit
      )
      const turns: StoredLeadTurn[] = []
      for (const row of rows) turns.push(turnOf(row))
      return turns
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
      const row = one(
        `UPDATE lead_turns SET prompt_sealed = ?, delivery = ?
         WHERE intent_id = ? AND prompt_sealed IS NULL RETURNING *`,
        JSON.stringify(sealed),
        delivery ? JSON.stringify(delivery) : null,
        intentId
      )
      return row ? turnOf(row) : this.leadTurn(intentId)
    },
    /**
     * The channel's turns that have not settled, oldest first. With `agentId`, only that agent's (a
     * group's agents take their turns side by side, each one at a time).
     */
    openLeadTurns(channelId: string, agentId?: string): StoredLeadTurn[] {
      const rows = all(
        `SELECT * FROM lead_turns WHERE channel_id = ? AND restored = 0
           AND ${UNFINISHED}
           AND ${TURN_STATE} <> 'timed_out'
           ${agentId === undefined ? '' : 'AND agent_id = ?'}
           ORDER BY created_seq`,
        ...(agentId === undefined ? [channelId] : [channelId, agentId])
      )
      const turns: StoredLeadTurn[] = []
      for (const row of rows) turns.push(turnOf(row))
      return turns
    },
    /** The conversations with a turn at work or waiting on the person, whichever turn came last. */
    liveTurnChannels(): ReadonlySet<string> {
      const live = new Set<string>()
      for (const row of all(
        `SELECT channel_id FROM lead_turns WHERE restored = 0 AND ${UNFINISHED}
           AND ${TURN_STATE} IN ('running', 'awaiting_input')`
      ))
        live.add(row.channel_id as string)
      return live
    },
    /** The turns under way in conversations of this machine's own, by intent. */
    runningLeadTurns(): string[] {
      return all(
        `SELECT t.intent_id FROM lead_turns t JOIN channels c ON c.id = t.channel_id
         WHERE t.restored = 0 AND ${UNFINISHED_ALIAS} AND c.lifecycle_state = 'active'
           AND (c.idempotency_key IS NULL OR c.idempotency_key NOT GLOB 'messaging:*')
           AND ${TURN_STATE_ALIAS} IN ('dispatch_pending', 'starting', 'running', 'cancelling')`
      ).map((row) => String(row.intent_id))
    },
    /** The turns waiting on the person in conversations of this machine's own, by intent. */
    waitingLeadTurns(): string[] {
      return all(
        `SELECT t.intent_id FROM lead_turns t JOIN channels c ON c.id = t.channel_id
         WHERE t.restored = 0 AND ${UNFINISHED_ALIAS} AND c.lifecycle_state = 'active'
           AND (c.idempotency_key IS NULL OR c.idempotency_key NOT GLOB 'messaging:*')
           AND ${TURN_STATE_ALIAS} = 'awaiting_input'`
      ).map((row) => String(row.intent_id))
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
      const agents: StoredAgent[] = []
      for (const row of all(
        `SELECT * FROM agents ${includeArchived ? '' : "WHERE lifecycle_state IN ('active', 'draft')"}`
      ).toSorted(byOrderThenCreated))
        agents.push(agentOf(row))
      return agents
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
      const sortOrder = next + 1
      db.query(
        `INSERT INTO agents (id, name, role_summary, lifecycle_state, revision, sort_order,
           created_at, updated_at, idempotency_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        agent.id,
        agent.name,
        agent.roleSummary,
        agent.lifecycleState,
        agent.revision,
        sortOrder,
        agent.createdAt,
        agent.updatedAt,
        agent.idempotencyKey
      )
      return {
        id: agent.id,
        name: agent.name,
        roleSummary: agent.roleSummary ?? null,
        lifecycleState: agent.lifecycleState,
        revision: agent.revision,
        sortOrder,
        createdAt: agent.createdAt,
        updatedAt: agent.updatedAt,
        idempotencyKey: agent.idempotencyKey ?? null,
      }
    },
    updateAgent(
      id: string,
      expectedRevision: number,
      patch: Partial<Pick<StoredAgent, 'name' | 'roleSummary' | 'lifecycleState'>>,
      now: string
    ): StoredAgent {
      const sets = ['revision = revision + 1', 'updated_at = ?']
      const params: (string | number | null)[] = [now]
      if (patch.name !== undefined) {
        sets.push('name = ?')
        params.push(patch.name)
      }
      if (patch.roleSummary !== undefined) {
        sets.push('role_summary = ?')
        params.push(patch.roleSummary)
      }
      if (patch.lifecycleState !== undefined) {
        sets.push('lifecycle_state = ?')
        params.push(patch.lifecycleState)
      }
      params.push(id, expectedRevision)
      const row = one(
        `UPDATE agents SET ${sets.join(', ')} WHERE id = ? AND revision = ? RETURNING *`,
        ...params
      )
      if (row) return agentOf(row)
      const current = this.agent(id)
      if (!current) throw new LocalStoreConflict('NOT_FOUND')
      throw new LocalStoreConflict('VERSION_CONFLICT')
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
        const row = one(
          `INSERT INTO agent_profiles (agent_id, revision, body_sealed, created_at)
           SELECT ?, ?, ?, ? WHERE (
             SELECT COALESCE(MAX(revision), 0) FROM agent_profiles WHERE agent_id = ?
           ) = ? RETURNING *`,
          agentId,
          expectedRevision + 1,
          JSON.stringify(bodySealed),
          now,
          agentId,
          expectedRevision
        )
        if (!row) throw new LocalStoreConflict('VERSION_CONFLICT')
        return agentProfileOf(row)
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
      const row = one(
        `UPDATE agent_memory SET text_sealed = COALESCE(?, text_sealed), status = ?,
           revision = revision + 1, updated_at = ?
         WHERE id = ? AND agent_id = ? AND revision = ? RETURNING *`,
        next.textSealed ? JSON.stringify(next.textSealed) : null,
        next.status,
        now,
        id,
        agentId,
        expectedRevision
      )
      return row ? agentMemoryOf(row) : undefined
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
           (SELECT COUNT(*) FILTER (WHERE deleted = 0
               AND CASE WHEN json_valid(sender) THEN json_extract(sender, '$.kind') END IS NOT 'user')
              FROM (
               SELECT deleted, sender FROM messages
               WHERE channel_id = c.id AND thread_root_message_id IS NULL
                 AND sequence > COALESCE(r.last_read_sequence, 0)
               ORDER BY sequence ASC LIMIT 100
             )) AS unread
         FROM channels c LEFT JOIN read_state r ON r.channel_id = c.id
         ${only === undefined ? '' : 'WHERE c.id = ?'}`,
        ...(only === undefined ? [] : [only])
      )
      const reads = new Map<string, ChannelRead>()
      for (const row of rows) {
        const channelId = row.id as string
        reads.set(channelId, {
          channelId,
          lastReadSequence: (row.last_read_sequence as number | null) ?? 0,
          manuallyUnread: row.manually_unread === 1,
          readAt: (row.read_at as string | null) ?? null,
          updatedAt: (row.updated_at as string | null) ?? null,
          latestSequence: (row.latest as number | null) ?? 0,
          ...(row.activity_at ? { latestActivityAt: row.activity_at as string } : {}),
          unread: row.unread as number,
        })
      }
      return reads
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
