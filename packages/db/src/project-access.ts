import type { ProjectMemberRole, UserPrincipalRef } from '@adea-ai/types'
import { and, eq, inArray, isNull, not, notInArray, or, sql, type SQL } from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import {
  groupHistoryAccessByUser,
  type GroupHistoryAccess,
  groupHistoryMessageAndThreadVisibleCondition,
  userChannelVisibility,
} from './group-participation-store'
import { filterVisibleMessageRows } from './message-visibility'
import { isReadSnapshot } from './transactions'
import {
  channelParticipants,
  channels,
  contentRefs,
  leadTurnIntents,
  messages,
  projectMembers,
  projects,
  tasks,
  workspaceMemberships,
} from './schema'

type Database = AgentHqDatabase | AgentHqTransaction

/**
 * What one workspace member may see and change across the workspace's
 * projects (ADR 0012).
 *
 * - Owners and admins (`privileged`) see and change every project.
 * - Everyone else sees every `workspace` project, and a `members` project only
 *   when they are listed on it; `hiddenProjectIds` holds the rest.
 * - In a `members` project a listed `viewer` reads only; an `editor` may also
 *   change its content. `workspace` projects keep the workspace role's rules.
 *
 * The scope is resolved with one indexed read and is applied by every
 * query-layer list/get function, so hidden projects, their channels, tasks,
 * messages, read state and search hits never leave the database for a
 * principal who cannot see them.
 */
export type ProjectAccessScope = Readonly<{
  hiddenProjectIds: readonly string[]
  /** Roles on the `members` projects this principal is listed on. */
  memberRoles: ReadonlyMap<string, ProjectMemberRole>
  /** `members` projects of the workspace, visible or not. */
  membersOnlyProjectIds: ReadonlySet<string>
  privileged: boolean
  role: 'owner' | 'admin' | 'member'
  userId: string
}>

/** Scopes already resolved inside one snapshot transaction, by workspace and user. */
const snapshotScopes = new WeakMap<object, Map<string, Promise<ProjectAccessScope | null>>>()

export function resolveProjectAccessScope(
  database: Database,
  workspaceId: string,
  userId: string
): Promise<ProjectAccessScope | null> {
  // Inside one snapshot the membership and project rows cannot change, so a read that resolves
  // the scope again (a nested helper, a second check) reuses the first answer. Outside a snapshot
  // every call reads afresh.
  if (!isReadSnapshot(database)) return readProjectAccessScope(database, workspaceId, userId)
  let scopes = snapshotScopes.get(database)
  if (!scopes) snapshotScopes.set(database, (scopes = new Map()))
  const key = `${workspaceId}:${userId}`
  let scope = scopes.get(key)
  if (!scope) scopes.set(key, (scope = readProjectAccessScope(database, workspaceId, userId)))
  return scope
}

/**
 * One member's scope in one statement: the membership, each `members` project of the
 * workspace, and that member's role on it. It used to be two reads, the membership and then the
 * projects.
 */
async function readProjectAccessScope(
  database: Database,
  workspaceId: string,
  userId: string
): Promise<ProjectAccessScope | null> {
  const rows = await database
    .select({
      memberRole: projectMembers.role,
      projectId: projects.id,
      role: workspaceMemberships.role,
    })
    .from(workspaceMemberships)
    .leftJoin(
      projects,
      and(
        eq(projects.workspaceId, workspaceMemberships.workspaceId),
        eq(projects.visibility, 'members')
      )
    )
    .leftJoin(
      projectMembers,
      and(eq(projectMembers.projectId, projects.id), eq(projectMembers.userId, userId))
    )
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(workspaceMemberships.userId, userId)
      )
    )
  const membership = rows[0]
  if (!membership) return null
  const privileged = membership.role === 'owner' || membership.role === 'admin'
  const membersOnlyProjectIds = new Set<string>()
  const memberRoles = new Map<string, ProjectMemberRole>()
  for (const row of rows) {
    if (!row.projectId) continue
    membersOnlyProjectIds.add(row.projectId)
    if (row.memberRole) memberRoles.set(row.projectId, row.memberRole)
  }
  return Object.freeze({
    hiddenProjectIds: Object.freeze(
      privileged ? [] : [...membersOnlyProjectIds].filter((id) => !memberRoles.has(id))
    ),
    memberRoles,
    membersOnlyProjectIds,
    privileged,
    role: membership.role,
    userId,
  })
}

/** Resolve the scope or fail with the module's indistinguishable error. */
export async function requireProjectAccessScope(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef,
  unavailable: string
): Promise<ProjectAccessScope> {
  const scope = await resolveProjectAccessScope(database, workspaceId, principal.userId)
  if (!scope) throw new Error(unavailable)
  return scope
}

export function canReadProject(scope: ProjectAccessScope, projectId: string | null | undefined) {
  return !projectId || !scope.hiddenProjectIds.includes(projectId)
}

/**
 * Whether the principal may change content inside a project. Only `members`
 * projects add a rule here; a `workspace` project (or no project) defers to
 * the workspace role checked at the route.
 */
export function canWriteProject(scope: ProjectAccessScope, projectId: string | null | undefined) {
  if (!projectId || scope.privileged) return true
  if (!scope.membersOnlyProjectIds.has(projectId)) return true
  return scope.memberRoles.get(projectId) === 'editor'
}

/**
 * Whether this person may change the project's tasks: owners and admins everywhere, anyone else
 * only as an `editor` of that `members` project. A task outside any project needs the workspace role.
 */
export function canWriteProjectTasks(
  scope: ProjectAccessScope,
  projectId: string | null | undefined
) {
  return scope.privileged || isMembersProjectEditor(scope, projectId)
}

/** Holds the `editor` role on a members-only project. */
function isMembersProjectEditor(scope: ProjectAccessScope, projectId: string | null | undefined) {
  return Boolean(
    projectId &&
    scope.membersOnlyProjectIds.has(projectId) &&
    scope.memberRoles.get(projectId) === 'editor'
  )
}

/**
 * Throw when the project is hidden (indistinguishable from a missing project)
 * or read-only for this principal.
 */
export function requireProjectWrite(
  scope: ProjectAccessScope,
  projectId: string | null | undefined,
  unavailable: string
) {
  if (!canReadProject(scope, projectId)) throw new Error(unavailable)
  if (!canWriteProject(scope, projectId)) throw new Error('Project read-only')
}

/**
 * SQL predicate keeping rows whose project is visible. `null` project columns
 * always pass: `NOT IN` alone would drop them, since `NULL NOT IN (…)` is null.
 */
export function visibleProjectCondition(
  column: PgColumn,
  scope: ProjectAccessScope
): SQL | undefined {
  if (!scope.hiddenProjectIds.length) return undefined
  return or(isNull(column), notInArray(column, [...scope.hiddenProjectIds]))
}

/**
 * What one member may see of a workspace's tasks: the project scope, and the groups they are
 * currently admitted to, which decide the lead tasks of a group conversation.
 */
export type TaskAccessScope = ProjectAccessScope &
  Readonly<{
    historyAccess: ReadonlyMap<string, GroupHistoryAccess>
    inForceGroupIds: readonly string[]
    workspaceId: string
  }>

/** The task scope of a reader that already holds the project scope and the group admissions. */
export function taskAccessScope(
  scope: ProjectAccessScope,
  workspaceId: string,
  historyAccess: ReadonlyMap<string, GroupHistoryAccess>
): TaskAccessScope {
  return Object.freeze({
    ...scope,
    historyAccess,
    inForceGroupIds: [...historyAccess.keys()],
    workspaceId,
  })
}

export async function resolveTaskAccessScope(
  database: Database,
  workspaceId: string,
  userId: string
): Promise<TaskAccessScope | null> {
  // The two reads are independent, so they go out together.
  const [scope, historyAccess] = await Promise.all([
    resolveProjectAccessScope(database, workspaceId, userId),
    groupHistoryAccessByUser(database, userId, new Date().toISOString(), workspaceId),
  ])
  return scope && taskAccessScope(scope, workspaceId, historyAccess)
}

export async function requireTaskAccessScope(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef,
  unavailable: string
): Promise<TaskAccessScope> {
  const scope = await resolveTaskAccessScope(database, workspaceId, principal.userId)
  if (!scope) throw new Error(unavailable)
  return scope
}

// Fully qualified, because Drizzle drops the table name in single-table projections.
const qualified = (
  table: typeof tasks | typeof channels | typeof leadTurnIntents | typeof messages,
  column: string
) => sql`${table}.${sql.identifier(column)}`

/**
 * SQL predicate over `tasks`: a task the lead recorded follows the conversation that asked for it.
 * It is listed to the people who can see that conversation (a group's current admissions and join
 * points included) and its project, whatever their workspace role. The lead turn names the
 * conversation, so relinking the task does not change who reads it, and an archived conversation
 * keeps its audience. Every other task, and the missing row of an outer join, passes.
 */
export function visibleLeadTaskCondition(scope: TaskAccessScope): SQL<boolean> {
  return sql<boolean>`(
    ${qualified(tasks, 'lead_intent_id')} is null
    or exists (
      select 1 from ${leadTurnIntents}
      inner join ${channels}
        on ${qualified(channels, 'id')} = ${qualified(leadTurnIntents, 'channel_id')}
      inner join ${messages}
        on ${qualified(messages, 'id')} = ${qualified(leadTurnIntents, 'message_id')}
      where ${qualified(leadTurnIntents, 'id')} = ${qualified(tasks, 'lead_intent_id')}
        and ${qualified(leadTurnIntents, 'workspace_id')} = ${qualified(tasks, 'workspace_id')}
        and ${
          scope.hiddenProjectIds.length
            ? sql`(
                ${qualified(channels, 'project_id')} is null
                or ${notInArray(qualified(channels, 'project_id'), [...scope.hiddenProjectIds])}
              )`
            : sql`true`
        }
        and ${userChannelVisibility({
          channelId: qualified(channels, 'id'),
          inForceGroupIds: scope.inForceGroupIds,
          kind: qualified(channels, 'kind'),
          userId: scope.userId,
          visibility: qualified(channels, 'visibility'),
        })}
        and (
          ${qualified(channels, 'kind')} <> 'group'
          or ${groupHistoryMessageAndThreadVisibleCondition({
            access: scope.historyAccess,
            channelId: qualified(messages, 'channel_id'),
            replyToMessageId: qualified(messages, 'reply_to_message_id'),
            sequence: qualified(messages, 'sequence'),
            threadRootMessageId: qualified(messages, 'thread_root_message_id'),
          })}
        )
    )
  )`
}

/**
 * The one rule for which `tasks` rows a member sees: outside every hidden project, and for a lead's
 * task, in a conversation they can see. Every read and every change by id applies it.
 */
export function visibleTaskRowCondition(scope: TaskAccessScope): SQL {
  return and(visibleProjectCondition(tasks.projectId, scope), visibleLeadTaskCondition(scope))!
}

/**
 * SQL predicate keeping rows whose task (if any) is visible: artifacts and other task-owned rows
 * follow their task.
 */
export function visibleTaskCondition(
  database: Database,
  column: PgColumn,
  scope: TaskAccessScope
): SQL {
  return or(
    isNull(column),
    notInArray(
      column,
      database
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.workspaceId, scope.workspaceId), not(visibleTaskRowCondition(scope))))
    )
  )!
}

/**
 * Whether the user is an `editor` of the members-only project that owns a
 * channel (or a message's channel). Routes use it to let project editors post
 * without the workspace-wide write role; the query layer still enforces read
 * access and the viewer/editor split on every write.
 */
export async function isMembersProjectEditorForConversation(
  database: Database,
  workspaceId: string,
  userId: string,
  target: Readonly<{ channelId: string } | { messageId: string }>
): Promise<boolean> {
  const [row] =
    'channelId' in target
      ? await database
          .select({ projectId: channels.projectId })
          .from(channels)
          .where(and(eq(channels.id, target.channelId), eq(channels.workspaceId, workspaceId)))
          .limit(1)
      : await database
          .select({ projectId: channels.projectId })
          .from(messages)
          .innerJoin(channels, eq(channels.id, messages.channelId))
          .where(and(eq(messages.id, target.messageId), eq(messages.workspaceId, workspaceId)))
          .limit(1)
  if (!row?.projectId) return false
  const scope = await resolveProjectAccessScope(database, workspaceId, userId)
  return Boolean(scope && isMembersProjectEditor(scope, row.projectId))
}

/**
 * Which of these group messages the user may read: their admission is in force and the message,
 * its thread root and its reply parent are inside the history it covers. A group's participant
 * rows are not proof of access, because they outlast a revoked or expired grant.
 */
async function groupMessageIdsInHistory(
  database: Database,
  workspaceId: string,
  userId: string,
  messageIds: readonly string[]
): Promise<ReadonlySet<string>> {
  if (!messageIds.length) return new Set()
  const access = await groupHistoryAccessByUser(
    database,
    userId,
    new Date().toISOString(),
    workspaceId
  )
  if (!access.size) return new Set()
  const rows = await database
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.workspaceId, workspaceId),
        inArray(messages.id, [...messageIds]),
        groupHistoryMessageAndThreadVisibleCondition({
          access,
          channelId: qualified(messages, 'channel_id'),
          replyToMessageId: qualified(messages, 'reply_to_message_id'),
          sequence: qualified(messages, 'sequence'),
          threadRootMessageId: qualified(messages, 'thread_root_message_id'),
        })
      )
    )
  return new Set(rows.map((row) => row.id))
}

/**
 * Whether a content ref belongs to content the user can see. A ref follows its task, or its
 * message's channel; an unattached ref belongs to no project. Metadata of a hidden project's
 * content stays hidden too, and so does that of a group message outside the user's admission.
 */
export async function isContentRefVisible(
  database: Database,
  workspaceId: string,
  userId: string,
  contentRefId: string
): Promise<boolean> {
  const scope = await resolveProjectAccessScope(database, workspaceId, userId)
  if (!scope) return false
  const [contentRef] = await database
    .select({ messageId: contentRefs.messageId, taskId: contentRefs.taskId })
    .from(contentRefs)
    .where(and(eq(contentRefs.id, contentRefId), eq(contentRefs.workspaceId, workspaceId)))
    .limit(1)
    .for('share')
  if (!contentRef) return false

  if (contentRef.taskId) {
    const taskScope = await resolveTaskAccessScope(database, workspaceId, userId)
    if (!taskScope) return false
    const [task] = await database
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.id, contentRef.taskId),
          eq(tasks.workspaceId, workspaceId),
          visibleTaskRowCondition(taskScope)
        )
      )
      .limit(1)
      .for('share')
    if (!task) return false
  }
  if (!contentRef.messageId) return true

  const [message] = await database
    .select({
      channelId: messages.channelId,
      executionRef: messages.executionRef,
      id: messages.id,
      replyToMessageId: messages.replyToMessageId,
      senderKind: messages.senderKind,
      senderSystemId: messages.senderSystemId,
      threadRootMessageId: messages.threadRootMessageId,
    })
    .from(messages)
    .where(and(eq(messages.id, contentRef.messageId), eq(messages.workspaceId, workspaceId)))
    .limit(1)
    .for('share')
  if (!message) return false

  const [channel] = await database
    .select({
      id: channels.id,
      kind: channels.kind,
      lifecycleState: channels.lifecycleState,
      projectId: channels.projectId,
      visibility: channels.visibility,
    })
    .from(channels)
    .where(
      and(
        eq(channels.id, message.channelId),
        eq(channels.workspaceId, workspaceId),
        eq(channels.lifecycleState, 'active')
      )
    )
    .limit(1)
    .for('share')
  if (!channel || !canReadProject(scope, channel.projectId)) return false
  if (channel.kind === 'group') {
    const readable = await groupMessageIdsInHistory(database, workspaceId, userId, [message.id])
    if (!readable.has(message.id)) return false
  } else if (channel.visibility === 'participants') {
    const [participant] = await database
      .select({ id: channelParticipants.id })
      .from(channelParticipants)
      .where(
        and(
          eq(channelParticipants.workspaceId, workspaceId),
          eq(channelParticipants.channelId, channel.id),
          eq(channelParticipants.principalKind, 'user'),
          eq(channelParticipants.userId, userId)
        )
      )
      .limit(1)
      .for('share')
    if (!participant) return false
  }

  const visibleMessages = await filterVisibleMessageRows(database, [message])
  return visibleMessages.length === 1
}

/**
 * The set form of `isContentRefVisible`: which of `contentRefIds` the user can see.
 *
 * Each ref passes the same checks in the same order, against reads made once for the set: the
 * user's project scope, the ref, its task's project, its message, that message's live channel and
 * project, a participants-only channel's roster or a group's admission and history, and the
 * message's reply and thread ancestry. The same rows are share-locked. The ancestry gate runs per
 * channel, as each single check ran it on one message, so a reference is judged only against its
 * own message's channel.
 */
export async function filterVisibleContentRefIds(
  database: Database,
  workspaceId: string,
  userId: string,
  contentRefIds: readonly string[]
): Promise<ReadonlySet<string>> {
  const visible = new Set<string>()
  const ids = [...new Set(contentRefIds)]
  if (!ids.length) return visible
  const scope = await resolveProjectAccessScope(database, workspaceId, userId)
  if (!scope) return visible
  const refs = await database
    .select({ id: contentRefs.id, messageId: contentRefs.messageId, taskId: contentRefs.taskId })
    .from(contentRefs)
    .where(and(eq(contentRefs.workspaceId, workspaceId), inArray(contentRefs.id, ids)))
    .for('share')
  const taskIds = [...new Set(refs.flatMap((ref) => (ref.taskId ? [ref.taskId] : [])))]
  const taskScope = taskIds.length
    ? await resolveTaskAccessScope(database, workspaceId, userId)
    : null
  const visibleTaskIds = new Set(
    (taskScope
      ? await database
          .select({ id: tasks.id })
          .from(tasks)
          .where(
            and(
              eq(tasks.workspaceId, workspaceId),
              inArray(tasks.id, taskIds),
              visibleTaskRowCondition(taskScope)
            )
          )
          .for('share')
      : []
    ).map((task) => task.id)
  )
  const messageRefs = refs.filter((ref) => {
    if (ref.taskId && !visibleTaskIds.has(ref.taskId)) return false
    if (!ref.messageId) {
      visible.add(ref.id)
      return false
    }
    return true
  })
  const messageIds = [...new Set(messageRefs.map((ref) => ref.messageId!))]
  if (!messageIds.length) return visible
  const messageRows = await database
    .select({
      channelId: messages.channelId,
      executionRef: messages.executionRef,
      id: messages.id,
      replyToMessageId: messages.replyToMessageId,
      senderKind: messages.senderKind,
      senderSystemId: messages.senderSystemId,
      threadRootMessageId: messages.threadRootMessageId,
    })
    .from(messages)
    .where(and(eq(messages.workspaceId, workspaceId), inArray(messages.id, messageIds)))
    .for('share')
  const channelIds = [...new Set(messageRows.map((message) => message.channelId))]
  const liveChannels = new Map(
    (channelIds.length
      ? await database
          .select({
            id: channels.id,
            kind: channels.kind,
            projectId: channels.projectId,
            visibility: channels.visibility,
          })
          .from(channels)
          .where(
            and(
              eq(channels.workspaceId, workspaceId),
              inArray(channels.id, channelIds),
              eq(channels.lifecycleState, 'active')
            )
          )
          .for('share')
      : []
    ).map((channel) => [channel.id, channel])
  )
  const readableChannels = [...liveChannels.values()].filter((channel) =>
    canReadProject(scope, channel.projectId)
  )
  const participantChannelIds = readableChannels
    .filter((channel) => channel.kind !== 'group' && channel.visibility === 'participants')
    .map((channel) => channel.id)
  const participating = new Set(
    (participantChannelIds.length
      ? await database
          .select({ channelId: channelParticipants.channelId })
          .from(channelParticipants)
          .where(
            and(
              eq(channelParticipants.workspaceId, workspaceId),
              inArray(channelParticipants.channelId, participantChannelIds),
              eq(channelParticipants.principalKind, 'user'),
              eq(channelParticipants.userId, userId)
            )
          )
          .for('share')
      : []
    ).map((row) => row.channelId)
  )
  const openChannels = new Set(
    readableChannels
      .filter(
        (channel) =>
          channel.kind === 'group' ||
          channel.visibility !== 'participants' ||
          participating.has(channel.id)
      )
      .map((channel) => channel.id)
  )
  const inGroup = (message: (typeof messageRows)[number]) =>
    openChannels.has(message.channelId) && liveChannels.get(message.channelId)?.kind === 'group'
  const groupReadable = await groupMessageIdsInHistory(
    database,
    workspaceId,
    userId,
    messageRows.filter(inGroup).map((message) => message.id)
  )
  const byChannel = new Map<string, (typeof messageRows)[number][]>()
  for (const message of messageRows)
    if (openChannels.has(message.channelId) && (!inGroup(message) || groupReadable.has(message.id)))
      byChannel.set(message.channelId, [...(byChannel.get(message.channelId) ?? []), message])
  const visibleMessages = new Set<string>()
  for (const rows of byChannel.values())
    for (const row of await filterVisibleMessageRows(database, rows)) visibleMessages.add(row.id)
  for (const ref of messageRefs) if (visibleMessages.has(ref.messageId!)) visible.add(ref.id)
  return visible
}
