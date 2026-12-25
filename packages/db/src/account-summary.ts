import type { AccountWorkspaceSummary, UserPrincipalRef } from '@adea-ai/types'
import { sql } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import {
  groupHistoryAccessByUser,
  channelIsAmongGroups,
  groupHistoryMessageAndThreadVisibleCondition,
  groupSummaryMessageVisibleCondition,
  userChannelVisibility,
} from './group-participation-store'
import type { GroupHistoryAccess } from './group-participation-store'
import {
  readChannelsWithVisibleUnreadMessage,
  readHiddenUnreadMentionCounts,
  unreadMentionCount,
  unreadMentionCounts,
} from './message-visibility-frontier'
import {
  channelReadStates,
  channels,
  groupAdmissions,
  messages,
  projectMembers,
  projects,
  workspaceMemberships,
  workspaces,
} from './schema'
import { inReadSnapshot } from './transactions'

type Database = AgentHqDatabase | AgentHqTransaction

/** One channel's row in the summary query. A channel with no membership row is `null`. */
type SummaryChannelRow = {
  channelId: string | null
  manuallyUnread: boolean
  mentions: number | string
  hasGroupAdmission: boolean
  hasUnreadReply: boolean
  ordinaryUnread: boolean
  sortOrder: number
  workspaceId: string
}

/**
 * Counts-only unread status for every live workspace the principal belongs to
 * (ADR 0011, "Counts-only cross-workspace status") with one grouped result
 * query, bounded group-admission lookup, and selective reply-ancestry checks.
 *
 * Membership is the only authority: the query starts from the principal's own
 * memberships, so a workspace they do not belong to can never appear. Channel
 * visibility mirrors read state (`listAccessibleChannelIds`): active channels
 * that are workspace-visible or that list the user as a participant, and whose
 * project (if any) the user may see under ADR 0012 — owners and admins see
 * every project, everyone else sees `workspace` projects and the `members`
 * projects that list them (`visibleProjectCondition`).
 *
 * - `unreadChannels` counts channels with a live top-level message the user can
 *   see past their channel frontier, or that the user marked unread. A top-level
 *   reply is counted only while its whole ancestry is visible: the statement
 *   returns each channel's ordinary unread flag and whether it has an unread
 *   reply, and only the channels that need it are checked, in pages, against the
 *   same gate history applies. Thread-only replies do not count here; the
 *   in-workspace read state still reports them.
 * - `mentions` counts live, unread top-level messages in those channels that
 *   mention the user (`message_mentions`).
 *
 * Nothing in the result names a channel, message, or person.
 *
 * Every open client polls this each minute. A user whose last read found no group admission and no
 * reply whose ancestry must be checked is asked for in one statement, which is its own snapshot.
 * That statement looks for both again, and its answer stands only when it finds neither; otherwise
 * it is dropped and the snapshot reads everything.
 */
export async function accountWorkspaceSummaries(
  database: Database,
  principal: UserPrincipalRef
): Promise<readonly AccountWorkspaceSummary[]> {
  if (!('rollback' in database) && oneStatementUsers.has(principal.userId)) {
    const rows = await readSummaryRows(database, principal, new Map())
    if (oneStatementIsEnough(rows)) return summariesOf(rows, new Set(), new Map())
    oneStatementUsers.delete(principal.userId)
  }
  return inReadSnapshot(database, (snapshot) =>
    accountWorkspaceSummariesInSnapshot(snapshot, principal)
  )
}

/**
 * Users to ask for in one statement first. It only picks between two reads that give the same
 * answer: no answer is kept, and a user wrongly listed costs one statement more, once.
 */
const oneStatementUsers = new Set<string>()
const ONE_STATEMENT_USERS_LIMIT = 1_000

const oneStatementIsEnough = (rows: readonly SummaryChannelRow[]) =>
  !rows.some((row) => row.hasGroupAdmission || row.hasUnreadReply)

async function accountWorkspaceSummariesInSnapshot(
  database: Database,
  principal: UserPrincipalRef
): Promise<readonly AccountWorkspaceSummary[]> {
  const now = new Date().toISOString()
  const historyAccess = await groupHistoryAccessByUser(database, principal.userId, now)
  const channelRows = await readSummaryRows(database, principal, historyAccess)
  // Only a channel with an unread reply needs the ancestry gate. With none, this adds no
  // statement.
  const candidates = channelRows.filter((row) => row.channelId !== null && row.hasUnreadReply)
  const withVisibleMessage = candidates.length
    ? await readChannelsWithVisibleUnreadMessage(database, principal, {
        channelIds: candidates.map((row) => row.channelId!),
        groupHistory: historyAccess,
        workspaceIds: [...new Set(candidates.map((row) => row.workspaceId))],
      })
    : new Set<string>()
  const hiddenMentions = candidates.length
    ? await readHiddenUnreadMentionCounts(database, principal, {
        channelIds: candidates.map((row) => row.channelId!),
        groupHistory: historyAccess,
        workspaceIds: [...new Set(candidates.map((row) => row.workspaceId))],
      })
    : new Map<string, number>()
  if (oneStatementIsEnough(channelRows)) {
    if (oneStatementUsers.size >= ONE_STATEMENT_USERS_LIMIT) oneStatementUsers.clear()
    oneStatementUsers.add(principal.userId)
  }
  return summariesOf(channelRows, withVisibleMessage, hiddenMentions)
}

async function readSummaryRows(
  database: Database,
  principal: UserPrincipalRef,
  historyAccess: ReadonlyMap<string, GroupHistoryAccess>
): Promise<readonly SummaryChannelRow[]> {
  const inForce = [...historyAccess.keys()]
  const rows = await database.execute<SummaryChannelRow>(sql`
    with unread_mention as materialized (${unreadMentionCounts({
      userId: principal.userId,
      visible: groupHistoryVisible('message', historyAccess),
    })})
    select
      membership.workspace_id as "workspaceId",
      membership.sort_order as "sortOrder",
      channel.id as "channelId",
      coalesce(read_state.manually_unread, false) as "manuallyUnread",
      (
        channel.latest_message_sequence > coalesce(read_state.last_read_sequence, 0)
        and exists (
          select 1 from ${messages} as unread
          where unread.channel_id = channel.id
            and unread.workspace_id = channel.workspace_id
            and unread.thread_root_message_id is null
            and unread.deleted_at is null
            and unread.reply_to_message_id is null
            and unread.sequence > coalesce(read_state.last_read_sequence, 0)
            and ${groupHistoryVisible('unread', historyAccess)}
        )
      ) as "ordinaryUnread",
      case when channel.latest_message_sequence > coalesce(read_state.last_read_sequence, 0) then exists (
        select 1 from ${messages} as reply
        where reply.channel_id = channel.id
          and reply.workspace_id = channel.workspace_id
          and reply.thread_root_message_id is null
          and reply.deleted_at is null
          and reply.reply_to_message_id is not null
          and reply.sequence > coalesce(read_state.last_read_sequence, 0)
          and ${groupHistoryVisible('reply', historyAccess)}
      ) else false end as "hasUnreadReply",
      ${unreadMentionCount} as "mentions",
      exists (
        select 1 from ${groupAdmissions} as admission
        where admission.principal_kind = 'user' and admission.user_id = ${principal.userId}
      ) as "hasGroupAdmission"
    from ${workspaceMemberships} as membership
    inner join ${workspaces} as workspace
      on workspace.id = membership.workspace_id and workspace.deleted_at is null
    left join ${channels} as channel
      on channel.workspace_id = membership.workspace_id
      and channel.lifecycle_state = 'active'
      and ${userChannelVisibility({
        channelId: sql.raw('channel.id'),
        inForceGroupIds: inForce,
        kind: sql.raw('channel.kind'),
        userId: principal.userId,
        visibility: sql.raw('channel.visibility'),
      })}
      and (
        channel.project_id is null
        or membership.role in ('owner', 'admin')
        or exists (
          select 1 from ${projects} as project
          where project.id = channel.project_id
            and project.visibility <> 'members'
        )
        or exists (
          select 1 from ${projectMembers} as project_member
          where project_member.project_id = channel.project_id
            and project_member.user_id = membership.user_id
        )
      )
    left join ${channelReadStates} as read_state
      on read_state.workspace_id = channel.workspace_id
      and read_state.user_id = membership.user_id
      and read_state.channel_id = channel.id
    where membership.user_id = ${principal.userId}
    order by membership.sort_order asc, membership.workspace_id asc
  `)
  return [...rows]
}

function summariesOf(
  channelRows: readonly SummaryChannelRow[],
  withVisibleMessage: ReadonlySet<string>,
  hiddenMentions: ReadonlyMap<string, number>
): readonly AccountWorkspaceSummary[] {
  const summaries = new Map<string, { mentions: number; unreadChannels: number }>()
  for (const row of channelRows) {
    const summary = summaries.get(row.workspaceId) ?? { mentions: 0, unreadChannels: 0 }
    if (row.channelId !== null) {
      const unread =
        row.manuallyUnread || row.ordinaryUnread || withVisibleMessage.has(row.channelId)
      if (unread) summary.unreadChannels += 1
      summary.mentions += Math.max(
        0,
        Number(row.mentions) - (hiddenMentions.get(row.channelId) ?? 0)
      )
    }
    summaries.set(row.workspaceId, summary)
  }
  return Object.freeze(
    [...summaries].map(([workspaceId, summary]) =>
      Object.freeze({
        mentions: summary.mentions,
        unreadChannels: summary.unreadChannels,
        workspaceId,
      })
    )
  )
}

function groupHistoryVisible(alias: string, access: ReadonlyMap<string, GroupHistoryAccess>) {
  if (!access.size) return sql`true`
  const channelId = sql.raw(`${alias}.channel_id`)
  const sequence = sql.raw(`${alias}.sequence`)
  const threadRootMessageId = sql.raw(`${alias}.thread_root_message_id`)
  return sql`(
    not ${channelIsAmongGroups(channelId, access.keys())}
    or (
      ${groupHistoryMessageAndThreadVisibleCondition({
        channelId,
        sequence,
        threadRootMessageId,
        access,
      })}
      and ${groupSummaryMessageVisibleCondition({ channelId, sequence, access })}
    )
  )`
}
