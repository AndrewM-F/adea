/*
 * Current read facts for messages with reply ancestry: the newest top-level sequence a reader
 * can see in a channel, and the unread top-level replies whose ancestry the reader cannot see.
 * Unread counts, the exposed frontier, mark-read and the account summaries all use these, so a
 * reply counts only while its whole reference chain is visible. Visibility is decided by the
 * shared ancestry gate that history and search apply (`filterVisibleMessageRows`); nothing here
 * widens access.
 *
 * Bounds. Every read is a page, and each page is gated in one bulk pass, so the statement
 * count grows with pages, never with replies.
 * - The stored frontier `channels.latest_message_sequence` is the starting point and is
 *   indexed. A channel whose newest top-level message is not a reply costs nothing more.
 * - A walk past hidden replies reads the channel index downwards in batches of WALK_BATCH,
 *   gates each batch once, and stops at the first visible message. It costs the hidden
 *   replies at the top of that channel, in batches.
 * - Unread replies are scanned in keyset pages of UNREAD_REPLY_PAGE, in message sequence
 *   order. Only per-channel counts are kept between pages, never the rows.
 * Nothing reads history below a reader's watermark or above a visible message.
 */
import type { UserPrincipalRef } from '@adea-ai/types'
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import { filterVisibleMessageRows } from './message-visibility'
import {
  channelIsAmongGroups,
  groupHistoryMessageAndThreadVisibleCondition,
  groupSummaryMessageAndThreadVisibleCondition,
  groupSummaryMessageVisibleCondition,
} from './group-participation-store'
import type { GroupHistoryAccess } from './group-participation-store'
import { channelReadStates, channels, messageMentions, messages, threadReadStates } from './schema'

type Database = AgentHqDatabase | AgentHqTransaction

/** Walk batch size: one indexed read and one bulk gate per batch of top-level messages. */
const WALK_BATCH = 64

/** Unread replies read and gated per page of a scan. */
const UNREAD_REPLY_PAGE = 200

type MessageFact = Readonly<{
  channelId: string
  id: string
  replyToMessageId: string | null
  sequence: number
  threadRootMessageId: string | null
  workspaceId: string
}>

const messageFact = {
  channelId: messages.channelId,
  id: messages.id,
  replyToMessageId: messages.replyToMessageId,
  sequence: messages.sequence,
  threadRootMessageId: messages.threadRootMessageId,
  workspaceId: messages.workspaceId,
}

/**
 * The stored frontier message of a channel: the newest live top-level message. A caller
 * that already joined it in its own query passes it, so the frontier costs no extra read.
 */
export type TopMessage = Readonly<{
  id: string
  replyToMessageId: string | null
  sequence: number
  threadRootMessageId: string | null
}>

/** The ids of rows with reply ancestry that the reader may currently see. */
async function visibleMessageIds(
  database: Database,
  rows: readonly Pick<TopMessage, 'id' | 'replyToMessageId' | 'threadRootMessageId'>[]
): Promise<ReadonlySet<string>> {
  const gated = rows.filter((row) => row.replyToMessageId !== null)
  if (!gated.length) return new Set()
  const visible = await filterVisibleMessageRows(database, gated)
  return new Set(visible.map((row) => row.id))
}

/**
 * The newest top-level sequence in one channel that the reader can see, starting below
 * `below`. A message that is not a reply is always visible; a reply is visible only when its
 * whole ancestry is. Returns 0 when nothing visible remains.
 */
async function walkVisibleFrom(
  database: Database,
  channel: Readonly<{ channelId: string; workspaceId: string }>,
  below: number,
  groupHistory: ReadonlyMap<string, GroupHistoryAccess>
): Promise<number> {
  let cursor = below
  for (;;) {
    const groupVisible = groupHistory.size
      ? sql`(${channels.kind} <> 'group' or (
          ${groupHistoryMessageAndThreadVisibleCondition({
            channelId: sql`${messages.channelId}`,
            sequence: sql`${messages.sequence}`,
            threadRootMessageId: sql`${messages.threadRootMessageId}`,
            access: groupHistory,
          })}
          and ${groupSummaryMessageAndThreadVisibleCondition({
            channelId: sql`${messages.channelId}`,
            sequence: sql`${messages.sequence}`,
            threadRootMessageId: sql`${messages.threadRootMessageId}`,
            access: groupHistory,
          })}
        ))`
      : undefined
    const batch: MessageFact[] = await database
      .select(messageFact)
      .from(messages)
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .where(
        and(
          eq(messages.workspaceId, channel.workspaceId),
          eq(messages.channelId, channel.channelId),
          isNull(messages.threadRootMessageId),
          isNull(messages.deletedAt),
          lt(messages.sequence, cursor),
          ...(groupVisible ? [groupVisible] : [])
        )
      )
      .orderBy(desc(messages.sequence))
      .limit(WALK_BATCH)
    if (!batch.length) return 0
    const visible = await visibleMessageIds(database, batch)
    for (const row of batch)
      if (row.replyToMessageId === null || visible.has(row.id)) return row.sequence
    cursor = batch.at(-1)!.sequence
  }
}

/**
 * The newest top-level sequence each channel exposes to the reader. `latestSequence` is
 * the stored frontier. The result is that frontier, or the newest visible message below
 * it when the stored frontier is a reply whose ancestry the reader may not see.
 */
export async function readVisibleTopLevelFrontiers(
  database: Database,
  channelRows: ReadonlyArray<
    Readonly<{
      channelId: string
      latestSequence: number
      /**
       * The stored frontier message when the caller joined it (`null` if the frontier is stale).
       * Omit it to have it looked up here.
       */
      top?: TopMessage | null
      /** The caller's joined top was already filtered by this group's history predicates. */
      topIsGroupVisible?: boolean
      workspaceId: string
    }>
  >,
  groupHistory: ReadonlyMap<string, GroupHistoryAccess> = new Map()
): Promise<Map<string, number>> {
  const frontiers = new Map<string, number>()
  const pending = channelRows.filter((row) => row.latestSequence > 0)
  for (const row of channelRows) if (row.latestSequence <= 0) frontiers.set(row.channelId, 0)
  if (!pending.length) return frontiers

  // Sequence is globally unique, so one indexed lookup finds the stored frontier message of
  // every pending channel that did not join it.
  const unjoined = pending.filter(
    (row) =>
      row.top === undefined || (groupHistory.has(row.channelId) && row.topIsGroupVisible !== true)
  )
  const groupVisible = groupHistory.size
    ? sql`(${channels.kind} <> 'group' or (
        ${groupHistoryMessageAndThreadVisibleCondition({
          channelId: sql`${messages.channelId}`,
          sequence: sql`${messages.sequence}`,
          threadRootMessageId: sql`${messages.threadRootMessageId}`,
          access: groupHistory,
        })}
        and ${groupSummaryMessageVisibleCondition({
          channelId: sql`${messages.channelId}`,
          sequence: sql`${messages.sequence}`,
          access: groupHistory,
        })}
      ))`
    : undefined
  const looked: TopMessage[] = unjoined.length
    ? await database
        .select({
          id: messages.id,
          replyToMessageId: messages.replyToMessageId,
          sequence: messages.sequence,
          threadRootMessageId: messages.threadRootMessageId,
        })
        .from(messages)
        .innerJoin(channels, eq(channels.id, messages.channelId))
        .where(
          and(
            inArray(
              messages.sequence,
              unjoined.map((row) => row.latestSequence)
            ),
            isNull(messages.threadRootMessageId),
            isNull(messages.deletedAt),
            ...(groupVisible ? [groupVisible] : [])
          )
        )
    : []
  const lookedByChannel = new Map<string, TopMessage>()
  for (const row of looked) {
    const channel = unjoined.find((candidate) => candidate.latestSequence === row.sequence)
    if (channel) lookedByChannel.set(channel.channelId, row)
  }
  const tops = new Map<string, TopMessage | null>()
  for (const row of pending) {
    tops.set(
      row.channelId,
      row.top !== undefined && (!groupHistory.has(row.channelId) || row.topIsGroupVisible === true)
        ? row.top
        : (lookedByChannel.get(row.channelId) ?? null)
    )
  }
  const visible = await visibleMessageIds(
    database,
    [...tops.values()].filter((top): top is TopMessage => top !== null)
  )

  for (const row of pending) {
    const top = tops.get(row.channelId) ?? null
    if (top && (top.replyToMessageId === null || visible.has(top.id))) {
      frontiers.set(row.channelId, top.sequence)
      continue
    }
    // A stored frontier with no live message is stale: walk from just above it. A hidden
    // reply walks from just below it.
    frontiers.set(
      row.channelId,
      await walkVisibleFrom(
        database,
        { channelId: row.channelId, workspaceId: row.workspaceId },
        top ? top.sequence : row.latestSequence + 1,
        groupHistory
      )
    )
  }
  return frontiers
}

/**
 * The reader's unread top-level mentions counted per channel, as a CTE body for a statement that
 * lists channels. The reader's mentions are read once for the statement, not once per channel; and
 * a materialized CTE runs only when a row asks for its count (`unreadMentionCount`), so a reader
 * with nothing unread pays nothing. It decides no access: the outer statement picks the channels,
 * and `visible` limits a group's messages (aliased `message`) to what the reader may count.
 */
export function unreadMentionCounts(
  options: Readonly<{ channelId?: string; userId: string; visible: SQL }>
): SQL {
  return sql`
    select message.channel_id, count(*) as count
    from ${messageMentions} as mentioned
    inner join ${messages} as message on message.id = mentioned.message_id
    inner join ${channels} as mentioned_channel on mentioned_channel.id = message.channel_id
    left join ${channelReadStates} as mentioned_read_state
      on mentioned_read_state.workspace_id = mentioned_channel.workspace_id
      and mentioned_read_state.user_id = ${options.userId}
      and mentioned_read_state.channel_id = mentioned_channel.id
    where mentioned.principal_kind = 'user'
      and mentioned.user_id = ${options.userId}
      ${options.channelId ? sql`and message.channel_id = ${options.channelId}::uuid` : sql``}
      and message.thread_root_message_id is null
      and message.deleted_at is null
      and message.sequence > coalesce(mentioned_read_state.last_read_sequence, 0)
      and ${options.visible}
    group by message.channel_id
  `
}

/** One `channel` row's count from the `unread_mention` CTE, read only past its read frontier. */
export const unreadMentionCount = sql`(
      case when channel.latest_message_sequence > coalesce(read_state.last_read_sequence, 0) then
        coalesce((
          select unread_mention.count from unread_mention
          where unread_mention.channel_id = channel.id
        ), 0)
      else 0
      end
    )`

type UnreadReplyScope = Readonly<{
  channelIds?: readonly string[]
  groupHistory?: ReadonlyMap<string, GroupHistoryAccess>
  workspaceIds: readonly string[]
}>

/** Limits a group channel's messages to the history this reader was granted. */
function groupReplyVisibleCondition(
  access: ReadonlyMap<string, GroupHistoryAccess> | undefined
): SQL | undefined {
  if (!access?.size) return undefined
  const channelId = sql`${messages.channelId}`
  const sequence = sql`${messages.sequence}`
  return sql`(${channels.kind} <> 'group' or (
        ${groupHistoryMessageAndThreadVisibleCondition({
          channelId,
          sequence,
          threadRootMessageId: sql`${messages.threadRootMessageId}`,
          access,
        })}
        and ${groupSummaryMessageVisibleCondition({ channelId, sequence, access })}
      ))`
}

/**
 * Unread top-level replies in message sequence order, one keyset page at a time, with the ids in
 * the page whose whole ancestry the reader can see. A message mentions a user at most once, so
 * `mentionsOnly` narrows the rows without repeating any.
 */
async function* unreadReplyPages(
  database: Database,
  principal: UserPrincipalRef,
  scope: UnreadReplyScope,
  options: Readonly<{ mentionsOnly?: boolean }> = {}
): AsyncGenerator<Readonly<{ rows: readonly MessageFact[]; visibleIds: ReadonlySet<string> }>> {
  if (!scope.workspaceIds.length || scope.channelIds?.length === 0) return
  const groupVisible = groupReplyVisibleCondition(scope.groupHistory)
  let after = 0
  for (;;) {
    const unread = database
      .select(messageFact)
      .from(channels)
      .leftJoin(
        channelReadStates,
        and(
          eq(channelReadStates.workspaceId, channels.workspaceId),
          eq(channelReadStates.userId, principal.userId),
          eq(channelReadStates.channelId, channels.id)
        )
      )
      .innerJoin(
        messages,
        and(
          eq(messages.channelId, channels.id),
          eq(messages.workspaceId, channels.workspaceId),
          sql`${messages.sequence} > coalesce(${channelReadStates.lastReadSequence}, 0)`
        )
      )
      .$dynamic()
    const rows: MessageFact[] = await (
      options.mentionsOnly
        ? unread.innerJoin(
            messageMentions,
            and(
              eq(messageMentions.workspaceId, messages.workspaceId),
              eq(messageMentions.messageId, messages.id),
              eq(messageMentions.principalKind, 'user'),
              eq(messageMentions.userId, principal.userId)
            )
          )
        : unread
    )
      .where(
        and(
          inArray(channels.workspaceId, [...scope.workspaceIds]),
          ...(scope.channelIds ? [inArray(channels.id, [...scope.channelIds])] : []),
          sql`${channels.latestMessageSequence} > coalesce(${channelReadStates.lastReadSequence}, 0)`,
          isNull(messages.threadRootMessageId),
          isNull(messages.deletedAt),
          isNotNull(messages.replyToMessageId),
          ...(groupVisible ? [groupVisible] : []),
          gt(messages.sequence, after)
        )
      )
      .orderBy(asc(messages.sequence))
      .limit(UNREAD_REPLY_PAGE)
    if (!rows.length) return
    const visibleIds = new Set(
      (await filterVisibleMessageRows(database, rows)).map((row) => row.id)
    )
    yield { rows, visibleIds }
    if (rows.length < UNREAD_REPLY_PAGE) return
    after = rows.at(-1)!.sequence
  }
}

/** Counts the hidden rows per channel, page by page, so no rows are held between pages. */
async function countHiddenReplies(
  pages: ReturnType<typeof unreadReplyPages>
): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  for await (const { rows, visibleIds } of pages)
    for (const row of rows)
      if (!visibleIds.has(row.id)) counts.set(row.channelId, (counts.get(row.channelId) ?? 0) + 1)
  return counts
}

/**
 * Unread top-level replies whose ancestry the reader cannot see, counted per channel. Only the
 * counts are kept, page by page, so the memory held does not grow with the number of replies.
 */
export async function readHiddenUnreadCounts(
  database: Database,
  principal: UserPrincipalRef,
  scope: UnreadReplyScope
): Promise<Map<string, number>> {
  return countHiddenReplies(unreadReplyPages(database, principal, scope))
}

/** Hidden unread top-level messages mentioning this user, counted for account summaries. */
export async function readHiddenUnreadMentionCounts(
  database: Database,
  principal: UserPrincipalRef,
  scope: UnreadReplyScope
): Promise<Map<string, number>> {
  return countHiddenReplies(unreadReplyPages(database, principal, scope, { mentionsOnly: true }))
}

/**
 * Channels with an unread top-level reply the reader can see. A group reply to a message from
 * before the reader's join counts, as history shows it with the reference redacted.
 */
export async function readChannelsWithVisibleUnreadMessage(
  database: Database,
  principal: UserPrincipalRef,
  scope: UnreadReplyScope & Readonly<{ channelIds: readonly string[] }>
): Promise<Set<string>> {
  const channelIds = [...new Set(scope.channelIds)]
  const found = new Set<string>()
  for await (const { rows, visibleIds } of unreadReplyPages(database, principal, {
    ...scope,
    channelIds,
  })) {
    for (const row of rows) if (visibleIds.has(row.id)) found.add(row.channelId)
    if (found.size === channelIds.length) break
  }
  return found
}

/**
 * Unread thread replies the reader may no longer see, per channel. A thread counts as read state
 * counts it: the replies past its watermark, plus one for a manual mark. Only the threads with
 * unread are read, one row each, and their roots are decided in one batch. A deleted root hides
 * its thread, as read state leaves it out. A visible thread is left to the caller's own count, so
 * this returns only what must be subtracted.
 */
export async function readHiddenThreadUnreadCounts(
  database: Database,
  principal: UserPrincipalRef,
  scope: Readonly<{
    channelIds: readonly string[]
    groupHistory?: ReadonlyMap<string, GroupHistoryAccess>
    workspaceIds: readonly string[]
  }>
): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  if (!scope.channelIds.length || !scope.workspaceIds.length) return counts
  // The caller never counted replies outside the reader's group history, so they are not
  // subtracted either.
  const groupThread = {
    access: scope.groupHistory ?? new Map<string, GroupHistoryAccess>(),
    channelId: sql`${messages.channelId}`,
    sequence: sql`${messages.sequence}`,
    threadRootMessageId: sql`${messages.threadRootMessageId}`,
  }
  const groupVisible = groupThread.access.size
    ? sql`(
        not ${channelIsAmongGroups(groupThread.channelId, groupThread.access.keys())}
        or (
          ${groupHistoryMessageAndThreadVisibleCondition(groupThread)}
          and ${groupSummaryMessageAndThreadVisibleCondition(groupThread)}
        )
      )`
    : undefined
  const threads = await database
    .select({
      channelId: messages.channelId,
      manuallyUnread: threadReadStates.manuallyUnread,
      threadRootMessageId: messages.threadRootMessageId,
      unread:
        sql<number>`count(*) filter (where ${messages.sequence} > coalesce(${threadReadStates.lastReadSequence}, 0))`.mapWith(
          Number
        ),
    })
    .from(messages)
    .leftJoin(
      threadReadStates,
      and(
        eq(threadReadStates.workspaceId, messages.workspaceId),
        eq(threadReadStates.userId, principal.userId),
        eq(threadReadStates.threadRootMessageId, messages.threadRootMessageId)
      )
    )
    .where(
      and(
        inArray(messages.workspaceId, [...scope.workspaceIds]),
        inArray(messages.channelId, [...scope.channelIds]),
        isNotNull(messages.threadRootMessageId),
        isNull(messages.deletedAt),
        ...(groupVisible ? [groupVisible] : [])
      )
    )
    .groupBy(
      messages.channelId,
      messages.threadRootMessageId,
      threadReadStates.lastReadSequence,
      threadReadStates.manuallyUnread
    )
    .having(
      sql`count(*) filter (where ${messages.sequence} > coalesce(${threadReadStates.lastReadSequence}, 0)) > 0 or coalesce(${threadReadStates.manuallyUnread}, false)`
    )
  const rootIds = threads.map((thread) => thread.threadRootMessageId!)
  const rootRows = rootIds.length
    ? await database
        .select()
        .from(messages)
        .where(
          and(
            inArray(messages.id, rootIds),
            isNull(messages.threadRootMessageId),
            isNull(messages.deletedAt)
          )
        )
    : []
  const visibleRoots = new Set(
    (await filterVisibleMessageRows(database, rootRows)).map((row) => row.id)
  )
  for (const thread of threads) {
    if (visibleRoots.has(thread.threadRootMessageId!)) continue
    const unread = thread.unread + (thread.manuallyUnread ? 1 : 0)
    counts.set(thread.channelId, (counts.get(thread.channelId) ?? 0) + unread)
  }
  return counts
}
