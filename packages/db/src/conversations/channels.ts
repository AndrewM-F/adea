// Channels: creation and provisioning, readable channel pages, updates, archival and
// participants.
import { randomUUID } from 'node:crypto'

import { PORTABLE_WORKSPACE_EXPORT_MAX_RECORDS } from '@adea-ai/types/portable-export'
import { isSealedText } from '@adea-ai/types'
import type { ChannelSummary, ConversationParticipantRef, UserPrincipalRef } from '@adea-ai/types'
import { and, asc, eq, exists, gt, inArray, max, or, sql } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from '../connection'
import {
  admissionInForce,
  archivedGroupReadAllowedForUser,
  loadGroupAdmission,
  groupChannelIdsInForce,
  loadGroupRoster,
  loadGroupRosters,
} from '../group-participation-store'
import {
  canReadProject,
  canWriteProject,
  requireProjectAccessScope,
  requireTaskAccessScope,
  visibleTaskRowCondition,
  requireProjectWrite,
  visibleProjectCondition,
} from '../project-access'
import {
  CLEARED_HASH,
  hashSealedPayload,
  sameTitle,
  storableChannelTitle,
  unseals,
} from '../sealed-text'
import { appendWorkspaceEvent, inReadSnapshot } from '../transactions'
import {
  channelParticipants,
  channels,
  groupAdmissions,
  groupAudienceGrants,
  groupEnlistmentGrants,
  projects,
  tasks,
} from '../schema'
import {
  ChannelParticipantOverflowError,
  assertGroupAuthorizationBound,
  assertGroupAuthorizationBounds,
  requireActiveAgent,
  requireActiveProject,
  requireGroupMutationStanding,
  requireMembership,
} from './shared'
import type { ChannelRow, Database } from './shared'

import { requireChannel, requireChannelProjectWrite } from './channel-access'
import {
  channelSummary,
  channelSummaries,
  channelSummaryFromParticipants,
  groupParticipantsFromRoster,
} from './channel-summaries'
export { setChannelParticipants } from './channel-participants'

/** A group's participants: the admissions still in force under their live grants. */
export async function groupParticipantsInForce(
  database: Database,
  row: ChannelRow,
  options: Readonly<{ authorizationRecordLimit?: number }> = {}
): Promise<ConversationParticipantRef[]> {
  const now = new Date().toISOString()
  if (options.authorizationRecordLimit !== undefined)
    await assertGroupAuthorizationBound(
      database,
      row.workspaceId,
      row.id,
      options.authorizationRecordLimit
    )
  const roster = await loadGroupRoster(database, row.workspaceId, row.id)
  return groupParticipantsFromRoster(database, row, roster, now)
}

/**
 * `groupParticipantsInForce` for several groups of one workspace: one bound check and one roster
 * read for all of them, each group judged exactly as the single read judges it.
 */
export async function groupParticipantsInForceForChannels(
  database: Database,
  workspaceId: string,
  rows: readonly ChannelRow[],
  options: Readonly<{ authorizationRecordLimit?: number }> = {}
): Promise<Map<string, ConversationParticipantRef[]>> {
  const participants = new Map<string, ConversationParticipantRef[]>()
  if (!rows.length) return participants
  if (rows.some((row) => row.workspaceId !== workspaceId || row.kind !== 'group'))
    throw new Error('Group participants are read for groups of one workspace')
  const now = new Date().toISOString()
  const ids = rows.map((row) => row.id)
  if (options.authorizationRecordLimit !== undefined)
    await assertGroupAuthorizationBounds(
      database,
      workspaceId,
      ids,
      options.authorizationRecordLimit
    )
  const rosters = await loadGroupRosters(database, workspaceId, ids)
  for (const row of rows)
    participants.set(
      row.id,
      await groupParticipantsFromRoster(database, row, rosters.get(row.id) ?? [], now)
    )
  return participants
}

/**
 * A channel the principal can read, or — with `mode: 'write'` — post into. A
 * channel of a hidden project is answered like a missing one; a viewer of a
 * members-only project reads but cannot write (`Project read-only`).
 */
export async function requireChannelAccess(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  mode: 'read' | 'write' = 'read',
  includeArchived = false,
  now = new Date().toISOString(),
  authorizationRecordLimit?: number
) {
  const scope = await requireProjectAccessScope(
    database,
    workspaceId,
    principal,
    'Channel unavailable'
  )
  // A read may serve an archived group read-only (#1222), so reads resolve the row without the
  // lifecycle filter and apply the archived rule explicitly; every other case keeps the filter.
  const channel = await requireChannel(database, workspaceId, channelId, {
    includeArchived: includeArchived || mode === 'read',
  })
  const archived = channel.lifecycleState !== 'active'
  if (!canReadProject(scope, channel.projectId)) throw new Error('Channel unavailable')
  if (mode === 'write' && !canWriteProject(scope, channel.projectId))
    throw new Error('Project read-only')
  if (channel.kind === 'group') {
    // Group writes recheck admission under their channel/admission locks. Do not
    // add an earlier wall-clock decision here: fenced lead writes carry their
    // trusted time through the nested transaction and must keep the final gate.
    if (mode === 'read') {
      // The admission read materializes the whole roster, so a caller that bounds authorization
      // records must refuse an oversized group before this first read, not after it.
      if (authorizationRecordLimit !== undefined)
        await assertGroupAuthorizationBound(
          database,
          workspaceId,
          channelId,
          authorizationRecordLimit
        )
      // An archived group keeps its history read-only for the audience its records still prove
      // (#1222); an active group requires an in-force canonical admission, as before.
      const allowed = archived
        ? await archivedGroupReadAllowedForUser(
            database,
            workspaceId,
            channelId,
            principal.userId,
            now
          )
        : await groupAdmissionInForce(database, workspaceId, channelId, principal.userId, now)
      if (!allowed) throw new Error('Channel unavailable')
    } else if (archived) {
      // Writes never reach a frozen group.
      throw new Error('Channel unavailable')
    }
  } else {
    // A non-group archived channel is served only to a caller that explicitly asked for archived
    // rows, matching the pre-existing lifecycle rule.
    if (archived && !includeArchived) throw new Error('Channel unavailable')
    if (channel.visibility === 'participants') {
      const [participant] = await database
        .select({ id: channelParticipants.id })
        .from(channelParticipants)
        .where(
          and(
            eq(channelParticipants.workspaceId, workspaceId),
            eq(channelParticipants.channelId, channelId),
            eq(channelParticipants.principalKind, 'user'),
            eq(channelParticipants.userId, principal.userId)
          )
        )
        .limit(1)
      if (!participant) throw new Error('Channel unavailable')
    }
  }
  return channel
}

async function groupAdmissionInForce(
  database: Database,
  workspaceId: string,
  channelId: string,
  userId: string,
  now: string
): Promise<boolean> {
  const admission = await loadGroupAdmission(database, workspaceId, channelId, {
    kind: 'user',
    userId,
  })
  return admissionInForce(admission, channelId, now)
}

/** Project-level write check for channel management (rename, archive, participants). */
/** A task the principal can see; any other is unavailable. */
export async function requireVisibleTask(
  database: Database,
  workspaceId: string,
  taskId: string,
  principal: UserPrincipalRef
) {
  const scope = await requireTaskAccessScope(database, workspaceId, principal, 'Task unavailable')
  const [task] = await database
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId), visibleTaskRowCondition(scope))
    )
    .limit(1)
  if (!task) throw new Error('Task unavailable')
}

async function nextChannelSortOrder(database: Database, workspaceId: string) {
  const [position] = await database
    .select({ value: max(channels.sortOrder) })
    .from(channels)
    .where(eq(channels.workspaceId, workspaceId))
  return (position?.value ?? -1) + 1
}

async function findActiveDefaultDirectAgentChannel(
  database: Database,
  workspaceId: string,
  agentId: string
) {
  const [row] = await database
    .select()
    .from(channels)
    .where(
      and(
        eq(channels.workspaceId, workspaceId),
        eq(channels.agentId, agentId),
        eq(channels.kind, 'direct_agent'),
        eq(channels.lifecycleState, 'active'),
        sql`${channels.idempotencyKey} like 'direct-agent:%'`
      )
    )
    .orderBy(asc(channels.createdAt), asc(channels.id))
    .limit(1)
  return row ?? null
}

export async function provisionPrimaryProjectChannelInTransaction(
  transaction: AgentHqTransaction,
  workspaceId: string,
  projectId: string,
  projectName: string
): Promise<ChannelSummary> {
  const idempotencyKey = `primary-project:${projectId}`
  const [created] = await transaction
    .insert(channels)
    .values({
      idempotencyKey,
      isPrimaryProjectChannel: true,
      kind: 'project',
      projectId,
      sortOrder: await nextChannelSortOrder(transaction, workspaceId),
      title: projectName.trim(),
      visibility: 'workspace',
      workspaceId,
    })
    .onConflictDoNothing({ target: [channels.workspaceId, channels.idempotencyKey] })
    .returning()
  if (created) {
    await appendWorkspaceEvent(transaction, {
      eventType: 'channel.created',
      payload: { channelId: created.id, kind: 'project', projectId },
      workspaceId,
    })
    return channelSummary(transaction, created)
  }
  const [existing] = await transaction
    .select()
    .from(channels)
    .where(and(eq(channels.workspaceId, workspaceId), eq(channels.idempotencyKey, idempotencyKey)))
    .limit(1)
  if (!existing || existing.kind !== 'project' || existing.projectId !== projectId)
    throw new Error('Primary Project Channel conflict')
  if (existing.lifecycleState === 'archived') {
    const [restored] = await transaction
      .update(channels)
      .set({
        archiveSource: 'individual',
        lifecycleState: 'active',
        updatedAt: new Date(),
        version: existing.version + 1,
      })
      .where(and(eq(channels.id, existing.id), eq(channels.version, existing.version)))
      .returning()
    if (!restored) throw new Error('Channel version conflict')
    return channelSummary(transaction, restored)
  }
  return channelSummary(transaction, existing)
}

export async function provisionPrimaryProjectChannel(
  database: AgentHqDatabase,
  workspaceId: string,
  projectId: string,
  principal: UserPrincipalRef
) {
  return database.transaction(async (transaction) => {
    await requireMembership(transaction, workspaceId, principal)
    requireProjectWrite(
      await requireProjectAccessScope(transaction, workspaceId, principal, 'Project unavailable'),
      projectId,
      'Project unavailable'
    )
    const project = await requireActiveProject(transaction, workspaceId, projectId)
    return provisionPrimaryProjectChannelInTransaction(
      transaction,
      workspaceId,
      projectId,
      project.name
    )
  })
}

async function createChannel(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  input: Readonly<{
    agentId?: string
    /** Chosen by the device that sealed the title, which the seal is bound to. */
    channelId?: string
    createPayloadHash?: string
    idempotencyKey: string
    kind: 'project' | 'direct_agent' | 'group'
    projectId?: string
    taskId?: string
    title: string
    visibility: 'workspace' | 'participants'
  }>
) {
  return database.transaction(async (transaction) => {
    await requireMembership(transaction, workspaceId, principal)
    if (input.projectId) {
      requireProjectWrite(
        await requireProjectAccessScope(transaction, workspaceId, principal, 'Project unavailable'),
        input.projectId,
        'Project unavailable'
      )
      await requireActiveProject(transaction, workspaceId, input.projectId)
    }
    if (input.agentId) await requireActiveAgent(transaction, workspaceId, input.agentId)
    if (input.taskId) await requireVisibleTask(transaction, workspaceId, input.taskId, principal)
    const [created] = await transaction
      .insert(channels)
      .values({
        ...(input.channelId ? { id: input.channelId } : {}),
        agentId: input.agentId ?? null,
        createPayloadHash: input.createPayloadHash ?? null,
        idempotencyKey: input.idempotencyKey.trim(),
        kind: input.kind,
        projectId: input.projectId ?? null,
        sortOrder: await nextChannelSortOrder(transaction, workspaceId),
        taskId: input.taskId ?? null,
        title: input.title.trim(),
        visibility: input.visibility,
        workspaceId,
      })
      .onConflictDoNothing({ target: [channels.workspaceId, channels.idempotencyKey] })
      .returning()
    let channel = created
    if (!channel) {
      ;[channel] = await transaction
        .select()
        .from(channels)
        .where(
          and(
            eq(channels.workspaceId, workspaceId),
            eq(channels.idempotencyKey, input.idempotencyKey.trim())
          )
        )
        .limit(1)
      if (
        !channel ||
        (input.createPayloadHash
          ? channel.createPayloadHash !== input.createPayloadHash
          : channel.kind !== input.kind ||
            channel.projectId !== (input.projectId ?? null) ||
            channel.agentId !== (input.agentId ?? null) ||
            channel.taskId !== (input.taskId ?? null) ||
            !sameTitle(channel.title, input.title.trim()) ||
            channel.visibility !== input.visibility)
      )
        throw new Error('Channel idempotency conflict')
      if (input.createPayloadHash)
        await requireChannelAccess(transaction, workspaceId, channel.id, principal, 'read', true)
    } else {
      await appendWorkspaceEvent(transaction, {
        eventType: 'channel.created',
        payload: { actorUserId: principal.userId, channelId: channel.id, kind: channel.kind },
        workspaceId,
      })
    }
    if (created && channel.visibility === 'participants') {
      await transaction.insert(channelParticipants).values([
        {
          channelId: channel.id,
          principalKind: 'user',
          userId: principal.userId,
          workspaceId,
        },
        ...(channel.agentId
          ? [
              {
                agentId: channel.agentId,
                channelId: channel.id,
                principalKind: 'agent' as const,
                workspaceId,
              },
            ]
          : []),
      ])
      if (channel.kind === 'group') {
        // Legacy-compatible implicit founder grant: the creating principal's
        // intent to found the group is explicit in the call itself. Strict
        // caller-supplied grants remain the HTTP boundary's requirement;
        // this keeps pre-migration groups and direct db callers readable
        // under the shared join-point gate instead of going dark.
        const issuedAt = new Date().toISOString()
        const founderGrantId = `implicit:founder:${principal.userId}`
        await transaction
          .insert(groupAudienceGrants)
          .values({
            channelId: channel.id,
            expiresAt: null,
            grantId: founderGrantId,
            issuedAt,
            revision: 1,
            revokedAt: null,
            userId: principal.userId,
            workspaceId,
          })
          .onConflictDoNothing()
        await transaction
          .insert(groupAdmissions)
          .values({
            authGrantId: founderGrantId,
            authGroupId: channel.id,
            authRevision: 1,
            channelId: channel.id,
            joinedAt: issuedAt,
            joinedSequence: 0,
            principalKind: 'user',
            userId: principal.userId,
            workspaceId,
          })
          .onConflictDoNothing()
      }
    }
    return channelSummary(transaction, channel)
  })
}

export const createProjectChannel = (
  database: AgentHqDatabase,
  workspaceId: string,
  projectId: string,
  principal: UserPrincipalRef,
  input: Readonly<{
    channelId?: string
    idempotencyKey: string
    taskId?: string
    title: string
  }>
) =>
  createChannel(database, workspaceId, principal, {
    ...input,
    kind: 'project',
    projectId,
    visibility: 'workspace',
  })

const openFreshDefaultDirectAgentChannel = (
  database: AgentHqDatabase,
  workspaceId: string,
  agentId: string,
  principal: UserPrincipalRef
) =>
  createChannel(database, workspaceId, principal, {
    agentId,
    idempotencyKey: `direct-agent:${agentId}:${randomUUID()}`,
    kind: 'direct_agent',
    title: 'Direct conversation',
    visibility: 'participants',
  })

async function defaultDirectAgentKeyHeldByGroup(
  database: Database,
  workspaceId: string,
  agentId: string
) {
  const [row] = await database
    .select({ kind: channels.kind })
    .from(channels)
    .where(
      and(
        eq(channels.workspaceId, workspaceId),
        eq(channels.idempotencyKey, `direct-agent:${agentId}`)
      )
    )
    .limit(1)
  return row?.kind === 'group'
}

/**
 * Whether an insert lost the race on the active default lane's unique index. The driver's error
 * names the constraint on its cause (the query wrapper's own message is the SQL text).
 */
function violatesActiveDefaultLane(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 4; depth += 1) {
    const record = current as { constraint_name?: unknown; message?: unknown; cause?: unknown }
    if (
      record.constraint_name === 'channels_active_default_direct_agent_unique' ||
      (typeof record.message === 'string' &&
        record.message.includes('channels_active_default_direct_agent_unique'))
    )
      return true
    current = record.cause
  }
  return false
}

/** Open the optional legacy default lane. This never selects an explicit topic. */
export const createDirectAgentChannel = async (
  database: AgentHqDatabase,
  workspaceId: string,
  agentId: string,
  principal: UserPrincipalRef
) => {
  await requireMembership(database, workspaceId, principal)
  await requireActiveAgent(database, workspaceId, agentId)
  // Concurrent opens race on the active-default unique index. The loser returns the winner's
  // live lane instead of surfacing the violation, whichever insert path it took.
  const winnerOfRace = async (error: unknown) => {
    if (violatesActiveDefaultLane(error)) {
      const retry = await findActiveDefaultDirectAgentChannel(database, workspaceId, agentId)
      if (retry) {
        await requireChannelAccess(database, workspaceId, retry.id, principal)
        return channelSummary(database, retry)
      }
    }
    throw error
  }
  const openFresh = () =>
    openFreshDefaultDirectAgentChannel(database, workspaceId, agentId, principal).catch(
      winnerOfRace
    )
  const live = await findActiveDefaultDirectAgentChannel(database, workspaceId, agentId)
  if (live) {
    await requireChannelAccess(database, workspaceId, live.id, principal)
    return channelSummary(database, live)
  }
  try {
    const existing = await createChannel(database, workspaceId, principal, {
      agentId,
      idempotencyKey: `direct-agent:${agentId}`,
      kind: 'direct_agent',
      title: 'Direct conversation',
      visibility: 'participants',
    })
    if (existing.lifecycleState === 'active') {
      await requireChannelAccess(database, workspaceId, existing.id, principal)
      return existing
    }
    // A deleted conversation stays deleted: opening a new one starts fresh
    // history under a unique key instead of resurrecting the archived row.
    return await openFresh()
  } catch (error) {
    // A default lane converted to a group before conversion moved it off the
    // default key still holds that key. The group keeps its history; the
    // default lane opens fresh under a unique key, as after a deletion.
    if (
      error instanceof Error &&
      error.message === 'Channel idempotency conflict' &&
      (await defaultDirectAgentKeyHeldByGroup(database, workspaceId, agentId))
    )
      return openFresh()
    // A concurrent open may have inserted the live row after the lookup above.
    return winnerOfRace(error)
  }
}

/**
 * New topics have independent history and caller-scoped immutable retry identity. A topic may take
 * one of the workspace's active projects the caller can write to; it is then visible only to
 * people who can read that project, like every other project-linked conversation.
 */
export const createDirectAgentTopic = (
  database: AgentHqDatabase,
  workspaceId: string,
  agentId: string,
  principal: UserPrincipalRef,
  input: Readonly<{
    channelId?: string
    idempotencyKey: string
    projectId?: string
    title: string
  }>
) => {
  const requestKey = input.idempotencyKey.trim()
  const title = input.title.trim()
  if (!requestKey || requestKey.length > 128 || !storableChannelTitle(title, input.channelId))
    throw new Error('Invalid topic request')
  return createChannel(database, workspaceId, principal, {
    agentId,
    ...(input.channelId ? { channelId: input.channelId } : {}),
    // The project joins the retry identity only when given, so earlier topic keys hash as before.
    createPayloadHash: hashSealedPayload({
      agentId,
      principal,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      title,
      workspaceId,
    }),
    idempotencyKey: `direct-topic:${principal.userId}:${requestKey}`,
    kind: 'direct_agent',
    ...(input.projectId ? { projectId: input.projectId } : {}),
    title,
    visibility: 'participants',
  })
}

export const createGroupChannel = (
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  input: Readonly<{ idempotencyKey: string; taskId?: string; title: string }>
) =>
  createChannel(database, workspaceId, principal, {
    ...input,
    kind: 'group',
    visibility: 'participants',
  })

export type ChannelPageCursor = Readonly<{ id: string }>
export type ChannelPage = Readonly<{
  channels: readonly ChannelSummary[]
  nextAfter: ChannelPageCursor | undefined
  participantRowsMaterialized: number
}>
export const CHANNEL_SUMMARY_PAGE_SIZE = 256
const CHANNEL_PARTICIPANT_BATCH_ROW_LIMIT = PORTABLE_WORKSPACE_EXPORT_MAX_RECORDS

/** Candidate pruning only. Canonical access is proved before any summary is read. */
async function readableChannelPageRows(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef,
  options: Readonly<{
    after?: ChannelPageCursor
    channelIds?: readonly string[]
    includeArchived?: boolean
    limit: number
  }>
) {
  const scope = await requireProjectAccessScope(
    database,
    workspaceId,
    principal,
    'Channel unavailable'
  )
  const participant = database
    .select({ id: channelParticipants.id })
    .from(channelParticipants)
    .where(
      and(
        eq(channelParticipants.workspaceId, workspaceId),
        eq(channelParticipants.channelId, channels.id),
        eq(channelParticipants.principalKind, 'user'),
        eq(channelParticipants.userId, principal.userId)
      )
    )
  const admission = database
    .select({ id: groupAdmissions.id })
    .from(groupAdmissions)
    .where(
      and(
        eq(groupAdmissions.workspaceId, workspaceId),
        eq(groupAdmissions.channelId, channels.id),
        eq(groupAdmissions.principalKind, 'user'),
        eq(groupAdmissions.userId, principal.userId)
      )
    )
  const rows = await database
    .select()
    .from(channels)
    .where(
      and(
        eq(channels.workspaceId, workspaceId),
        ...(options.includeArchived ? [] : [eq(channels.lifecycleState, 'active')]),
        visibleProjectCondition(channels.projectId, scope),
        or(
          and(eq(channels.kind, 'group'), exists(admission)),
          and(
            sql`${channels.kind} <> 'group'`,
            or(eq(channels.visibility, 'workspace'), exists(participant))
          )
        ),
        ...(options.after ? [gt(channels.id, options.after.id)] : []),
        ...(options.channelIds
          ? [options.channelIds.length ? inArray(channels.id, [...options.channelIds]) : sql`false`]
          : [])
      )
    )
    .orderBy(asc(channels.id))
    .limit(options.limit + 1)
  const scanned = rows.slice(0, options.limit)
  const groupIds = scanned.filter((row) => row.kind === 'group').map((row) => row.id)
  const effectiveGroups = groupIds.length
    ? await groupChannelIdsInForce(
        database,
        principal.userId,
        new Date().toISOString(),
        workspaceId,
        { channelIds: groupIds }
      )
    : new Set<string>()
  const authorized = scanned.filter((row) => row.kind !== 'group' || effectiveGroups.has(row.id))

  return { authorized, scanned, hasMore: rows.length > options.limit }
}

/** Bounded canonical channel summaries; groups retain their effective admission roster. */
export function listChannelsForUserPage(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef,
  options: Readonly<{
    after?: ChannelPageCursor
    channelIds?: readonly string[]
    includeArchived?: boolean
    limit?: number
  }> = {}
): Promise<ChannelPage> {
  const limit = options.limit ?? CHANNEL_SUMMARY_PAGE_SIZE
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > CHANNEL_SUMMARY_PAGE_SIZE)
    throw new RangeError(`channel page limit must be between 1 and ${CHANNEL_SUMMARY_PAGE_SIZE}`)
  if (options.channelIds && options.channelIds.length > CHANNEL_SUMMARY_PAGE_SIZE)
    throw new RangeError(`channel id page may contain at most ${CHANNEL_SUMMARY_PAGE_SIZE} ids`)
  return inReadSnapshot(database, async (snapshot) => {
    const page = await readableChannelPageRows(snapshot, workspaceId, principal, {
      ...options,
      limit,
    })
    const ordinaryIds = page.authorized.filter((row) => row.kind !== 'group').map((row) => row.id)
    const groupIds = page.authorized.filter((row) => row.kind === 'group').map((row) => row.id)
    const ordinaryCounts = ordinaryIds.length
      ? await snapshot
          .select({
            channelId: sql<string>`participant_candidates.channel_id`,
            count: sql<number>`count(*)::int`,
          })
          .from(
            snapshot
              .select({ channelId: channelParticipants.channelId })
              .from(channelParticipants)
              .where(
                and(
                  eq(channelParticipants.workspaceId, workspaceId),
                  inArray(channelParticipants.channelId, ordinaryIds)
                )
              )
              .orderBy(asc(channelParticipants.channelId), asc(channelParticipants.id))
              .limit(CHANNEL_PARTICIPANT_BATCH_ROW_LIMIT + 1)
              .as('participant_candidates')
          )
          .groupBy(sql`participant_candidates.channel_id`)
          .orderBy(sql`participant_candidates.channel_id`)
      : []
    const groupCounts = groupIds.length
      ? await snapshot
          .select({
            channelId: sql<string>`admission_candidates.channel_id`,
            count: sql<number>`count(*)::int`,
          })
          .from(
            snapshot
              .select({ channelId: groupAdmissions.channelId })
              .from(groupAdmissions)
              .where(
                and(
                  eq(groupAdmissions.workspaceId, workspaceId),
                  inArray(groupAdmissions.channelId, groupIds)
                )
              )
              .orderBy(asc(groupAdmissions.channelId), asc(groupAdmissions.id))
              .limit(CHANNEL_PARTICIPANT_BATCH_ROW_LIMIT + 1)
              .as('admission_candidates')
          )
          .groupBy(sql`admission_candidates.channel_id`)
          .orderBy(sql`admission_candidates.channel_id`)
      : []
    const incompleteIds = new Set<string>()
    for (const counts of [ordinaryCounts, groupCounts]) {
      if (counts.reduce((sum, row) => sum + row.count, 0) > CHANNEL_PARTICIPANT_BATCH_ROW_LIMIT)
        incompleteIds.add(counts.at(-1)!.channelId)
    }
    const countsByChannel = new Map(
      [...ordinaryCounts, ...groupCounts].map((row) => [row.channelId, row.count])
    )
    const summaryRows: ChannelRow[] = []
    let countInBatch = 0
    for (const row of page.authorized) {
      const count = countsByChannel.get(row.id) ?? 0
      if (incompleteIds.has(row.id) || countInBatch + count > CHANNEL_PARTICIPANT_BATCH_ROW_LIMIT)
        break
      summaryRows.push(row)
      countInBatch += count
    }
    if (!summaryRows.length && page.authorized.length) throw new ChannelParticipantOverflowError()
    const summaryOrdinaryIds = summaryRows
      .filter((row) => row.kind !== 'group')
      .map((row) => row.id)
    const participantRows = summaryOrdinaryIds.length
      ? await snapshot
          .select()
          .from(channelParticipants)
          .where(
            and(
              eq(channelParticipants.workspaceId, workspaceId),
              inArray(channelParticipants.channelId, summaryOrdinaryIds)
            )
          )
          .orderBy(asc(channelParticipants.channelId), asc(channelParticipants.id))
          .limit(CHANNEL_PARTICIPANT_BATCH_ROW_LIMIT + 1)
      : []
    if (participantRows.length > CHANNEL_PARTICIPANT_BATCH_ROW_LIMIT)
      throw new ChannelParticipantOverflowError()
    const summaryGroupIds = summaryRows.filter((row) => row.kind === 'group').map((row) => row.id)
    // Bound the record families used by the roster load before it materializes them.
    for (const table of [groupAdmissions, groupAudienceGrants, groupEnlistmentGrants]) {
      if (!summaryGroupIds.length) break
      const [overflow] = await snapshot
        .select({ channelId: table.channelId })
        .from(table)
        .where(and(eq(table.workspaceId, workspaceId), inArray(table.channelId, summaryGroupIds)))
        .groupBy(table.channelId)
        .having(sql`count(*) > ${CHANNEL_PARTICIPANT_BATCH_ROW_LIMIT}`)
        .limit(1)
      if (overflow) throw new ChannelParticipantOverflowError()
    }
    const groupSummaries = new Map(
      (
        await channelSummaries(
          snapshot,
          workspaceId,
          summaryRows.filter((row) => row.kind === 'group')
        )
      ).map((summary) => [summary.id, summary])
    )
    const participantsByChannel = new Map<string, (typeof channelParticipants.$inferSelect)[]>()
    for (const participant of participantRows) {
      const bucket = participantsByChannel.get(participant.channelId)
      if (bucket) bucket.push(participant)
      else participantsByChannel.set(participant.channelId, [participant])
    }
    const summaries: ChannelSummary[] = summaryRows.map((row) =>
      row.kind === 'group'
        ? groupSummaries.get(row.id)!
        : channelSummaryFromParticipants(row, participantsByChannel.get(row.id) ?? [])
    )
    const stoppedEarly = summaryRows.length < page.authorized.length
    const last = stoppedEarly ? summaryRows.at(-1) : page.scanned.at(-1)
    return {
      channels: summaries,
      nextAfter: (stoppedEarly || page.hasMore) && last ? { id: last.id } : undefined,
      participantRowsMaterialized: countInBatch,
    }
  })
}

/** IDs are authorized in a coherent snapshot without materializing participant summaries. */
export function listChannelIdsForUser(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef
) {
  return inReadSnapshot(database, async (snapshot) => {
    const scope = await requireProjectAccessScope(
      snapshot,
      workspaceId,
      principal,
      'Channel unavailable'
    )
    const effectiveGroups = await groupChannelIdsInForce(
      snapshot,
      principal.userId,
      new Date().toISOString(),
      workspaceId,
      { limit: PORTABLE_WORKSPACE_EXPORT_MAX_RECORDS + 1 }
    ).catch((error: unknown) => {
      if (
        error instanceof RangeError &&
        error.message === 'Group admission query exceeds its bound'
      )
        throw new ChannelParticipantOverflowError()
      throw error
    })
    if (effectiveGroups.size > PORTABLE_WORKSPACE_EXPORT_MAX_RECORDS)
      throw new ChannelParticipantOverflowError()
    const participant = snapshot
      .select({ id: channelParticipants.id })
      .from(channelParticipants)
      .where(
        and(
          eq(channelParticipants.workspaceId, workspaceId),
          eq(channelParticipants.channelId, channels.id),
          eq(channelParticipants.principalKind, 'user'),
          eq(channelParticipants.userId, principal.userId)
        )
      )
    const rows = await snapshot
      .select({ id: channels.id })
      .from(channels)
      .where(
        and(
          eq(channels.workspaceId, workspaceId),
          eq(channels.lifecycleState, 'active'),
          visibleProjectCondition(channels.projectId, scope),
          or(
            and(
              eq(channels.kind, 'group'),
              effectiveGroups.size ? inArray(channels.id, [...effectiveGroups]) : sql`false`
            ),
            and(
              sql`${channels.kind} <> 'group'`,
              or(eq(channels.visibility, 'workspace'), exists(participant))
            )
          )
        )
      )
      .limit(PORTABLE_WORKSPACE_EXPORT_MAX_RECORDS + 1)
    return rows.map((row) => row.id)
  })
}

export function listChannelsForUser(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef,
  options: Readonly<{ includeArchived?: boolean }> = {}
) {
  return inReadSnapshot(database, (snapshot) =>
    listChannelsForUserInSnapshot(snapshot, workspaceId, principal, options)
  )
}

async function listChannelsForUserInSnapshot(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef,
  options: Readonly<{ includeArchived?: boolean }>
) {
  const scope = await requireProjectAccessScope(
    database,
    workspaceId,
    principal,
    'Channel unavailable'
  )
  // Candidate pruning only: a channel the caller could be listed in. The participant check below
  // decides, on the same summaries the caller receives; this only skips building summaries for
  // channels that cannot pass it (another user's private lane or a group they never joined).
  const listedAsParticipant = exists(
    database
      .select({ id: channelParticipants.id })
      .from(channelParticipants)
      .where(
        and(
          eq(channelParticipants.workspaceId, workspaceId),
          eq(channelParticipants.channelId, channels.id),
          eq(channelParticipants.principalKind, 'user'),
          eq(channelParticipants.userId, principal.userId)
        )
      )
  )
  const admitted = exists(
    database
      .select({ id: groupAdmissions.id })
      .from(groupAdmissions)
      .where(
        and(
          eq(groupAdmissions.workspaceId, workspaceId),
          eq(groupAdmissions.channelId, channels.id),
          eq(groupAdmissions.principalKind, 'user'),
          eq(groupAdmissions.userId, principal.userId)
        )
      )
  )
  const rows = await database
    .select()
    .from(channels)
    .where(
      and(
        eq(channels.workspaceId, workspaceId),
        visibleProjectCondition(channels.projectId, scope),
        ...(options.includeArchived ? [] : [eq(channels.lifecycleState, 'active')]),
        or(
          and(sql`${channels.kind} <> 'group'`, eq(channels.visibility, 'workspace')),
          listedAsParticipant,
          // An archived legacy group lists its retained roster rows, so a group candidate is
          // either admitted or listed as a participant.
          and(eq(channels.kind, 'group'), admitted)
        )
      )
    )
    .orderBy(asc(channels.sortOrder), asc(channels.id))
  const summaries = await channelSummaries(database, workspaceId, rows)
  return summaries.filter(
    (channel) =>
      (channel.kind !== 'group' && channel.visibility === 'workspace') ||
      channel.participants.some(
        (participant) => participant.kind === 'user' && participant.userId === principal.userId
      )
  )
}

export function getChannelForUser(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef
) {
  return inReadSnapshot(database, (snapshot) =>
    getChannelForUserInSnapshot(snapshot, workspaceId, channelId, principal)
  )
}

/**
 * A channel's kind, with no access check: only for a caller that hands the channel to a writer
 * that proves access itself. A missing channel fails like one the caller cannot read.
 */
export async function readChannelKind(
  database: Database,
  workspaceId: string,
  channelId: string
): Promise<ChannelRow['kind']> {
  const [channel] = await database
    .select({ kind: channels.kind })
    .from(channels)
    .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
    .limit(1)
  if (!channel) throw new Error('Channel unavailable')
  return channel.kind
}

async function getChannelForUserInSnapshot(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef
) {
  // The channel access check resolves the caller's workspace membership itself.
  const channel = await requireChannelAccess(database, workspaceId, channelId, principal)
  return channelSummary(database, channel)
}

export async function updateChannel(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  input: Readonly<{
    taskId?: string | null
    title?: string
    visibility?: 'workspace' | 'participants'
  }>,
  expectedVersion: number
) {
  return database.transaction(async (transaction) => {
    await requireMembership(transaction, workspaceId, principal)
    const channel = await requireChannel(transaction, workspaceId, channelId)
    // A chat with an agent is its participants' own: another admin cannot open it to the workspace.
    if (channel.kind === 'direct_agent')
      await requireChannelAccess(transaction, workspaceId, channelId, principal, 'write')
    if (channel.kind === 'group') {
      await requireGroupMutationStanding(transaction, workspaceId, channelId, principal)
      if (input.visibility === 'workspace') throw new Error('Channel participant policy conflict')
    }
    await requireChannelProjectWrite(transaction, workspaceId, channel, principal)
    if (channel.version !== expectedVersion || unseals(channel.title, input.title))
      throw new Error('Channel version conflict')
    if (input.taskId) await requireVisibleTask(transaction, workspaceId, input.taskId, principal)
    const [updated] = await transaction
      .update(channels)
      .set({
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        ...(input.title !== undefined ? { title: input.title.trim() } : {}),
        // The request that made the conversation held its first, readable title.
        ...(channel.createPayloadHash !== null &&
        isSealedText(input.title) &&
        !isSealedText(channel.title)
          ? { createPayloadHash: CLEARED_HASH }
          : {}),
        ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
        updatedAt: new Date(),
        version: channel.version + 1,
      })
      .where(
        and(
          eq(channels.id, channelId),
          eq(channels.workspaceId, workspaceId),
          eq(channels.version, expectedVersion)
        )
      )
      .returning()
    if (!updated) throw new Error('Channel version conflict')
    await appendWorkspaceEvent(transaction, {
      eventType: 'channel.updated',
      payload: {
        actorUserId: principal.userId,
        channelId,
        previousVisibility: channel.visibility,
        visibility: updated.visibility,
        version: updated.version,
      },
      workspaceId,
    })
    return channelSummary(transaction, updated)
  })
}

export async function archiveChannel(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  expectedVersion: number
) {
  return database.transaction(async (transaction) => {
    await requireMembership(transaction, workspaceId, principal)
    const channel = await requireChannel(transaction, workspaceId, channelId)
    if (channel.kind === 'direct_agent')
      await requireChannelAccess(transaction, workspaceId, channelId, principal, 'write')
    if (channel.kind === 'group')
      await requireGroupMutationStanding(transaction, workspaceId, channelId, principal)
    await requireChannelProjectWrite(transaction, workspaceId, channel, principal)
    if (channel.version !== expectedVersion) throw new Error('Channel version conflict')
    if (channel.isPrimaryProjectChannel && channel.projectId) {
      const [project] = await transaction
        .select({ lifecycleState: projects.lifecycleState })
        .from(projects)
        .where(and(eq(projects.id, channel.projectId), eq(projects.workspaceId, workspaceId)))
        .limit(1)
      if (project?.lifecycleState === 'active') throw new Error('Primary Project Channel required')
    }
    const [archived] = await transaction
      .update(channels)
      .set({
        archiveSource: 'individual',
        lifecycleState: 'archived',
        updatedAt: new Date(),
        version: channel.version + 1,
      })
      .where(
        and(
          eq(channels.id, channelId),
          eq(channels.workspaceId, workspaceId),
          eq(channels.version, expectedVersion)
        )
      )
      .returning()
    if (!archived) throw new Error('Channel version conflict')
    await appendWorkspaceEvent(transaction, {
      eventType: 'channel.archived',
      payload: { actorUserId: principal.userId, channelId, version: archived.version },
      workspaceId,
    })
    return channelSummary(transaction, archived)
  })
}
