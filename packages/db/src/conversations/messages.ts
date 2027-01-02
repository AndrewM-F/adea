// Messages: creation under body and group policy, readable message pages (including portable
// export), edits and deletion.
import type {
  ConversationParticipantRef,
  MessageSenderRef,
  MessageSummary,
  UserPrincipalRef,
  MessageBodyStatus,
  SealedMessageBody,
} from '@adea-ai/types'
import { isMessageBodyStatus, isSealedMessageBody, octyProactiveKindOf } from '@adea-ai/types'
import { portableJsonUtf8ByteLength } from '@adea-ai/types/portable-export'
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  sql,
} from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from '../connection'
import { attachMessageContentRef } from '../content-refs'
import { decideGroupHistoryRead, decideGroupTurn } from '../group-participation-policy'
import {
  admissionForParticipant,
  loadGroupRoster,
  loadGroupSharingGrants,
} from '../group-participation-store'
import { canReferenceMessage, filterVisibleMessageRows } from '../message-visibility'
import { requireProjectAccessScope } from '../project-access'
import { hashPayload, stableKey } from '../stable-hash'
import { reopenTasksForChannelMessage } from '../tasks'
import { appendWorkspaceEvent, inReadSnapshot } from '../transactions'
import {
  artifacts,
  channels,
  groupAddressRequests,
  messageArtifactReferences,
  messageMentions,
  messages,
  workspaceMemberships,
} from '../schema'
import { leadTurnIntents } from '../schema/lead-turns'
import { requireChannelAccess, requireVisibleTask } from './channels'
import {
  holdMessageAuthor,
  requireGroupAgentSender,
  requireGroupSender,
  requireGroupUserAdmission,
  validateParticipants,
  validateSender,
} from './shared'
import type {
  ChannelRow,
  Database,
  MessagePageOptions,
  MessageRow,
  PortableExportMessagePage,
  PortableExportMessageProofPage,
} from './shared'

/** The keys the board's runner sends its prompts under (workspace-ui `task-agent-runner.ts`). */
const TASK_RUNNER_MESSAGE_KEY = /^task-(?:run|follow-up):/

type MessageChildReads = Readonly<{
  mentions: readonly ConversationParticipantRef[]
  artifactIds: readonly string[]
}>

type MessageHistoryRow = Pick<
  MessageRow,
  | 'channelId'
  | 'createdAt'
  | 'id'
  | 'replyToMessageId'
  | 'sequence'
  | 'threadRootMessageId'
  | 'workspaceId'
>

const EMPTY_ARTIFACT_IDS: readonly string[] = Object.freeze([])
const EMPTY_PARTICIPANTS: readonly ConversationParticipantRef[] = Object.freeze([])
const EMPTY_CHILD_READS: MessageChildReads = Object.freeze({
  artifactIds: EMPTY_ARTIFACT_IDS,
  mentions: EMPTY_PARTICIPANTS,
})

/** Sort participant refs by the same canonical key as `compareByStableKey`, encoding each once. */
function sortParticipantRefs(
  participants: readonly ConversationParticipantRef[]
): readonly ConversationParticipantRef[] {
  if (participants.length === 0) return EMPTY_PARTICIPANTS
  if (participants.length === 1) return Object.freeze([participants[0]!])
  const keyed = participants.map((participant) => ({
    key: stableKey(participant),
    participant,
  }))
  keyed.sort((left, right) => left.key.localeCompare(right.key))
  return Object.freeze(keyed.map(({ participant }) => participant))
}

/** De-duplicate mentions by canonical key and sort them, encoding each distinct mention once. */
function normalizeMentions(
  input: readonly ConversationParticipantRef[] | undefined
): ConversationParticipantRef[] {
  if (!input?.length) return []
  const byKey = new Map<string, ConversationParticipantRef>()
  for (const mention of input) byKey.set(stableKey(mention), mention)
  const keyed = [...byKey].map(([key, participant]) => ({ key, participant }))
  if (keyed.length === 1) return [keyed[0]!.participant]
  keyed.sort((left, right) => left.key.localeCompare(right.key))
  return keyed.map(({ participant }) => participant)
}

function sortedArtifactIds(ids: readonly string[]): readonly string[] {
  if (ids.length === 0) return EMPTY_ARTIFACT_IDS
  if (ids.length === 1) return Object.freeze([ids[0]!])
  return Object.freeze(ids.toSorted())
}

/** Single-message convenience wrapper; page reads use the batched read instead. */
export async function messageSummary(database: Database, row: MessageRow): Promise<MessageSummary> {
  const reads = await readMessageChildReads(database, row.workspaceId, [row.id])
  return messageSummaryFrom(row, reads.get(row.id) ?? EMPTY_CHILD_READS)
}

/**
 * Mention and artifact-reference reads for a whole page, in one statement.
 * `listMessagesForUser` was 2 queries per message; the page is capped at 100,
 * so a full page cost ~204 round trips.
 */
async function readMessageChildReads(
  database: Database,
  workspaceId: string,
  messageIds: readonly string[]
): Promise<Map<string, MessageChildReads>> {
  const byMessage = new Map<
    string,
    { mentions: ConversationParticipantRef[]; artifactIds: string[] }
  >()
  if (messageIds.length === 0) return new Map()
  const ids = [...messageIds]
  const mentionQuery = database
    .select({
      agentId: messageMentions.agentId,
      artifactId: sql<string | null>`null::uuid`,
      kind: sql<'mention' | 'artifact'>`'mention'::text`,
      messageId: messageMentions.messageId,
      principalKind: sql<string | null>`${messageMentions.principalKind}::text`,
      userId: messageMentions.userId,
    })
    .from(messageMentions)
    .where(
      and(eq(messageMentions.workspaceId, workspaceId), inArray(messageMentions.messageId, ids))
    )
  const artifactQuery = database
    .select({
      agentId: sql<string | null>`null::uuid`,
      artifactId: messageArtifactReferences.artifactId,
      kind: sql<'mention' | 'artifact'>`'artifact'::text`,
      messageId: messageArtifactReferences.messageId,
      principalKind: sql<string | null>`null::text`,
      userId: sql<string | null>`null::uuid`,
    })
    .from(messageArtifactReferences)
    .where(
      and(
        eq(messageArtifactReferences.workspaceId, workspaceId),
        inArray(messageArtifactReferences.messageId, ids)
      )
    )
  const rows = await mentionQuery.unionAll(artifactQuery)
  for (const row of rows) {
    let bucket = byMessage.get(row.messageId)
    if (!bucket) {
      bucket = { artifactIds: [], mentions: [] }
      byMessage.set(row.messageId, bucket)
    }
    if (row.kind === 'mention') {
      bucket.mentions.push(
        row.principalKind === 'user'
          ? { kind: 'user', userId: row.userId! }
          : { agentId: row.agentId!, kind: 'agent' }
      )
    } else if (row.artifactId) bucket.artifactIds.push(row.artifactId)
  }
  const reads = new Map<string, MessageChildReads>()
  for (const [messageId, bucket] of byMessage) {
    reads.set(
      messageId,
      Object.freeze({
        artifactIds: sortedArtifactIds(bucket.artifactIds),
        mentions: sortParticipantRefs(bucket.mentions),
      })
    )
  }
  return reads
}

function messageSummaryFrom(row: MessageRow, reads: MessageChildReads): MessageSummary {
  const { mentions, artifactIds } = reads
  let sender: MessageSenderRef
  if (row.senderKind === 'user') sender = { kind: 'user', userId: row.senderUserId! }
  else if (row.senderKind === 'agent') sender = { agentId: row.senderAgentId!, kind: 'agent' }
  else sender = { kind: 'system', systemId: row.senderSystemId! }
  return Object.freeze({
    artifactIds,
    ...(!row.deletedAt && row.bodyContentRefId ? { bodyContentRefId: row.bodyContentRefId } : {}),
    ...(!row.deletedAt && row.bodySealed ? { bodySealed: row.bodySealed } : {}),
    ...(!row.deletedAt && row.bodyStatus ? { bodyStatus: row.bodyStatus } : {}),
    channelId: row.channelId,
    createdAt: row.createdAt.toISOString(),
    deleted: Boolean(row.deletedAt),
    ...(row.deletedAt ? { deletedAt: row.deletedAt.toISOString() } : {}),
    ...(row.editedAt ? { editedAt: row.editedAt.toISOString() } : {}),
    ...(row.executionRef ? { executionRef: row.executionRef } : {}),
    ...(row.externalSessionRef ? { externalSessionRef: row.externalSessionRef } : {}),
    id: row.id,
    mentions,
    ...(row.replyToMessageId ? { replyToMessageId: row.replyToMessageId } : {}),
    sender: Object.freeze(sender),
    sequence: row.sequence,
    ...(row.taskId ? { taskId: row.taskId } : {}),
    ...(row.threadRootMessageId ? { threadRootMessageId: row.threadRootMessageId } : {}),
    updatedAt: row.updatedAt.toISOString(),
    version: row.version,
    workspaceId: row.workspaceId,
  })
}

/** Membership and message in one statement, preserving membership-first refusals. */
async function requireMessageForPrincipal(
  database: Database,
  workspaceId: string,
  messageId: string,
  principal: UserPrincipalRef
) {
  const [row] = await database
    .select({ membershipId: workspaceMemberships.id, message: messages })
    .from(workspaceMemberships)
    .leftJoin(messages, and(eq(messages.id, messageId), eq(messages.workspaceId, workspaceId)))
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(workspaceMemberships.userId, principal.userId)
      )
    )
    .limit(1)
  if (!row) throw new Error('Channel unavailable')
  if (!row.message) throw new Error('Message unavailable')
  return row.message
}

/**
 * Keeps `channels.latest_message_sequence` equal to the newest live top-level
 * message. GREATEST makes concurrent inserts commit-order independent: identity
 * sequences may commit out of order, and the frontier must never move back.
 */
async function advanceChannelLatestSequence(
  transaction: AgentHqTransaction,
  channelId: string,
  sequence: number
) {
  await transaction
    .update(channels)
    .set({
      latestMessageSequence: sql`GREATEST(${channels.latestMessageSequence}, ${sequence})`,
      // A message is not a channel metadata change; keep `$onUpdate` off it.
      updatedAt: sql`${channels.updatedAt}`,
    })
    .where(eq(channels.id, channelId))
}

/**
 * Deleting the newest top-level message moves the frontier back to the newest
 * remaining live one (read state already ignores deleted messages). Deleting
 * any older message leaves it alone; the guard on the current value makes a
 * concurrent newer insert win.
 */
async function retreatChannelLatestSequence(
  transaction: AgentHqTransaction,
  channelId: string,
  deletedSequence: number
) {
  await transaction
    .update(channels)
    .set({
      latestMessageSequence: sql`coalesce((select max(${messages.sequence}) from ${messages} where ${messages.channelId} = ${channelId} and ${messages.threadRootMessageId} is null and ${messages.deletedAt} is null), 0)`,
      updatedAt: sql`${channels.updatedAt}`,
    })
    .where(and(eq(channels.id, channelId), eq(channels.latestMessageSequence, deletedSequence)))
}

type CreateMessageInput = Readonly<{
  /** The id the sender chose, so it could seal the body for this message before posting. */
  id?: string
  artifactIds?: readonly string[]
  bodyContentRefId?: string
  /** The sender's sealed body; Adea stores it unopened. */
  bodySealed?: SealedMessageBody
  /** A status the product records; only a runtime result carries one. */
  bodyStatus?: MessageBodyStatus
  executionRef?: string
  externalSessionRef?: string
  idempotencyKey: string
  /** Explicit admission mode participates in retry identity; legacy requests omit it. */
  leadTurn?: true
  /** Product request identity; only the explicit group-post adapter supplies this. */
  groupAddressRequest?: Readonly<{
    schemaVersion: 'group-address/v1'
    agentIds: readonly string[]
    requestedPayer?: Readonly<{ fundingSource: string }>
  }>
  mentions?: readonly ConversationParticipantRef[]
  replyToMessageId?: string
  sender: MessageSenderRef
  taskId?: string
  threadRootMessageId?: string
}>

export function createMessage(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  input: CreateMessageInput
) {
  return createMessageWithBodyPolicy(
    database,
    workspaceId,
    channelId,
    principal,
    input,
    false,
    false
  )
}

/**
 * Writer for a caller that already proved group admission at trusted time under
 * the channel lock, inside this transaction: postGroupChannelMessageInTransaction
 * and createLeadTurn (whose lockAuthority admits the principal first). It keeps
 * the fence's own clock readings, so the generic re-check does not add one.
 * Never call this for an unproven caller; use createMessage.
 */
export function createMessageInGroupFence(
  transaction: AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  input: CreateMessageInput
) {
  return createMessageWithBodyPolicy(
    transaction,
    workspaceId,
    channelId,
    principal,
    input,
    false,
    true
  )
}

/** Server-only terminal publication; never expose this body policy as a caller input. */
export function createRuntimeResultMessage(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  input: Readonly<
    ({ bodySealed: SealedMessageBody } | { bodyStatus: MessageBodyStatus }) & {
      executionRef: string
      externalSessionRef: string
      idempotencyKey: string
      /** The group message this result answers; validated like any reply. */
      replyToMessageId?: string
      sender: Extract<MessageSenderRef, { kind: 'agent' }>
    }
  >
) {
  return createMessageWithBodyPolicy(
    database,
    workspaceId,
    channelId,
    principal,
    input,
    true,
    false
  )
}

async function createMessageWithBodyPolicy(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  input: CreateMessageInput,
  runtimeResult: boolean,
  fenced: boolean
) {
  if (input.groupAddressRequest && !fenced) throw new Error('Message body invalid')
  return database.transaction(async (transaction) => {
    // A fenced caller took it before its channel lock.
    if (!fenced && input.sender.kind === 'user')
      await holdMessageAuthor(transaction, input.sender.userId)
    // The channel access check resolves the caller's workspace membership itself.
    const channel = await requireChannelAccess(
      transaction,
      workspaceId,
      channelId,
      principal,
      'write'
    )
    if (channel.kind === 'group') {
      // Serialize group writers against roster rewrites before allocating a
      // sequence: the rewrite holds this same row lock across its frontier
      // read, so a message either commits fully before the join (hidden) or
      // allocates after it (hidden) — never lands on the join boundary.
      await transaction
        .select({ id: channels.id })
        .from(channels)
        .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
        .limit(1)
        .for('update')
    }
    // Group senders prove standing through their CURRENT group admission, never
    // host membership alone; validateSender keeps the host-workspace rule for
    // every other lane.
    if (channel.kind === 'group')
      await requireGroupSender(transaction, workspaceId, channelId, input.sender, fenced)
    else if (input.sender.kind !== 'user' || input.sender.userId !== principal.userId)
      // The access check above just proved the principal's own membership, with no lock wait since.
      await validateSender(transaction, workspaceId, input.sender)
    // The awaited writes below can wait on locks past a grant's expiry, so a
    // group user or Agent re-proves its standing after them. A denial throws
    // inside this transaction and rolls back the message, event, mentions and
    // frontier. Fenced callers re-check after their own nested write instead,
    // and system senders keep their existing validation.
    const reproveGroupSender = async () => {
      if (channel.kind !== 'group' || fenced) return
      if (input.sender.kind === 'user')
        await requireGroupUserAdmission(transaction, workspaceId, channelId, input.sender.userId)
      if (input.sender.kind === 'agent')
        await requireGroupAgentSender(transaction, workspaceId, channelId, input.sender.agentId)
    }
    const bodyModes =
      Number(Boolean(input.bodyContentRefId)) +
      Number(Boolean(input.bodySealed)) +
      Number(Boolean(input.bodyStatus))
    if (
      bodyModes !== 1 ||
      (input.bodyStatus !== undefined &&
        (!runtimeResult || !isMessageBodyStatus(input.bodyStatus))) ||
      (input.bodySealed !== undefined &&
        (!isSealedMessageBody(input.bodySealed) ||
          // A sender seals a body or a prompt for the message id it chose; only a runtime result
          // carries an answer or a child's conclusion, sealed by the machine for its prompt.
          (runtimeResult
            ? input.bodySealed.field === 'prompt' ||
              input.bodySealed.field === 'body' ||
              input.id !== undefined
            : (input.bodySealed.field !== 'prompt' && input.bodySealed.field !== 'body') ||
              input.bodySealed.messageId !== input.id))) ||
      (input.id !== undefined && input.bodySealed === undefined)
    )
      throw new Error('Message body invalid')
    const artifactIds = input.artifactIds?.length ? [...new Set(input.artifactIds)].toSorted() : []
    if (artifactIds.length) {
      const availableArtifacts = await transaction
        .select({ id: artifacts.id })
        .from(artifacts)
        .where(
          and(
            eq(artifacts.workspaceId, workspaceId),
            eq(artifacts.deletionState, 'active'),
            inArray(artifacts.id, artifactIds)
          )
        )
      if (availableArtifacts.length !== artifactIds.length) throw new Error('Artifact unavailable')
    }
    const mentions = normalizeMentions(input.mentions)
    await validateParticipants(transaction, workspaceId, mentions)
    // A runtime result closes a turn already under way, so only a sender's own message is refused
    // for reaching the reference limit.
    const mayReference = async (row: MessageRow) =>
      runtimeResult
        ? (await filterVisibleMessageRows(transaction, [row])).length > 0
        : canReferenceMessage(transaction, row)
    const relatedIds = new Set<string>()
    if (input.replyToMessageId) relatedIds.add(input.replyToMessageId)
    if (input.threadRootMessageId) relatedIds.add(input.threadRootMessageId)
    const relatedRows = relatedIds.size
      ? await transaction
          .select()
          .from(messages)
          .where(and(eq(messages.workspaceId, workspaceId), inArray(messages.id, [...relatedIds])))
      : []
    const relatedById = new Map(relatedRows.map((row) => [row.id, row]))
    let reply: MessageRow | undefined
    if (input.replyToMessageId) {
      reply = relatedById.get(input.replyToMessageId)
      if (!reply) throw new Error('Message unavailable')
      if (reply.channelId !== channelId || reply.deletedAt)
        throw new Error('Message reply conflict')
      // `replyToMessageId` may be supplied without a thread root. It still names a message, so
      // creation must not disclose or link to a message whose ancestry the writer cannot see.
      if (!(await mayReference(reply))) throw new Error('Message unavailable')
    }
    if (input.threadRootMessageId) {
      const root = relatedById.get(input.threadRootMessageId)
      if (!root) throw new Error('Message unavailable')
      if (root.channelId !== channelId || root.threadRootMessageId)
        throw new Error('Message thread conflict')
      // A writer cannot join a thread they cannot see; it is refused as a missing message.
      if (!(await mayReference(root))) throw new Error('Message unavailable')
      if (reply && (reply.threadRootMessageId ?? reply.id) !== root.id)
        throw new Error('Message thread conflict')
    }
    if (input.taskId) await requireVisibleTask(transaction, workspaceId, input.taskId, principal)
    const normalized = { ...input, artifactIds, mentions }
    const payloadHash = hashPayload(normalized)
    // No conflict arbiter: a repeat carries the sender's message id too, so while the first request
    // is still committing either constraint may be the one that collides.
    const [created] = await transaction
      .insert(messages)
      .values({
        ...(input.id ? { id: input.id } : {}),
        bodyContentRefId: input.bodyContentRefId ?? null,
        bodySealed: input.bodySealed ?? null,
        bodyStatus: input.bodyStatus ?? null,
        channelId,
        createPayloadHash: payloadHash,
        executionRef: input.executionRef?.trim() || null,
        externalSessionRef: input.externalSessionRef?.trim() || null,
        idempotencyKey: input.idempotencyKey.trim(),
        replyToMessageId: input.replyToMessageId ?? null,
        senderAgentId: input.sender.kind === 'agent' ? input.sender.agentId : null,
        senderKind: input.sender.kind,
        senderSystemId: input.sender.kind === 'system' ? input.sender.systemId.trim() : null,
        senderUserId: input.sender.kind === 'user' ? input.sender.userId : null,
        taskId: input.taskId ?? null,
        threadRootMessageId: input.threadRootMessageId ?? null,
        workspaceId,
      })
      .onConflictDoNothing()
      .returning()
    if (!created) {
      const [existing] = await transaction
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.channelId, channelId),
            eq(messages.idempotencyKey, input.idempotencyKey.trim())
          )
        )
        .limit(1)
      // What Octy says on its own is one message per occurrence, whichever machine worded it: the
      // one that is there answers, and says when the person took it down.
      const occurrence =
        input.sender.kind === 'system' &&
        octyProactiveKindOf(input.sender.systemId) !== undefined &&
        existing?.senderSystemId === input.sender.systemId
      if (!existing || (existing.createPayloadHash !== payloadHash && !occurrence))
        throw new Error('Message idempotency conflict')
      const summary = await messageSummary(transaction, existing)
      await reproveGroupSender()
      return summary
    }
    if (!created.threadRootMessageId)
      await advanceChannelLatestSequence(transaction, channelId, created.sequence)
    if (input.bodyContentRefId)
      await attachMessageContentRef(transaction, workspaceId, input.bodyContentRefId, created.id)
    let insertedMentions: readonly ConversationParticipantRef[] = EMPTY_PARTICIPANTS
    if (mentions.length) {
      const inserted = await transaction
        .insert(messageMentions)
        .values(
          mentions.map((mention) => ({
            agentId: mention.kind === 'agent' ? mention.agentId : null,
            messageId: created.id,
            principalKind: mention.kind,
            userId: mention.kind === 'user' ? mention.userId : null,
            workspaceId,
          }))
        )
        .returning({
          agentId: messageMentions.agentId,
          principalKind: messageMentions.principalKind,
          userId: messageMentions.userId,
        })
      insertedMentions = sortParticipantRefs(
        inserted.map((row) =>
          row.principalKind === 'user'
            ? { kind: 'user', userId: row.userId! }
            : { agentId: row.agentId!, kind: 'agent' }
        )
      )
    }
    let insertedArtifactIds: readonly string[] = EMPTY_ARTIFACT_IDS
    if (artifactIds.length) {
      const inserted = await transaction
        .insert(messageArtifactReferences)
        .values(
          artifactIds.map((artifactId) => ({ artifactId, messageId: created.id, workspaceId }))
        )
        .returning({ artifactId: messageArtifactReferences.artifactId })
      insertedArtifactIds = sortedArtifactIds(inserted.map((row) => row.artifactId))
    }
    // Only what a person says reopens a task: not the agent's answer, nor the runner's own prompt.
    // Before the event below: a task write locks its row, then the event sequence, and so must this.
    if (input.sender.kind === 'user' && !TASK_RUNNER_MESSAGE_KEY.test(input.idempotencyKey.trim()))
      await reopenTasksForChannelMessage(transaction, workspaceId, channelId, created.id, principal)
    await appendWorkspaceEvent(transaction, {
      eventType: 'message.created',
      payload: {
        channelId,
        messageId: created.id,
        sequence: created.sequence,
        actorUserId: principal.userId,
      },
      workspaceId,
    })
    const summary = messageSummaryFrom(created, {
      artifactIds: insertedArtifactIds,
      mentions: insertedMentions,
    })
    await reproveGroupSender()
    return summary
  })
}

export function listMessagesForUser(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  options: MessagePageOptions = {}
) {
  return inReadSnapshot(database, (snapshot) =>
    listMessagesForUserInSnapshot(snapshot, workspaceId, channelId, principal, options)
  )
}

/** The portable export uses the same page authorization, with a SQL-bound body projection. */
export function listMessagesForUserForPortableExport(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  options: MessagePageOptions & Readonly<{ bodyByteBudget: number }>
): Promise<PortableExportMessagePage> {
  if (!Number.isSafeInteger(options.bodyByteBudget) || options.bodyByteBudget < 0)
    throw new RangeError('portable export message body budget must be a non-negative safe integer')
  return inReadSnapshot(database, async (snapshot) => {
    const page = await listMessagesForUserInSnapshot(
      snapshot,
      workspaceId,
      channelId,
      principal,
      options
    )
    if (
      page.bodyByteBudget === undefined ||
      page.bodyJsonBytes === undefined ||
      page.bodyWithinByteBudget === undefined ||
      page.bodyWithheldRows === undefined
    )
      throw new Error('portable export message body projection was not applied')
    return page as PortableExportMessagePage
  })
}

/** Keep visible group history, require visible roots for thread replies, and redact hidden refs. */
async function projectGroupHistoryVisibleRows<T extends MessageHistoryRow>(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  rows: readonly T[],
  now: string,
  archivedGroupRead = false
): Promise<T[]> {
  if (!rows.length) return []
  const roster = await loadGroupRoster(database, workspaceId, channelId)
  // An archived legacy group has no canonical admission to gate on, so the caller's archived read
  // authorization is the whole audience and the frozen history is readable in full (#1222). An
  // archived group that reached the grant model keeps its normal join-point history policy.
  const legacyArchivedRead = archivedGroupRead && roster.length === 0
  const admission = legacyArchivedRead
    ? null
    : admissionForParticipant(roster, { kind: 'user', userId: principal.userId })
  if (!legacyArchivedRead && !admission) return []
  const joinedSequence = admission?.joinPoint.joinedSequence ?? 0
  // Sharing grants only enter a decision for an entry before the join point. Skip their read for
  // a page entirely at or after the join point with no references (or a founder at sequence 0).
  const needsSharingGrants =
    !legacyArchivedRead &&
    admission !== null &&
    joinedSequence > 0 &&
    rows.some(
      (row) =>
        row.sequence < joinedSequence ||
        row.threadRootMessageId !== null ||
        row.replyToMessageId !== null
    )
  const sharingGrants = needsSharingGrants
    ? await loadGroupSharingGrants(database, workspaceId, channelId)
    : []
  const historyCache = new Map<string, boolean>()
  const historyAllowed = (row: Pick<T, 'createdAt' | 'id' | 'sequence'>): boolean => {
    if (legacyArchivedRead) return true
    const cached = historyCache.get(row.id)
    if (cached !== undefined) return cached
    const allowed =
      decideGroupHistoryRead({
        admission,
        entry: { occurredAt: row.createdAt.toISOString(), sequence: row.sequence },
        groupId: channelId,
        now,
        sharingGrants,
      }).action === 'allow'
    historyCache.set(row.id, allowed)
    return allowed
  }
  const visibleRows = rows.filter((row) => row.channelId === channelId && historyAllowed(row))
  const referenceIds = new Set<string>()
  for (const row of visibleRows) {
    if (row.threadRootMessageId) referenceIds.add(row.threadRootMessageId)
    if (row.replyToMessageId) referenceIds.add(row.replyToMessageId)
  }
  const referenceRows = referenceIds.size
    ? await database
        .select({
          channelId: messages.channelId,
          createdAt: messages.createdAt,
          id: messages.id,
          sequence: messages.sequence,
          threadRootMessageId: messages.threadRootMessageId,
        })
        .from(messages)
        .where(and(eq(messages.workspaceId, workspaceId), inArray(messages.id, [...referenceIds])))
    : []
  const references = new Map(referenceRows.map((row) => [row.id, row]))

  const visibleReferenceId = (messageId: string | null, sequence: number) => {
    if (!messageId) return null
    const reference = references.get(messageId)
    // Product writes can only refer to an earlier message. Besides rejecting stale, foreign,
    // and pre-join links, this invariant breaks malformed cycles without traversing a chain.
    if (
      !reference ||
      reference.channelId !== channelId ||
      reference.sequence >= sequence ||
      !historyAllowed(reference)
    )
      return null
    return messageId
  }

  // Thread replies are visible only with their root. Redacting a hidden root id
  // while retaining the reply body would disagree with search and read-state,
  // which omit the whole thread when its root is outside the reader's history.
  const projected: T[] = []
  for (const row of visibleRows) {
    if (row.threadRootMessageId) {
      const root = references.get(row.threadRootMessageId)
      if (
        !root ||
        root.channelId !== channelId ||
        root.sequence >= row.sequence ||
        root.threadRootMessageId !== null ||
        !historyAllowed(root)
      )
        continue
    }
    const replyToMessageId = visibleReferenceId(row.replyToMessageId, row.sequence)
    const threadRootMessageId = visibleReferenceId(row.threadRootMessageId, row.sequence)
    if (
      replyToMessageId === row.replyToMessageId &&
      threadRootMessageId === row.threadRootMessageId
    )
      projected.push(row)
    else projected.push({ ...row, replyToMessageId, threadRootMessageId })
  }
  return projected
}

async function listMessagesForUserInSnapshot(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  options: MessagePageOptions & Readonly<{ bodyByteBudget?: number }>
) {
  if (
    options.beforeSequence !== undefined &&
    (!Number.isSafeInteger(options.beforeSequence) || options.beforeSequence < 1)
  )
    throw new RangeError('message page beforeSequence must be a positive safe integer')
  const directions =
    Number(options.afterSequence !== undefined) +
    Number(options.beforeSequence !== undefined) +
    Number(Boolean(options.tail))
  if (directions > 1)
    throw new RangeError('message page reads one direction: afterSequence, beforeSequence or tail')
  // The channel access check resolves the caller's workspace membership itself.
  const channel = await requireChannelAccess(
    database,
    workspaceId,
    channelId,
    principal,
    'read',
    false,
    undefined,
    options.authorizationRecordLimit
  )
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 100)
  // Backward pages read newest-first from the tail or from `beforeSequence`,
  // then return ascending like forward pages.
  const backward = options.tail === true || options.beforeSequence !== undefined
  const condition = and(
    eq(messages.workspaceId, workspaceId),
    eq(messages.channelId, channelId),
    ...(options.afterSequence !== undefined ? [gt(messages.sequence, options.afterSequence)] : []),
    ...(options.beforeSequence !== undefined
      ? [lt(messages.sequence, options.beforeSequence)]
      : []),
    ...(options.threadRootMessageId
      ? [eq(messages.threadRootMessageId, options.threadRootMessageId)]
      : [])
  )
  const order = backward ? desc(messages.sequence) : asc(messages.sequence)
  const rows: MessageRow[] =
    options.bodyByteBudget === undefined
      ? await database
          .select()
          .from(messages)
          .where(condition)
          .orderBy(order)
          .limit(limit + 1)
      : await database
          .select({
            ...getTableColumns(messages),
            bodySealed: sql<SealedMessageBody | null>`null`,
          })
          .from(messages)
          .where(condition)
          .orderBy(order)
          .limit(limit + 1)
  const hasMore = rows.length > limit
  if (hasMore) rows.pop()
  if (backward) rows.reverse()
  const page = rows
  const projection = await projectMessageRowsForUser(
    database,
    workspaceId,
    channel,
    principal,
    page,
    options.now,
    options.bodyByteBudget
  )
  let visibleMessages = projection.messages
  if (channel.kind === 'group' && options.bodyByteBudget === undefined) {
    const ownIds: string[] = []
    for (const message of visibleMessages)
      if (
        message.sender.kind === 'user' &&
        message.sender.userId === principal.userId &&
        !message.deleted
      )
        ownIds.push(message.id)
    if (ownIds.length) {
      const requests = await database
        .select({ messageId: groupAddressRequests.messageId })
        .from(groupAddressRequests)
        .where(
          and(
            eq(groupAddressRequests.workspaceId, workspaceId),
            eq(groupAddressRequests.channelId, channelId),
            eq(groupAddressRequests.actorUserId, principal.userId),
            inArray(groupAddressRequests.messageId, ownIds)
          )
        )
      if (requests.length) {
        const requested = new Set(requests.map((entry) => entry.messageId))
        visibleMessages = visibleMessages.map((message) =>
          requested.has(message.id)
            ? { ...message, hasGroupAddressRequest: true as const }
            : message
        )
      }
    }
  }
  return Object.freeze({
    messages: Object.freeze(visibleMessages),
    ...(projection.bodyByteBudget === undefined
      ? {}
      : {
          bodyByteBudget: projection.bodyByteBudget,
          bodyJsonBytes: projection.bodyJsonBytes!,
          bodyWithheldRows: projection.bodyWithheldRows!,
          bodyWithinByteBudget: projection.bodyWithinByteBudget!,
        }),
    ...(hasMore && page.length
      ? backward
        ? { nextBeforeSequence: page[0]!.sequence }
        : { nextAfterSequence: page.at(-1)!.sequence }
      : {}),
  })
}

type ProjectedMessagePage = Readonly<{
  bodyByteBudget?: number
  bodyJsonBytes?: number
  bodyWithheldRows?: number
  bodyWithinByteBudget?: boolean
  messages: MessageSummary[]
}>

/** Shared authorization projection for sequence paging and the final bounded export proof. */
async function projectMessageRowsForUser(
  database: Database,
  workspaceId: string,
  channel: ChannelRow,
  principal: UserPrincipalRef,
  page: readonly MessageRow[],
  now?: string,
  bodyByteBudget?: number,
  includeMentionsInBodyBudget = true
): Promise<ProjectedMessagePage> {
  const ancestryVisibleRows = await filterVisibleMessageRows(database, page)
  const visibleRows =
    channel.kind === 'group'
      ? await projectGroupHistoryVisibleRows(
          database,
          workspaceId,
          channel.id,
          principal,
          ancestryVisibleRows,
          now ?? new Date().toISOString(),
          channel.lifecycleState !== 'active'
        )
      : ancestryVisibleRows
  const reads = await readMessageChildReads(
    database,
    workspaceId,
    visibleRows.map((row) => row.id)
  )
  const readsFor = (messageId: string) => reads.get(messageId) ?? EMPTY_CHILD_READS
  if (bodyByteBudget === undefined)
    return { messages: visibleRows.map((row) => messageSummaryFrom(row, readsFor(row.id))) }

  const mentionJsonBytes = includeMentionsInBodyBudget
    ? visibleRows.reduce(
        (total, row) =>
          row.deletedAt !== null || !row.bodyContentRefId
            ? total + portableJsonUtf8ByteLength(readsFor(row.id).mentions)
            : total,
        0
      )
    : 0
  const remainingBodyBytes = Math.max(0, bodyByteBudget - mentionJsonBytes)
  // Every visible, undeleted message that is not a content ref or a status holds a sealed body.
  const sealedRows = visibleRows.filter(
    (row) => !row.deletedAt && !row.bodyContentRefId && !row.bodyStatus
  )
  // A sealed body's values never contain a space, so dropping the spaces Postgres prints between
  // keys and values measures the same compact JSON the document encodes.
  const sealedBytes = sql`octet_length(replace(${messages.bodySealed}::text, ' ', ''))`
  const bodyProjection = sealedRows.length
    ? sql`
        sum(${sealedBytes}) over (
          order by ${messages.sequence}
          rows between unbounded preceding and current row
        )
      `
    : undefined
  const projectedSealedRows = bodyProjection
    ? await database
        .select({
          bodySealed: sql<SealedMessageBody | null>`case when ${bodyProjection} <= ${remainingBodyBytes} then ${messages.bodySealed} else null end`,
          id: messages.id,
          withinByteBudget: sql<boolean>`${bodyProjection} <= ${remainingBodyBytes}`,
        })
        .from(messages)
        .where(
          and(
            eq(messages.workspaceId, workspaceId),
            inArray(
              messages.id,
              sealedRows.map((row) => row.id)
            )
          )
        )
        .orderBy(asc(messages.sequence))
    : []
  let bodyWithheldRows = 0
  let bodyJsonBytes = 0
  const sealedByMessageId = new Map<string, SealedMessageBody | null>()
  for (const row of projectedSealedRows) {
    sealedByMessageId.set(row.id, row.bodySealed)
    if (!row.withinByteBudget) bodyWithheldRows += 1
    else if (row.bodySealed) bodyJsonBytes += portableJsonUtf8ByteLength(row.bodySealed)
  }
  return {
    bodyByteBudget: remainingBodyBytes,
    bodyJsonBytes,
    bodyWithheldRows,
    bodyWithinByteBudget: bodyWithheldRows === 0,
    messages: visibleRows.map((row) => {
      const bodySealed = sealedByMessageId.get(row.id)
      return messageSummaryFrom(bodySealed ? { ...row, bodySealed } : row, readsFor(row.id))
    }),
  }
}

/** Reprove exact retained IDs through the same gates as a canonical history page. */
export function readMessagesForUserIds(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  ids: readonly string[],
  options: Readonly<{ authorizationRecordLimit?: number }> = {}
): Promise<readonly MessageSummary[]> {
  assertMessageProofBatch(ids)
  return inReadSnapshot(database, async (snapshot) => {
    return (
      await readMessageIdsForUserInSnapshot(
        snapshot,
        workspaceId,
        channelId,
        principal,
        ids,
        options
      )
    ).messages
  })
}

/** Reprove an export batch without transferring message bodies before current visibility checks. */
export function readMessagesForUserIdsForPortableExport(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  ids: readonly string[],
  options: Readonly<{
    authorizationRecordLimit?: number
    bodyByteBudget: number
  }>
): Promise<PortableExportMessageProofPage> {
  assertMessageProofBatch(ids)
  if (!Number.isSafeInteger(options.bodyByteBudget) || options.bodyByteBudget < 0)
    throw new RangeError('portable export message body budget must be a non-negative safe integer')
  return inReadSnapshot(database, async (snapshot) => {
    const page = await readMessageIdsForUserInSnapshot(
      snapshot,
      workspaceId,
      channelId,
      principal,
      ids,
      { ...options, includeMentionsInBodyBudget: false }
    )
    if (
      page.bodyByteBudget === undefined ||
      page.bodyJsonBytes === undefined ||
      page.bodyWithinByteBudget === undefined ||
      page.bodyWithheldRows === undefined
    )
      throw new Error('portable export message proof projection was not applied')
    return {
      bodyByteBudget: page.bodyByteBudget,
      bodyJsonBytes: page.bodyJsonBytes,
      bodyWithinByteBudget: page.bodyWithinByteBudget,
      bodyWithheldRows: page.bodyWithheldRows,
      messages: page.messages,
    }
  })
}

function assertMessageProofBatch(ids: readonly string[]): void {
  if (ids.length > 100 || new Set(ids).size !== ids.length)
    throw new RangeError('message proof batch must contain at most 100 distinct IDs')
}

async function readMessageIdsForUserInSnapshot(
  snapshot: AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  ids: readonly string[],
  options: Readonly<{
    authorizationRecordLimit?: number
    bodyByteBudget?: number
    includeMentionsInBodyBudget?: boolean
  }>
): Promise<ProjectedMessagePage> {
  // The channel check proves membership too, with the same refusal.
  const channel = await requireChannelAccess(
    snapshot,
    workspaceId,
    channelId,
    principal,
    'read',
    false,
    undefined,
    options.authorizationRecordLimit
  )
  if (!ids.length)
    return options.bodyByteBudget === undefined
      ? { messages: [] }
      : {
          bodyByteBudget: options.bodyByteBudget,
          bodyJsonBytes: 0,
          bodyWithheldRows: 0,
          bodyWithinByteBudget: true,
          messages: [],
        }
  const condition = and(
    eq(messages.workspaceId, workspaceId),
    eq(messages.channelId, channelId),
    inArray(messages.id, [...ids])
  )
  const rows: MessageRow[] =
    options.bodyByteBudget === undefined
      ? await snapshot
          .select()
          .from(messages)
          .where(condition)
          .orderBy(asc(messages.sequence))
          .limit(ids.length)
      : await snapshot
          .select({
            ...getTableColumns(messages),
            bodySealed: sql<SealedMessageBody | null>`null`,
          })
          .from(messages)
          .where(condition)
          .orderBy(asc(messages.sequence))
          .limit(ids.length)
  return projectMessageRowsForUser(
    snapshot,
    workspaceId,
    channel,
    principal,
    rows,
    undefined,
    options.bodyByteBudget,
    options.includeMentionsInBodyBudget
  )
}

export function getMessageForUser(
  database: Database,
  workspaceId: string,
  messageId: string,
  principal: UserPrincipalRef,
  options: Readonly<{ now?: string }> = {}
) {
  return inReadSnapshot(database, (snapshot) =>
    getMessageForUserInSnapshot(snapshot, workspaceId, messageId, principal, options)
  )
}

async function getMessageForUserInSnapshot(
  database: Database,
  workspaceId: string,
  messageId: string,
  principal: UserPrincipalRef,
  options: Readonly<{ now?: string }>
) {
  const message = await requireMessageForPrincipal(database, workspaceId, messageId, principal)
  const channel = await requireChannelAccess(database, workspaceId, message.channelId, principal)
  // A message whose reply or thread ancestry the reader cannot see is indistinguishable from a
  // missing message.
  if ((await filterVisibleMessageRows(database, [message])).length === 0)
    throw new Error('Message unavailable')
  if (channel.kind !== 'group') return messageSummary(database, message)
  // Check the target and every direct reply/thread reference before loading
  // message content, mentions, or artifact references.
  const now = options.now ?? new Date().toISOString()
  const visible = await projectGroupHistoryVisibleRows(
    database,
    workspaceId,
    message.channelId,
    principal,
    [message],
    now,
    channel.lifecycleState !== 'active'
  )
  if (!visible.length) throw new Error('Message unavailable')
  return messageSummary(database, visible[0]!)
}

/**
 * The set form of `getMessageForUser` for one channel: which of `ids` the reader may see now.
 *
 * Every id passes the same gates the single read applies (workspace membership, channel access,
 * reply and thread ancestry, and for a group the join point and sharing grants), in one read
 * snapshot instead of one per id. An id outside the workspace or the channel is simply absent.
 * A refusal that is not about one message (workspace or channel unavailable) throws exactly as
 * the single read does, so a caller that maps it to "not visible" sees every id hidden.
 */
export function readableChannelMessageIdsForUser(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  ids: readonly string[],
  options: Readonly<{ now?: string }> = {}
): Promise<ReadonlySet<string>> {
  assertMessageProofBatch(ids)
  return inReadSnapshot(database, async (snapshot) => {
    if (!ids.length) return new Set<string>()
    // The channel check proves membership too, with the same refusal.
    const channel = await requireChannelAccess(snapshot, workspaceId, channelId, principal)
    const rows = await snapshot
      .select({
        channelId: messages.channelId,
        createdAt: messages.createdAt,
        id: messages.id,
        replyToMessageId: messages.replyToMessageId,
        sequence: messages.sequence,
        threadRootMessageId: messages.threadRootMessageId,
        workspaceId: messages.workspaceId,
      })
      .from(messages)
      .where(
        and(
          eq(messages.workspaceId, workspaceId),
          eq(messages.channelId, channelId),
          inArray(messages.id, [...ids])
        )
      )
      .limit(ids.length)
    const ancestryVisibleRows = await filterVisibleMessageRows(snapshot, rows)
    const visibleRows =
      channel.kind === 'group'
        ? await projectGroupHistoryVisibleRows(
            snapshot,
            workspaceId,
            channelId,
            principal,
            ancestryVisibleRows,
            options.now ?? new Date().toISOString(),
            channel.lifecycleState !== 'active'
          )
        : ancestryVisibleRows
    const visible = new Set<string>()
    for (const row of visibleRows) visible.add(row.id)
    return visible
  })
}

/** Check target and thread-parent history before a mutation can reveal version state. */
async function requireGroupMutationHistory(
  transaction: AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  message: MessageRow,
  principal: UserPrincipalRef
) {
  await transaction
    .select({ id: channels.id })
    .from(channels)
    .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
    .limit(1)
    .for('update')
  // The roster is locked once and shared by the turn gate and the history check; the write fence
  // order stays channel, admissions and grants, then sharing grants.
  const roster = await loadGroupRoster(transaction, workspaceId, channelId, { forUpdate: true })
  const admission = admissionForParticipant(roster, { kind: 'user', userId: principal.userId })
  if (
    decideGroupTurn({ admission, groupId: channelId, now: new Date().toISOString() }).action !==
    'allow'
  )
    throw new Error('Channel unavailable')
  const sharingGrants = await loadGroupSharingGrants(transaction, workspaceId, channelId, {
    forUpdate: true,
  })
  const now = new Date().toISOString()
  const relatedIds = new Set([
    message.id,
    ...(message.threadRootMessageId ? [message.threadRootMessageId] : []),
    ...(message.replyToMessageId ? [message.replyToMessageId] : []),
  ])
  const missingIds = [...relatedIds].filter((id) => id !== message.id)
  const relatedRows = missingIds.length
    ? await transaction
        .select()
        .from(messages)
        .where(and(eq(messages.workspaceId, workspaceId), inArray(messages.id, missingIds)))
    : []
  const relatedById = new Map(relatedRows.map((row) => [row.id, row]))
  for (const relatedId of relatedIds) {
    const related = relatedId === message.id ? message : relatedById.get(relatedId)
    if (!related || related.channelId !== channelId) throw new Error('Message unavailable')
    const decision = decideGroupHistoryRead({
      admission,
      entry: { occurredAt: related.createdAt.toISOString(), sequence: related.sequence },
      groupId: channelId,
      now,
      sharingGrants,
    })
    if (decision.action !== 'allow') throw new Error('Message unavailable')
  }
}

export async function editMessage(
  database: AgentHqDatabase,
  workspaceId: string,
  messageId: string,
  principal: UserPrincipalRef,
  input: Readonly<{
    bodyContentRefId?: string | null
    bodySealed?: SealedMessageBody | null
  }>,
  expectedVersion: number
) {
  return database.transaction(async (transaction) => {
    const message = await requireMessageForPrincipal(transaction, workspaceId, messageId, principal)
    const channel = await requireChannelAccess(
      transaction,
      workspaceId,
      message.channelId,
      principal,
      'write'
    )
    if (channel.kind === 'group')
      await requireGroupMutationHistory(transaction, workspaceId, channel.id, message, principal)
    // A message the writer cannot see is unavailable to change, before any version check can tell.
    if ((await filterVisibleMessageRows(transaction, [message])).length === 0)
      throw new Error('Message unavailable')
    // The message goes on carrying its sender's name, so nobody else may change its words.
    if (message.senderKind !== 'user' || message.senderUserId !== principal.userId)
      throw new Error('Message unavailable')
    if (message.deletedAt) throw new Error('Message unavailable')
    if (message.version !== expectedVersion) throw new Error('Message version conflict')
    if (
      Boolean(input.bodyContentRefId) === Boolean(input.bodySealed) ||
      // An edit is sealed as a body for the message it changes.
      (input.bodySealed &&
        (!isSealedMessageBody(input.bodySealed) ||
          input.bodySealed.field !== 'body' ||
          input.bodySealed.messageId !== messageId))
    )
      throw new Error('Message body invalid')
    const now = new Date()
    const [updated] = await transaction
      .update(messages)
      .set({
        bodyContentRefId: input.bodyContentRefId ?? null,
        bodySealed: input.bodySealed ?? null,
        editedAt: now,
        updatedAt: now,
        version: message.version + 1,
      })
      .where(
        and(
          eq(messages.id, messageId),
          eq(messages.workspaceId, workspaceId),
          eq(messages.version, expectedVersion),
          isNull(messages.deletedAt)
        )
      )
      .returning()
    if (!updated) throw new Error('Message version conflict')
    if (input.bodyContentRefId)
      await attachMessageContentRef(transaction, workspaceId, input.bodyContentRefId, messageId)
    await appendWorkspaceEvent(transaction, {
      eventType: 'message.updated',
      payload: { actorUserId: principal.userId, messageId, version: updated.version },
      workspaceId,
    })
    return messageSummary(transaction, updated)
  })
}

export async function deleteMessage(
  database: AgentHqDatabase,
  workspaceId: string,
  messageId: string,
  principal: UserPrincipalRef,
  expectedVersion: number
) {
  return database.transaction(async (transaction) => {
    const message = await requireMessageForPrincipal(transaction, workspaceId, messageId, principal)
    const channel = await requireChannelAccess(
      transaction,
      workspaceId,
      message.channelId,
      principal,
      'write'
    )
    if (channel.kind === 'group')
      await requireGroupMutationHistory(transaction, workspaceId, channel.id, message, principal)
    // A message the writer cannot see is unavailable to change, before any version check can tell.
    if ((await filterVisibleMessageRows(transaction, [message])).length === 0)
      throw new Error('Message unavailable')
    // Another person's words are only theirs, or an owner's or admin's, to remove. What an Agent or
    // the product said has no author to ask, so anyone who writes here may.
    if (message.senderKind === 'user' && message.senderUserId !== principal.userId) {
      const access = await requireProjectAccessScope(
        transaction,
        workspaceId,
        principal,
        'Message unavailable'
      )
      if (!access.privileged) throw new Error('Message unavailable')
    }
    if (message.deletedAt) throw new Error('Message unavailable')
    if (message.version !== expectedVersion) throw new Error('Message version conflict')
    const now = new Date()
    const [deleted] = await transaction
      .update(messages)
      // A deleted message keeps no body, sealed or not.
      .set({
        bodyContentRefId: null,
        bodySealed: null,
        bodyStatus: null,
        deletedAt: now,
        updatedAt: now,
        version: message.version + 1,
      })
      .where(
        and(
          eq(messages.id, messageId),
          eq(messages.workspaceId, workspaceId),
          eq(messages.version, expectedVersion)
        )
      )
      .returning()
    if (!deleted) throw new Error('Message version conflict')
    // Nor does any turn it asked for keep a copy of the prompt.
    await transaction
      .update(leadTurnIntents)
      .set({ promptSealed: null })
      .where(and(eq(leadTurnIntents.messageId, messageId), isNotNull(leadTurnIntents.promptSealed)))
    if (!deleted.threadRootMessageId)
      await retreatChannelLatestSequence(transaction, deleted.channelId, deleted.sequence)
    await appendWorkspaceEvent(transaction, {
      eventType: 'message.deleted',
      payload: { actorUserId: principal.userId, messageId, version: deleted.version },
      workspaceId,
    })
    return messageSummary(transaction, deleted)
  })
}
