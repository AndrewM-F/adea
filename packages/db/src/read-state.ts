import type {
  ChannelReadStateSummary,
  ThreadReadStateSummary,
  UserPrincipalRef,
} from '@adea-ai/types'
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import {
  ABSENT_GRANT_WINDOW,
  admissionFromRow,
  admissionInForce,
  audienceGrantFromRow,
  channelIsAmongGroups,
  type GroupHistoryAccess,
  groupChannelIdsInForce,
  groupHistoryAccessByUser,
  groupHistoryMessageAndThreadVisibleCondition,
  groupSummaryMessageAndThreadVisibleCondition,
  groupSummaryMessageVisibleCondition,
  resolveAdmissionWindow,
  userChannelVisibility,
} from './group-participation-store'
import {
  type ProjectAccessScope,
  requireProjectAccessScope,
  visibleProjectCondition,
} from './project-access'
import { appendWorkspaceEvent, inReadSnapshot } from './transactions'
import {
  readHiddenUnreadCounts,
  readVisibleTopLevelFrontiers,
  type TopMessage,
} from './message-visibility-frontier'
import { filterVisibleMessageRows } from './message-visibility'
import {
  channelReadStates,
  channels,
  groupAdmissions,
  groupAudienceGrants,
  legacyAudienceQuarantine,
  groupSharingGrants,
  messages,
  threadReadStates,
} from './schema'

type Database = AgentHqDatabase | AgentHqTransaction

/** A column of the read state's per-thread reply aggregate. */
const aggregated = (column: string) => sql.raw(`thread_aggregate.${column}`)

/** Shared empty thread list: a channel without threads gets the same frozen [] each read. */
const EMPTY_THREADS: readonly ThreadReadStateSummary[] = Object.freeze([])

/** Whether a group message's sequence is inside the bound threshold map for its channel. */
const messageVisible = (thresholds: SQLWrapper, channelId: SQL, sequence: SQL) =>
  sql`coalesce(${sequence} >= (${thresholds} ->> ${channelId}::text)::bigint, false)`

/** Bound group history predicates for one read, built once from the admissions map. */
function readStateGroupScope(
  database: Database,
  historyAccess: ReadonlyMap<string, GroupHistoryAccess>
) {
  if (!historyAccess.size) return undefined
  const groupIds: Record<string, boolean> = {}
  const historyThresholds: Record<string, number> = {}
  const summaryThresholds: Record<string, number> = {}
  for (const [channelId, history] of historyAccess) {
    const key = channelId.toLowerCase()
    groupIds[key] = true
    historyThresholds[key] = history.includesEarlierHistory ? 0 : history.joinedSequence
    summaryThresholds[key] = history.includesEarlierSummary ? 0 : history.joinedSequence
  }
  const cte = database.$with('read_state_scope', {
    groupIds: sql<Record<string, boolean>>`group_ids`.as('group_ids'),
    historyThresholds: sql<Record<string, number>>`history_thresholds`.as('history_thresholds'),
    summaryThresholds: sql<Record<string, number>>`summary_thresholds`.as('summary_thresholds'),
  }).as(sql`select
      ${JSON.stringify(groupIds)}::jsonb as group_ids,
      ${JSON.stringify(historyThresholds)}::jsonb as history_thresholds,
      ${JSON.stringify(summaryThresholds)}::jsonb as summary_thresholds`)
  return {
    cte,
    columns: {
      groupIds: cte.groupIds,
      historyThresholds: cte.historyThresholds,
      summaryThresholds: cte.summaryThresholds,
    },
  }
}

// Active channels the principal can see: workspace-visible or listing them as
// a participant (groups by canonical admission), outside every hidden project.
// The id listing, the read state summary and its thread aggregate all use this
// one predicate, so they can never disagree about which channels are in scope.
export function accessibleChannelCondition(
  workspaceId: string,
  principal: UserPrincipalRef,
  scope: ProjectAccessScope,
  inForceGroupIds: readonly string[]
) {
  return and(
    eq(channels.workspaceId, workspaceId),
    eq(channels.lifecycleState, 'active'),
    visibleProjectCondition(channels.projectId, scope),
    userChannelVisibility({
      channelId: sql`${channels.id}`,
      inForceGroupIds,
      kind: sql`${channels.kind}`,
      userId: principal.userId,
      visibility: sql`${channels.visibility}`,
    })
  )
}

function accessibleChannelIds(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef,
  scope: ProjectAccessScope,
  inForceGroupIds: readonly string[]
) {
  return database
    .select({ id: channels.id })
    .from(channels)
    .where(accessibleChannelCondition(workspaceId, principal, scope, inForceGroupIds))
}

export function listAccessibleChannelIds(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef
) {
  return inReadSnapshot(database, (snapshot) =>
    queryAccessibleChannelIds(snapshot, workspaceId, principal)
  )
}

async function queryAccessibleChannelIds(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef
) {
  // Hidden projects' channels are not accessible, so their read state, unread
  // counts and search scope never reach a principal who cannot see them. The
  // scope and the group admissions are independent reads, sent together.
  const [scope, inForce] = await Promise.all([
    requireProjectAccessScope(database, workspaceId, principal, 'Read state unavailable'),
    groupChannelIdsInForce(database, principal.userId, new Date().toISOString(), workspaceId),
  ])
  return accessibleChannelIds(database, workspaceId, principal, scope, [...inForce]).orderBy(
    asc(channels.id)
  )
}

/**
 * Lock and revalidate candidate group access for a read-state write. Candidate
 * ids come from the caller's existing READ COMMITTED write transaction, so
 * this second, locked decision orders a racing grant revoke before or after
 * the state write. This helper locks channel, admission, then grant rows;
 * group posts also lock the channel before resolving standing, while grant
 * revocation updates only the grant row.
 */
async function lockCurrentGroupChannelIdsForReadStateWrite(
  transaction: AgentHqTransaction,
  workspaceId: string,
  channelIds: readonly string[],
  principal: UserPrincipalRef
): Promise<Readonly<{ groupIds: ReadonlySet<string>; inForceGroupIds: ReadonlySet<string> }>> {
  if (!channelIds.length) return { groupIds: new Set(), inForceGroupIds: new Set() }

  const lockedChannels = await transaction
    .select({ id: channels.id, lifecycleState: channels.lifecycleState })
    .from(channels)
    .where(
      and(
        eq(channels.workspaceId, workspaceId),
        eq(channels.kind, 'group'),
        sql`${channels.id} = any(${sql.param([...channelIds])}::uuid[])`
      )
    )
    .orderBy(asc(channels.id))
    .for('update')
  const groupIds = new Set(lockedChannels.map(({ id }) => id))
  const activeGroupIds = lockedChannels
    .filter(({ lifecycleState }) => lifecycleState === 'active')
    .map(({ id }) => id)
  if (!activeGroupIds.length) return { groupIds, inForceGroupIds: new Set() }

  const admissions = await transaction
    .select()
    .from(groupAdmissions)
    .where(
      and(
        eq(groupAdmissions.workspaceId, workspaceId),
        eq(groupAdmissions.principalKind, 'user'),
        eq(groupAdmissions.userId, principal.userId),
        sql`not exists (
          select 1 from ${legacyAudienceQuarantine}
          where ${legacyAudienceQuarantine.workspaceId} = ${groupAdmissions.workspaceId}
            and ${legacyAudienceQuarantine.channelId} = ${groupAdmissions.channelId}
            and ${legacyAudienceQuarantine.principalKind} = ${groupAdmissions.principalKind}
            and ${legacyAudienceQuarantine.principalId} = ${groupAdmissions.userId}
        )`,
        sql`${groupAdmissions.channelId} = any(${sql.param(activeGroupIds)}::uuid[])`
      )
    )
    .orderBy(
      asc(groupAdmissions.channelId),
      asc(groupAdmissions.createdAt),
      asc(groupAdmissions.id)
    )
    .for('update')
  const grantIds = [...new Set(admissions.map(({ authGrantId }) => authGrantId))]
  const grants = grantIds.length
    ? await transaction
        .select()
        .from(groupAudienceGrants)
        .where(
          and(
            eq(groupAudienceGrants.workspaceId, workspaceId),
            sql`${groupAudienceGrants.channelId} = any(${sql.param(activeGroupIds)}::uuid[])`,
            sql`${groupAudienceGrants.grantId} = any(${sql.param(grantIds)}::text[])`
          )
        )
        .orderBy(asc(groupAudienceGrants.channelId), asc(groupAudienceGrants.grantId))
        .for('update')
    : []
  if (activeGroupIds.length)
    await transaction
      .select({ id: groupSharingGrants.id })
      .from(groupSharingGrants)
      .where(
        and(
          eq(groupSharingGrants.workspaceId, workspaceId),
          sql`${groupSharingGrants.channelId} = any(${sql.param(activeGroupIds)}::uuid[])`
        )
      )
      .orderBy(asc(groupSharingGrants.channelId), asc(groupSharingGrants.grantId))
      .for('update')
  const grantsByChannel = new Map<string, Map<string, (typeof grants)[number]>>()
  for (const grant of grants) {
    let byGrant = grantsByChannel.get(grant.channelId)
    if (!byGrant) grantsByChannel.set(grant.channelId, (byGrant = new Map()))
    byGrant.set(grant.grantId, grant)
  }
  const now = new Date().toISOString()
  const inForceGroupIds = new Set<string>()
  for (const row of admissions) {
    const grantRow = grantsByChannel.get(row.channelId)?.get(row.authGrantId)
    const audienceGrant = grantRow ? audienceGrantFromRow(row.channelId, grantRow) : null
    const grantWindow = audienceGrant
      ? resolveAdmissionWindow(
          {
            authorization: {
              groupId: row.authGroupId,
              grantId: row.authGrantId,
              revision: row.authRevision,
            },
            participant: { kind: 'user', userId: principal.userId },
          },
          { audience: [audienceGrant], enlistment: [] },
          row.channelId
        )
      : ABSENT_GRANT_WINDOW
    const admission = admissionFromRow(row.channelId, row, grantWindow)
    if (admissionInForce(admission, row.channelId, now)) inForceGroupIds.add(row.channelId)
  }
  return { groupIds, inForceGroupIds }
}

async function requireChannel(
  database: AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef
) {
  // This is a write-side authorization gate inside the mutation's existing
  // transaction, not a product read. Keep its READ COMMITTED semantics. Its
  // row locks make the standing decision serialize with a racing grant revoke.
  const scope = await requireProjectAccessScope(
    database,
    workspaceId,
    principal,
    'Read state unavailable'
  )
  // The accessible-channel rule for this one channel, with the group taken as in force: only a
  // group has an admission to read, and it is read next.
  const [channel] = await database
    .select({ kind: channels.kind })
    .from(channels)
    .where(
      and(
        eq(channels.id, channelId),
        accessibleChannelCondition(workspaceId, principal, scope, [channelId])
      )
    )
  if (!channel) throw new Error('Read state unavailable')
  if (channel.kind !== 'group') return false
  const inForce = await groupChannelIdsInForce(
    database,
    principal.userId,
    new Date().toISOString(),
    workspaceId,
    { channelIds: [channelId] }
  )
  if (!inForce.has(channelId)) throw new Error('Read state unavailable')
  const locked = await lockCurrentGroupChannelIdsForReadStateWrite(
    database,
    workspaceId,
    [channelId],
    principal
  )
  if (!locked.inForceGroupIds.has(channelId)) throw new Error('Read state unavailable')
  return true
}

/**
 * Per-channel unread state for one user, computed in the database.
 *
 * Five data reads regardless of workspace size: the project access scope's
 * two indexed reads, one canonical group admission/grant lookup, then two
 * aggregates issued together. A root call also uses one read-only snapshot.
 *
 * - Channels. Each accessible channel with its read state row. The stored newest
 *   live top-level sequence is `channels.latest_message_sequence`, which message
 *   create and delete maintain in their own transactions. The exposed frontier
 *   is the newest one the reader can see, and the top-level unread count drops
 *   replies whose ancestry the reader cannot see (see message-visibility-frontier).
 *   The top-level unread count is only computed when the
 *   stored frontier is past the read frontier, and then it is an index range scan
 *   over the unread messages alone, so a read channel costs no message access.
 * - Threads. One row per thread root with at least one live reply, grouped by
 *   (channel, thread root) with that user's thread read state, carrying the
 *   newest reply sequence and the replies past the thread's read frontier. A thread
 *   whose root the reader cannot currently see (hidden reply ancestry) is left out
 *   whole, with its unread count; its replies and watermark are kept, not reset.
 *
 * This used to load every live message of every accessible channel into the
 * application and count there, on every GET and after every mark.
 */
/** The most conversations a changed-conversations read state (`channelIds`) may name. */
export const READ_STATE_CHANNEL_IDS_LIMIT = 256

/**
 * `channelIds` narrows the answer to those conversations (each with its threads): the ones a
 * client learned changed. A conversation the caller cannot read, or that is archived, is left
 * out, so a client drops it. Without it every accessible conversation is answered.
 */
export function listReadStateForUser(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef,
  options: Readonly<{ channelIds?: readonly string[] }> = {}
): Promise<readonly ChannelReadStateSummary[]> {
  if (options.channelIds && options.channelIds.length > READ_STATE_CHANNEL_IDS_LIMIT)
    throw new RangeError(
      `read state may name at most ${READ_STATE_CHANNEL_IDS_LIMIT} conversations`
    )
  if (options.channelIds?.length === 0) return Promise.resolve(Object.freeze([]))
  return inReadSnapshot(database, (snapshot) =>
    listReadStateForUserInSnapshot(snapshot, workspaceId, principal, options.channelIds)
  )
}

async function listReadStateForUserInSnapshot(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef,
  channelIds?: readonly string[]
): Promise<readonly ChannelReadStateSummary[]> {
  // Independent reads, sent together.
  const [scope, historyAccess] = await Promise.all([
    requireProjectAccessScope(database, workspaceId, principal, 'Read state unavailable'),
    groupHistoryAccessByUser(database, principal.userId, new Date().toISOString(), workspaceId),
  ])
  const inForce = [...historyAccess.keys()]
  const channelReadFrontier = sql`coalesce(${channelReadStates.lastReadSequence}, 0)`
  const groupScope = readStateGroupScope(database, historyAccess)
  const groupColumns = groupScope?.columns
  const channelInGroups = (channelId: SQL) =>
    groupColumns ? sql`(${groupColumns.groupIds} ? ${channelId}::text)` : sql`false`
  const historyVisible = (channelId: SQL, sequence: SQL) =>
    messageVisible(groupColumns!.historyThresholds, channelId, sequence)
  const summaryVisible = (channelId: SQL, sequence: SQL) =>
    messageVisible(groupColumns!.summaryThresholds, channelId, sequence)
  const topMessage = alias(messages, 'top_message')
  // Both predicates below are applied only to top-level messages (thread root is null), where
  // the shared thread-root gate is already satisfied. Summary visibility carries its own
  // threshold; the exposed frontier also requires history visibility.
  const visibleSummaryTopLevel = groupColumns
    ? sql`(
        ${summaryVisible(sql`${messages.channelId}`, sql`${messages.sequence}`)}
        and ${historyVisible(sql`${messages.channelId}`, sql`${messages.sequence}`)}
      )`
    : sql`true`
  // Earlier-summary sharing may expose unread aggregates without allowing the
  // reader to see earlier messages or use their sequences as a read frontier.
  const aggregateVisibleSummaryTopLevel = groupColumns
    ? summaryVisible(sql`${messages.channelId}`, sql`${messages.sequence}`)
    : sql`true`
  // The thread aggregate's reply visibility, for the replies of `table` (the messages table or an
  // alias of it). Replies always name a thread root, so both history and summary visibility are
  // checked against the message and its root in one root lookup.
  const visibleGroupThreadReply = (table: {
    channelId: SQL
    sequence: SQL
    threadRootMessageId: SQL
  }) =>
    groupColumns
      ? sql`(
        not ${channelInGroups(table.channelId)}
        or (
          ${historyVisible(table.channelId, table.sequence)}
          and ${summaryVisible(table.channelId, table.sequence)}
          and exists (
            select 1 from ${messages} as history_root
            where history_root.id = ${table.threadRootMessageId}
              and history_root.channel_id = ${table.channelId}
              and ${historyVisible(
                sql.raw('history_root.channel_id'),
                sql.raw('history_root.sequence')
              )}
              and ${summaryVisible(
                sql.raw('history_root.channel_id'),
                sql.raw('history_root.sequence')
              )}
          )
        )
      )`
      : sql`true`
  // A non-group channel's newest live top-level sequence is the stored frontier, which message
  // create and delete keep exact; only a group, whose reader may see less, reads messages for it.
  const latestVisibleTopLevel =
    sql<number>`case when ${channels.kind} <> 'group' then ${channels.latestMessageSequence} else coalesce((
    select max(${messages.sequence}) from ${messages}
    where ${messages.workspaceId} = ${workspaceId}
      and ${messages.channelId} = ${channels.id}
      and ${messages.threadRootMessageId} is null
      and ${messages.deletedAt} is null
      and ${visibleSummaryTopLevel}
  ), 0) end`.mapWith(Number)
  const threadRoot = alias(messages, 'read_state_thread_root')
  const threadBase = database
    .select({
      channelId: sql<string>`${messages.channelId}`.as('channel_id'),
      latestSequence: sql<number>`max(${messages.sequence})`.mapWith(Number).as('latest_sequence'),
      lastReadSequence: sql<number | null>`${threadReadStates.lastReadSequence}`
        .mapWith(threadReadStates.lastReadSequence)
        .as('last_read_sequence'),
      manuallyUnread: sql<boolean | null>`${threadReadStates.manuallyUnread}`
        .mapWith(threadReadStates.manuallyUnread)
        .as('manually_unread'),
      readAt: sql<Date | null>`${threadReadStates.readAt}`
        .mapWith(threadReadStates.readAt)
        .as('read_at'),
      threadRootMessageId: sql<string>`${messages.threadRootMessageId}`.as(
        'thread_root_message_id'
      ),
      unreadCount:
        sql<number>`count(*) filter (where ${messages.sequence} > coalesce(${threadReadStates.lastReadSequence}, 0))`
          .mapWith(Number)
          .as('unread_count'),
      updatedAt: sql<Date | null>`${threadReadStates.updatedAt}`
        .mapWith(threadReadStates.updatedAt)
        .as('updated_at'),
    })
    .from(messages)
    .innerJoin(channels, eq(channels.id, messages.channelId))
  const threadScoped = groupScope ? threadBase.crossJoin(groupScope.cte) : threadBase
  const threadAggregate = threadScoped
    .leftJoin(
      threadReadStates,
      and(
        eq(threadReadStates.workspaceId, workspaceId),
        eq(threadReadStates.userId, principal.userId),
        eq(threadReadStates.threadRootMessageId, messages.threadRootMessageId)
      )
    )
    .where(
      and(
        eq(messages.workspaceId, workspaceId),
        accessibleChannelCondition(workspaceId, principal, scope, inForce),
        ...(channelIds ? [inArray(messages.channelId, [...channelIds])] : []),
        isNotNull(messages.threadRootMessageId),
        isNull(messages.deletedAt),
        visibleGroupThreadReply({
          channelId: sql`${messages.channelId}`,
          sequence: sql`${messages.sequence}`,
          threadRootMessageId: sql`${messages.threadRootMessageId}`,
        })
      )
    )
    .groupBy(
      messages.channelId,
      messages.threadRootMessageId,
      threadReadStates.lastReadSequence,
      threadReadStates.manuallyUnread,
      threadReadStates.readAt,
      threadReadStates.updatedAt
    )
    .as('thread_aggregate')
  // The top-level messages past the read frontier, read once per channel: how many the reader
  // may count, and whether any of them is a reply (whose ancestry may hide it). The count names
  // a message column so it aggregates these rows, not the outer channel's. The stored
  // frontier bounds every live top-level sequence, group or not, so a read channel touches no
  // message at all.
  const unreadTopLevel = database
    .select({
      count:
        sql<number>`count(${messages.sequence}) filter (where ${channels.kind} <> 'group' or ${aggregateVisibleSummaryTopLevel})`.as(
          'unread_top_level_count'
        ),
      hasReply: sql<boolean>`bool_or(${messages.replyToMessageId} is not null)`.as(
        'unread_top_level_has_reply'
      ),
    })
    .from(messages)
    .where(
      and(
        sql`${channels.latestMessageSequence} > ${channelReadFrontier}`,
        eq(messages.workspaceId, workspaceId),
        eq(messages.channelId, channels.id),
        isNull(messages.threadRootMessageId),
        isNull(messages.deletedAt),
        sql`${messages.sequence} > ${channelReadFrontier}`
      )
    )
    .as('unread_top_level')
  const channelBase = (groupScope ? database.with(groupScope.cte) : database)
    .select({
      channelId: channels.id,
      hasUnreadReply: sql<boolean>`coalesce(${unreadTopLevel.hasReply}, false)`.mapWith(Boolean),
      lastReadSequence: channelReadStates.lastReadSequence,
      latestTopLevelSequence: latestVisibleTopLevel,
      manuallyUnread: channelReadStates.manuallyUnread,
      readAt: channelReadStates.readAt,
      topCreatedAt: topMessage.createdAt,
      topId: topMessage.id,
      topReplyToMessageId: topMessage.replyToMessageId,
      topLevelUnreadCount: sql<number>`coalesce(${unreadTopLevel.count}, 0)`.mapWith(Number),
      updatedAt: channelReadStates.updatedAt,
    })
    .from(channels)
  const channelScoped = groupScope ? channelBase.crossJoin(groupScope.cte) : channelBase
  const channelRowsQuery = channelScoped
    .leftJoin(
      channelReadStates,
      and(
        eq(channelReadStates.workspaceId, workspaceId),
        eq(channelReadStates.userId, principal.userId),
        eq(channelReadStates.channelId, channels.id)
      )
    )
    .leftJoinLateral(unreadTopLevel, sql`true`)
    .leftJoin(
      topMessage,
      and(
        eq(topMessage.channelId, channels.id),
        eq(topMessage.workspaceId, workspaceId),
        eq(topMessage.sequence, latestVisibleTopLevel),
        isNull(topMessage.threadRootMessageId),
        isNull(topMessage.deletedAt)
      )
    )
    .where(
      and(
        accessibleChannelCondition(workspaceId, principal, scope, inForce),
        ...(channelIds ? [inArray(channels.id, [...channelIds])] : [])
      )
    )
    .orderBy(asc(channels.id))
  const threadRowsQuery = (groupScope ? database.with(groupScope.cte) : database)
    .select({
      channelId: sql<string>`${aggregated('channel_id')}`,
      lastReadSequence: sql<number | null>`${aggregated('last_read_sequence')}`.mapWith(
        threadReadStates.lastReadSequence
      ),
      latestSequence: sql<number>`${aggregated('latest_sequence')}`.mapWith(Number),
      manuallyUnread: sql<boolean | null>`${aggregated('manually_unread')}`.mapWith(
        threadReadStates.manuallyUnread
      ),
      readAt: sql<Date | null>`${aggregated('read_at')}`.mapWith(threadReadStates.readAt),
      rootId: threadRoot.id,
      rootReplyToMessageId: threadRoot.replyToMessageId,
      threadRootMessageId: sql<string>`${aggregated('thread_root_message_id')}`,
      unreadCount: sql<number>`${aggregated('unread_count')}`.mapWith(Number),
      updatedAt: sql<Date | null>`${aggregated('updated_at')}`.mapWith(threadReadStates.updatedAt),
    })
    .from(threadAggregate)
    .innerJoin(
      threadRoot,
      and(
        sql`${threadRoot.id} = ${aggregated('thread_root_message_id')}`,
        eq(threadRoot.workspaceId, workspaceId),
        sql`${threadRoot.channelId} = ${aggregated('channel_id')}`,
        isNull(threadRoot.threadRootMessageId),
        isNull(threadRoot.deletedAt)
      )
    )
  const [channelRows, threadRows] = await Promise.all([channelRowsQuery, threadRowsQuery])
  if (!channelRows.length) return Object.freeze([])

  // Top-level replies count only while their whole ancestry is visible. The exposed frontier
  // is the newest message the reader can see, and unread counts drop replies the reader may
  // not see. See message-visibility-frontier for the bounds. A channel with no reply past its
  // watermark needs no ancestry read: the joined frontier message is not a reply, so the
  // common case costs no statement here at all.
  const frontiers = await readVisibleTopLevelFrontiers(
    database,
    channelRows.map((row) => ({
      channelId: row.channelId,
      latestSequence: row.latestTopLevelSequence,
      top:
        row.latestTopLevelSequence > 0
          ? row.topId
            ? {
                id: row.topId,
                replyToMessageId: row.topReplyToMessageId,
                sequence: row.latestTopLevelSequence,
                threadRootMessageId: null,
              }
            : null
          : undefined,
      workspaceId,
      topIsGroupVisible: historyAccess.has(row.channelId),
    })),
    historyAccess
  )
  // When the newest visible top-level message was sent. It names the message the frontier
  // already exposes, so a group member never sees activity from history outside their window.
  // The joined frontier message answers it unless ancestry moved the frontier back, which
  // is the only case that reads again.
  const activityByChannel = new Map<string, Date>()
  const movedFrontiers: { channelId: string; sequence: number }[] = []
  for (const row of channelRows) {
    const sequence = frontiers.get(row.channelId) ?? 0
    if (sequence <= 0) continue
    if (sequence === row.latestTopLevelSequence && row.topCreatedAt)
      activityByChannel.set(row.channelId, row.topCreatedAt)
    else movedFrontiers.push({ channelId: row.channelId, sequence })
  }
  if (movedFrontiers.length) {
    const rows = await database
      .select({ channelId: messages.channelId, createdAt: messages.createdAt })
      .from(messages)
      .where(
        and(
          eq(messages.workspaceId, workspaceId),
          isNull(messages.threadRootMessageId),
          isNull(messages.deletedAt),
          sql`(${messages.channelId}, ${messages.sequence}) in (${sql.join(
            movedFrontiers.map((pair) => sql`(${pair.channelId}::uuid, ${pair.sequence}::bigint)`),
            sql`, `
          )})`
        )
      )
    for (const row of rows) activityByChannel.set(row.channelId, row.createdAt)
  }
  const replyChannelIds = channelRows
    .filter((row) => row.hasUnreadReply)
    .map((row) => row.channelId)
  const hiddenByChannel = replyChannelIds.length
    ? await readHiddenUnreadCounts(database, principal, {
        channelIds: replyChannelIds,
        groupHistory: historyAccess,
        workspaceIds: [workspaceId],
      })
    : new Map<string, number>()

  // A thread is shown, and counted, only while its root is visible to the reader. A hidden root
  // leaves the thread out whole: its replies stay stored and its watermark is not touched. A
  // top-level root needs no ancestry gate; only roots that are themselves replies are sent.
  const visibleThreadRoots = new Set<string>()
  const gatedThreadRoots: {
    id: string
    replyToMessageId: string | null
    threadRootMessageId: null
  }[] = []
  for (const row of threadRows) {
    if (row.rootReplyToMessageId === null) visibleThreadRoots.add(row.threadRootMessageId)
    else
      gatedThreadRoots.push({
        id: row.rootId,
        replyToMessageId: row.rootReplyToMessageId,
        threadRootMessageId: null,
      })
  }
  if (gatedThreadRoots.length)
    for (const row of await filterVisibleMessageRows(database, gatedThreadRoots))
      visibleThreadRoots.add(row.id)
  const visibleThreads: { channelId: string; thread: ThreadReadStateSummary }[] = []
  for (const row of threadRows) {
    if (!visibleThreadRoots.has(row.threadRootMessageId)) continue
    visibleThreads.push({
      channelId: row.channelId,
      thread: Object.freeze({
        lastReadSequence: Math.min(row.lastReadSequence ?? 0, row.latestSequence),
        latestSequence: row.latestSequence,
        manuallyUnread: row.manuallyUnread ?? false,
        ...(row.readAt ? { readAt: row.readAt.toISOString() } : {}),
        threadRootMessageId: row.threadRootMessageId,
        unreadCount: row.unreadCount,
        ...(row.updatedAt ? { updatedAt: row.updatedAt.toISOString() } : {}),
      }),
    })
  }
  // Sort all threads once, newest reply first with the root id tie-break. Buckets keep their
  // relative order when appended, so each channel's list is already in output order.
  visibleThreads.sort(
    (left, right) =>
      right.thread.latestSequence - left.thread.latestSequence ||
      left.thread.threadRootMessageId.localeCompare(right.thread.threadRootMessageId)
  )
  const threadsByChannel = new Map<string, ThreadReadStateSummary[]>()
  const threadUnreadByChannel = new Map<string, number>()
  for (const { channelId, thread } of visibleThreads) {
    const bucket = threadsByChannel.get(channelId)
    if (bucket) bucket.push(thread)
    else threadsByChannel.set(channelId, [thread])
    threadUnreadByChannel.set(
      channelId,
      (threadUnreadByChannel.get(channelId) ?? 0) +
        thread.unreadCount +
        (thread.manuallyUnread ? 1 : 0)
    )
  }
  for (const bucket of threadsByChannel.values()) Object.freeze(bucket)

  return Object.freeze(
    channelRows.map((row) => {
      const threads = threadsByChannel.get(row.channelId) ?? EMPTY_THREADS
      const frontier = frontiers.get(row.channelId) ?? 0
      const latestActivityAt = activityByChannel.get(row.channelId)
      const manuallyUnread = row.manuallyUnread ?? false
      const topLevelUnreadCount = Math.max(
        0,
        row.topLevelUnreadCount - (hiddenByChannel.get(row.channelId) ?? 0)
      )
      const threadUnreadCount = threadUnreadByChannel.get(row.channelId) ?? 0
      return Object.freeze({
        channelId: row.channelId,
        latestTopLevelSequence: frontier,
        ...(latestActivityAt ? { latestActivityAt: latestActivityAt.toISOString() } : {}),
        lastReadSequence: Math.min(row.lastReadSequence ?? 0, frontier),
        manuallyUnread,
        ...(row.readAt ? { readAt: row.readAt.toISOString() } : {}),
        threadUnreadCount,
        threads,
        topLevelUnreadCount,
        unread: manuallyUnread || topLevelUnreadCount > 0 || threadUnreadCount > 0,
        ...(row.updatedAt ? { updatedAt: row.updatedAt.toISOString() } : {}),
        workspaceId,
      })
    })
  )
}

/** The newest live, group-authorized message in one thread, or at channel top level. */
async function newestMessage(
  database: Database,
  workspaceId: string,
  channelId: string,
  threadRootMessageId: string | undefined,
  options: Readonly<{
    group: boolean
    historyAccess: ReadonlyMap<string, GroupHistoryAccess>
  }>
): Promise<TopMessage | undefined> {
  const access = options.historyAccess
  const groupVisible = options.group
    ? threadRootMessageId
      ? and(
          groupHistoryMessageAndThreadVisibleCondition({
            channelId: sql`${messages.channelId}`,
            sequence: sql`${messages.sequence}`,
            threadRootMessageId: sql`${messages.threadRootMessageId}`,
            access,
          }),
          groupSummaryMessageAndThreadVisibleCondition({
            channelId: sql`${messages.channelId}`,
            sequence: sql`${messages.sequence}`,
            threadRootMessageId: sql`${messages.threadRootMessageId}`,
            access,
          })
        )
      : and(
          groupSummaryMessageVisibleCondition({
            channelId: sql`${messages.channelId}`,
            sequence: sql`${messages.sequence}`,
            access,
          }),
          groupHistoryMessageAndThreadVisibleCondition({
            channelId: sql`${messages.channelId}`,
            sequence: sql`${messages.sequence}`,
            threadRootMessageId: sql`${messages.threadRootMessageId}`,
            access,
          })
        )
    : null
  const [newest] = await database
    .select({
      id: messages.id,
      replyToMessageId: messages.replyToMessageId,
      sequence: messages.sequence,
      threadRootMessageId: messages.threadRootMessageId,
    })
    .from(messages)
    .where(
      and(
        eq(messages.workspaceId, workspaceId),
        eq(messages.channelId, channelId),
        isNull(messages.deletedAt),
        threadRootMessageId
          ? eq(messages.threadRootMessageId, threadRootMessageId)
          : isNull(messages.threadRootMessageId),
        ...(groupVisible ? [groupVisible] : [])
      )
    )
    .orderBy(desc(messages.sequence))
    .limit(1)
  return newest
}

/** A user's newest currently visible top-level message, capped by live group history. */
async function visibleChannelLatest(
  database: Database,
  workspaceId: string,
  channelId: string,
  isGroup: boolean,
  historyAccess: ReadonlyMap<string, GroupHistoryAccess>
) {
  const top = await newestMessage(database, workspaceId, channelId, undefined, {
    group: isGroup,
    historyAccess,
  })
  const frontiers = await readVisibleTopLevelFrontiers(
    database,
    [{ channelId, latestSequence: top?.sequence ?? 0, top, topIsGroupVisible: true, workspaceId }],
    historyAccess
  )
  return frontiers.get(channelId) ?? 0
}

async function writeChannelState(
  transaction: AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  userId: string,
  target: Readonly<{ lastReadSequence: number; manuallyUnread: boolean }>,
  maxVisibleSequence: number,
  isGroup: boolean
) {
  const [existing] = await transaction
    .select({
      lastReadSequence: channelReadStates.lastReadSequence,
      manuallyUnread: channelReadStates.manuallyUnread,
      readAt: channelReadStates.readAt,
    })
    .from(channelReadStates)
    .where(
      and(
        eq(channelReadStates.workspaceId, workspaceId),
        eq(channelReadStates.userId, userId),
        eq(channelReadStates.channelId, channelId)
      )
    )
    .limit(1)
  // Watermarks are monotonic: a client reporting a stale sequence (for example
  // from a partially loaded message window) must never rewind the frontier and
  // resurrect notifications. Explicit unread is tracked with the manuallyUnread
  // flag instead.
  const monotonicSequence = Math.max(existing?.lastReadSequence ?? 0, target.lastReadSequence)
  const lastReadSequence = isGroup
    ? Math.min(monotonicSequence, maxVisibleSequence)
    : monotonicSequence
  if (
    existing?.lastReadSequence === lastReadSequence &&
    existing.manuallyUnread === target.manuallyUnread
  )
    return false
  const now = new Date()
  await transaction
    .insert(channelReadStates)
    .values({
      channelId,
      lastReadSequence,
      manuallyUnread: target.manuallyUnread,
      readAt: target.manuallyUnread ? existing?.readAt : now,
      userId,
      workspaceId,
    })
    .onConflictDoUpdate({
      target: [
        channelReadStates.workspaceId,
        channelReadStates.userId,
        channelReadStates.channelId,
      ],
      set: {
        // The in-memory max uses a frontier read earlier in this transaction.
        // A normal channel has no row lock to serialize concurrent writers, so
        // PostgreSQL must merge with the current row. Group writes retain their
        // visible-sequence cap; their admission locks serialize that frontier.
        lastReadSequence: isGroup
          ? sql`LEAST(GREATEST(${channelReadStates.lastReadSequence}, excluded.last_read_sequence), ${maxVisibleSequence})`
          : sql`GREATEST(${channelReadStates.lastReadSequence}, excluded.last_read_sequence)`,
        manuallyUnread: target.manuallyUnread,
        readAt: target.manuallyUnread ? existing?.readAt : now,
        updatedAt: now,
        version: sql`${channelReadStates.version} + 1`,
      },
    })
  return true
}

export async function markChannelReadState(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  action: 'read' | 'unread',
  requestedSequence?: number
) {
  await database.transaction(async (transaction) => {
    const isGroup = await requireChannel(transaction, workspaceId, channelId, principal)
    const historyAccess = isGroup
      ? await groupHistoryAccessByUser(
          transaction,
          principal.userId,
          new Date().toISOString(),
          workspaceId
        )
      : new Map()
    const latest = await visibleChannelLatest(
      transaction,
      workspaceId,
      channelId,
      isGroup,
      historyAccess
    )
    if (
      requestedSequence !== undefined &&
      (!Number.isSafeInteger(requestedSequence) || requestedSequence < 0)
    )
      throw new Error('Read state invalid')
    const changed = await writeChannelState(
      transaction,
      workspaceId,
      channelId,
      principal.userId,
      {
        lastReadSequence:
          action === 'read' ? Math.min(requestedSequence ?? latest, latest) : latest,
        manuallyUnread: action === 'unread',
      },
      latest,
      isGroup
    )
    if (changed)
      await appendWorkspaceEvent(transaction, {
        eventType: `channel.${action}`,
        payload: { actorUserId: principal.userId, channelId },
        workspaceId,
      })
  })
  return listReadStateForUser(database, workspaceId, principal)
}

export async function markThreadReadState(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  threadRootMessageId: string,
  principal: UserPrincipalRef,
  action: 'read' | 'unread',
  requestedSequence?: number
) {
  await database.transaction(async (transaction) => {
    const isGroup = await requireChannel(transaction, workspaceId, channelId, principal)
    const historyAccess = isGroup
      ? await groupHistoryAccessByUser(
          transaction,
          principal.userId,
          new Date().toISOString(),
          workspaceId
        )
      : new Map()
    const rootVisible = isGroup
      ? groupHistoryMessageAndThreadVisibleCondition({
          channelId: sql`${messages.channelId}`,
          sequence: sql`${messages.sequence}`,
          threadRootMessageId: sql`${messages.threadRootMessageId}`,
          access: historyAccess,
        })
      : null
    const [root] = await transaction
      .select({
        id: messages.id,
        replyToMessageId: messages.replyToMessageId,
        threadRootMessageId: messages.threadRootMessageId,
      })
      .from(messages)
      .where(
        and(
          eq(messages.id, threadRootMessageId),
          eq(messages.workspaceId, workspaceId),
          eq(messages.channelId, channelId),
          isNull(messages.threadRootMessageId),
          ...(rootVisible ? [rootVisible] : [])
        )
      )
      .limit(1)
    // A thread whose root the reader cannot see is unavailable, as a missing root is. Its
    // watermark is not written, so its replies are still unread when the root returns.
    if (!root) throw new Error('Read state unavailable')
    const newest = await newestMessage(transaction, workspaceId, channelId, threadRootMessageId, {
      group: isGroup,
      historyAccess,
    })
    const latest = newest?.sequence ?? 0
    if ((await filterVisibleMessageRows(transaction, [root])).length === 0)
      throw new Error('Read state unavailable')
    if (
      requestedSequence !== undefined &&
      (!Number.isSafeInteger(requestedSequence) || requestedSequence < 0)
    )
      throw new Error('Read state invalid')
    const [existing] = await transaction
      .select({
        lastReadSequence: threadReadStates.lastReadSequence,
        manuallyUnread: threadReadStates.manuallyUnread,
        readAt: threadReadStates.readAt,
      })
      .from(threadReadStates)
      .where(
        and(
          eq(threadReadStates.workspaceId, workspaceId),
          eq(threadReadStates.userId, principal.userId),
          eq(threadReadStates.threadRootMessageId, threadRootMessageId)
        )
      )
      .limit(1)
    // Thread frontiers are monotonic for the same reason as channel frontiers:
    // stale client sequences must not rewind them.
    const monotonicSequence = Math.max(
      existing?.lastReadSequence ?? 0,
      action === 'read' ? Math.min(requestedSequence ?? latest, latest) : latest
    )
    const lastReadSequence = isGroup ? Math.min(monotonicSequence, latest) : monotonicSequence
    const target = {
      lastReadSequence,
      manuallyUnread: action === 'unread',
    }
    if (
      existing?.lastReadSequence === target.lastReadSequence &&
      existing.manuallyUnread === target.manuallyUnread
    )
      return
    const now = new Date()
    await transaction
      .insert(threadReadStates)
      .values({
        channelId,
        lastReadSequence: target.lastReadSequence,
        manuallyUnread: target.manuallyUnread,
        readAt: target.manuallyUnread ? existing?.readAt : now,
        threadRootMessageId,
        userId: principal.userId,
        workspaceId,
      })
      .onConflictDoUpdate({
        target: [
          threadReadStates.workspaceId,
          threadReadStates.userId,
          threadReadStates.threadRootMessageId,
        ],
        set: {
          // The in-memory max predates this write, so PostgreSQL merges with the
          // current row for normal channels. Group writes keep the visible
          // frontier cap while their admission locks serialize the update.
          lastReadSequence: isGroup
            ? sql`LEAST(GREATEST(${threadReadStates.lastReadSequence}, excluded.last_read_sequence), ${latest})`
            : sql`GREATEST(${threadReadStates.lastReadSequence}, excluded.last_read_sequence)`,
          manuallyUnread: target.manuallyUnread,
          readAt: target.manuallyUnread ? existing?.readAt : now,
          updatedAt: now,
          version: sql`${threadReadStates.version} + 1`,
        },
      })
    await appendWorkspaceEvent(transaction, {
      eventType: `thread.${action}`,
      payload: { actorUserId: principal.userId, channelId, threadRootMessageId },
      workspaceId,
    })
  })
  return listReadStateForUser(database, workspaceId, principal)
}

export async function markAllChannelsRead(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef
) {
  await database.transaction(async (transaction) => {
    const allowed = await queryAccessibleChannelIds(transaction, workspaceId, principal)
    const lockedGroups = await lockCurrentGroupChannelIdsForReadStateWrite(
      transaction,
      workspaceId,
      allowed.map(({ id }) => id),
      principal
    )
    const channelIds = allowed
      .filter(({ id }) => !lockedGroups.groupIds.has(id) || lockedGroups.inForceGroupIds.has(id))
      .map(({ id }) => id)
    if (!channelIds.length) {
      return listReadStateForUser(database, workspaceId, principal)
    }

    const historyAccess = await groupHistoryAccessByUser(
      transaction,
      principal.userId,
      new Date().toISOString(),
      workspaceId
    )
    const visibleGroupTopLevel = groupSummaryMessageVisibleCondition({
      channelId: sql`${messages.channelId}`,
      sequence: sql`${messages.sequence}`,
      access: historyAccess,
    })
    const visibleGroupThread = groupHistoryMessageAndThreadVisibleCondition({
      channelId: sql`${messages.channelId}`,
      sequence: sql`${messages.sequence}`,
      threadRootMessageId: sql`${messages.threadRootMessageId}`,
      access: historyAccess,
    })

    // Batched by construction. This used to issue four round trips per channel
    // and three per thread inside one transaction, so a workspace with 30
    // channels and 300 threads cost roughly a thousand sequential queries —
    // invisible on a local socket, seconds over a remote database. Everything
    // below is a fixed number of statements regardless of workspace size.
    const messageScope = and(
      eq(messages.workspaceId, workspaceId),
      sql`${messages.channelId} = any(${sql.param(channelIds)}::uuid[])`,
      isNull(messages.deletedAt)
    )
    const threadAggregate = transaction
      .select({
        channelId: messages.channelId,
        threadRootMessageId: messages.threadRootMessageId,
        latest: sql<number>`max(${messages.sequence})`.mapWith(Number).as('latest'),
      })
      .from(messages)
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .where(
        and(
          messageScope,
          isNotNull(messages.threadRootMessageId),
          sql`(${channels.kind} <> 'group' or ${visibleGroupThread})`
        )
      )
      .groupBy(messages.channelId, messages.threadRootMessageId)
      .as('thread_frontiers')
    const groupThreadChannel = channelIsAmongGroups(
      sql`${threadAggregate.channelId}`,
      historyAccess.keys()
    )
    const [channelFrontiers, threadFrontiers] = await Promise.all([
      transaction
        .select({
          channelId: channels.id,
          latest:
            sql<number>`case when ${channels.kind} <> 'group' then ${channels.latestMessageSequence} else coalesce((
            select max(${messages.sequence}) from ${messages}
            where ${messages.workspaceId} = ${workspaceId}
              and ${messages.channelId} = ${channels.id}
              and ${messages.threadRootMessageId} is null
              and ${messages.deletedAt} is null
              and ${visibleGroupTopLevel}
          ), 0) end`.mapWith(Number),
          existingLastReadSequence: channelReadStates.lastReadSequence,
          existingManuallyUnread: channelReadStates.manuallyUnread,
        })
        .from(channels)
        .leftJoin(
          channelReadStates,
          and(
            eq(channelReadStates.workspaceId, workspaceId),
            eq(channelReadStates.userId, principal.userId),
            eq(channelReadStates.channelId, channels.id)
          )
        )
        .where(
          and(
            eq(channels.workspaceId, workspaceId),
            sql`${channels.id} = any(${sql.param(channelIds)}::uuid[])`
          )
        ),
      // A thread whose read state is already at the current frontier needs no write. Filtering
      // here keeps unchanged mark-all reads from returning or rewriting every thread.
      transaction
        .select({
          channelId: threadAggregate.channelId,
          threadRootMessageId: threadAggregate.threadRootMessageId,
          latest: sql<number>`${threadAggregate.latest}`.mapWith(Number),
        })
        .from(threadAggregate)
        .leftJoin(
          threadReadStates,
          and(
            eq(threadReadStates.workspaceId, workspaceId),
            eq(threadReadStates.userId, principal.userId),
            eq(threadReadStates.threadRootMessageId, threadAggregate.threadRootMessageId)
          )
        )
        .where(
          sql`(
            ${threadReadStates.id} is null
            or ${threadReadStates.manuallyUnread}
            or (
              ${groupThreadChannel}
              and ${threadReadStates.lastReadSequence} <> ${threadAggregate.latest}
            )
            or (
              not ${groupThreadChannel}
              and ${threadReadStates.lastReadSequence} < ${threadAggregate.latest}
            )
          )`
        ),
    ])
    const visibleChannelFrontiers = await readVisibleTopLevelFrontiers(
      transaction,
      channelFrontiers.map((row) => ({
        channelId: row.channelId,
        latestSequence: row.latest,
        workspaceId,
      })),
      historyAccess
    )

    const channelRowById = new Map(channelFrontiers.map((row) => [row.channelId, row]))
    const now = new Date()
    const channelWrites: {
      channelId: string
      lastReadSequence: number
      manuallyUnread: boolean
      readAt: Date
      userId: string
      workspaceId: string
    }[] = []
    const threadWrites: {
      channelId: string
      lastReadSequence: number
      manuallyUnread: boolean
      readAt: Date
      threadRootMessageId: string
      userId: string
      workspaceId: string
    }[] = []

    for (const channelId of channelIds) {
      const latest = visibleChannelFrontiers.get(channelId) ?? 0
      const row = channelRowById.get(channelId)
      const existing =
        row && row.existingLastReadSequence !== null
          ? {
              lastReadSequence: row.existingLastReadSequence,
              manuallyUnread: row.existingManuallyUnread ?? false,
            }
          : undefined
      // The current visible window is the cap, even if a stale persisted
      // frontier was written before the participant's history narrowed.
      const lastReadSequence = latest
      const isGroup = historyAccess.has(channelId)
      if (
        existing &&
        existing.manuallyUnread === false &&
        (isGroup
          ? existing.lastReadSequence === lastReadSequence
          : existing.lastReadSequence >= lastReadSequence)
      )
        continue
      channelWrites.push({
        channelId,
        lastReadSequence,
        manuallyUnread: false,
        readAt: now,
        userId: principal.userId,
        workspaceId,
      })
    }

    // Mark-all does not run past a thread whose root the reader cannot see: its watermark stays,
    // so its replies are unread again when the root is visible.
    const threadRootIds = [
      ...new Set(
        threadFrontiers.flatMap((row) => (row.threadRootMessageId ? [row.threadRootMessageId] : []))
      ),
    ]
    const threadRootRows = threadRootIds.length
      ? await transaction
          .select({
            id: messages.id,
            replyToMessageId: messages.replyToMessageId,
            threadRootMessageId: messages.threadRootMessageId,
          })
          .from(messages)
          .where(
            and(
              sql`${messages.id} = any(${sql.param(threadRootIds)}::uuid[])`,
              isNull(messages.threadRootMessageId)
            )
          )
      : []
    const visibleThreadRoots = new Set<string>()
    const gatedThreadRoots: {
      id: string
      replyToMessageId: string | null
      threadRootMessageId: null
    }[] = []
    for (const row of threadRootRows) {
      if (row.replyToMessageId === null) visibleThreadRoots.add(row.id)
      else
        gatedThreadRoots.push({
          id: row.id,
          replyToMessageId: row.replyToMessageId,
          threadRootMessageId: null,
        })
    }
    if (gatedThreadRoots.length)
      for (const row of await filterVisibleMessageRows(transaction, gatedThreadRoots))
        visibleThreadRoots.add(row.id)
    for (const row of threadFrontiers) {
      if (!row.threadRootMessageId || !visibleThreadRoots.has(row.threadRootMessageId)) continue
      // Hidden roots have no visible thread frontier to advance or retain.
      const targetThreadSequence = row.latest ?? 0
      threadWrites.push({
        channelId: row.channelId,
        lastReadSequence: targetThreadSequence,
        manuallyUnread: false,
        readAt: now,
        threadRootMessageId: row.threadRootMessageId,
        userId: principal.userId,
        workspaceId,
      })
    }

    const channelCaps = channelWrites
      .filter((row) => historyAccess.has(row.channelId))
      .map((row) => ({
        channelId: row.channelId,
        latest: visibleChannelFrontiers.get(row.channelId) ?? 0,
      }))
    const threadCaps = threadWrites
      .filter((row) => historyAccess.has(row.channelId))
      .map((row) => ({
        threadRootMessageId: row.threadRootMessageId,
        latest: row.lastReadSequence,
      }))
    const channelCapMap = channelCaps.length
      ? JSON.stringify(
          Object.fromEntries(
            channelCaps.map(({ channelId, latest }) => [channelId.toLowerCase(), latest])
          )
        )
      : undefined
    const threadCapMap = threadCaps.length
      ? JSON.stringify(
          Object.fromEntries(
            threadCaps.map(({ threadRootMessageId, latest }) => [
              threadRootMessageId.toLowerCase(),
              latest,
            ])
          )
        )
      : undefined
    const channelFrontierWrite = channelCapMap
      ? sql`least(
          greatest(${channelReadStates.lastReadSequence}, excluded.last_read_sequence),
          coalesce((${channelCapMap}::jsonb ->> excluded.channel_id::text)::bigint, 9223372036854775807)
        )`
      : sql`greatest(${channelReadStates.lastReadSequence}, excluded.last_read_sequence)`
    const threadFrontierWrite = threadCapMap
      ? sql`least(
          greatest(${threadReadStates.lastReadSequence}, excluded.last_read_sequence),
          coalesce((${threadCapMap}::jsonb ->> excluded.thread_root_message_id::text)::bigint, 9223372036854775807)
        )`
      : sql`greatest(${threadReadStates.lastReadSequence}, excluded.last_read_sequence)`

    if (channelWrites.length > 0) {
      const rows = JSON.stringify(channelWrites.map((row) => [row.channelId, row.lastReadSequence]))
      await transaction.execute(sql`
        insert into ${channelReadStates} (
          workspace_id, user_id, channel_id, last_read_sequence, manually_unread, read_at
        )
        select
          ${workspaceId}::uuid,
          ${principal.userId}::uuid,
          (value ->> 0)::uuid,
          (value ->> 1)::bigint,
          false,
          ${now.toISOString()}::timestamptz
        from jsonb_array_elements(${rows}::jsonb) as item(value)
        on conflict (workspace_id, user_id, channel_id) do update set
          last_read_sequence = ${channelFrontierWrite},
          manually_unread = false,
          read_at = excluded.read_at,
          updated_at = excluded.read_at,
          version = ${channelReadStates.version} + 1
      `)
    }
    if (threadWrites.length > 0) {
      const rows = JSON.stringify(
        threadWrites.map((row) => [row.channelId, row.threadRootMessageId, row.lastReadSequence])
      )
      await transaction.execute(sql`
        insert into ${threadReadStates} (
          workspace_id, user_id, channel_id, thread_root_message_id,
          last_read_sequence, manually_unread, read_at
        )
        select
          ${workspaceId}::uuid,
          ${principal.userId}::uuid,
          (value ->> 0)::uuid,
          (value ->> 1)::uuid,
          (value ->> 2)::bigint,
          false,
          ${now.toISOString()}::timestamptz
        from jsonb_array_elements(${rows}::jsonb) as item(value)
        on conflict (workspace_id, user_id, thread_root_message_id) do update set
          last_read_sequence = ${threadFrontierWrite},
          manually_unread = false,
          read_at = excluded.read_at,
          updated_at = excluded.read_at,
          version = ${threadReadStates.version} + 1
      `)
    }

    if (channelWrites.length > 0 || threadWrites.length > 0)
      await appendWorkspaceEvent(transaction, {
        eventType: 'workspace.read_all',
        payload: { actorUserId: principal.userId },
        workspaceId,
      })
  })
  return listReadStateForUser(database, workspaceId, principal)
}
