/*
 * Server-side group grant issuance (M15 #1178).
 *
 * A caller selects who belongs in a group by qualified identity only: human
 * user ids and Agent `{agentId, workspaceId}` pairs. This module is the one
 * place that turns a selection into the explicit audience and enlistment
 * grants the group policy consumes. Grant ids, revisions and windows are
 * chosen here, never read from a request, and a grant is only ever bound to
 * the group it is issued for.
 *
 * Issuing a grant confers no authority by itself. Standing is still proven
 * inside the writing transaction by the unchanged store checks: a human must
 * hold a live host-workspace membership, an Agent must be active and its
 * source workspace must authorize the acting principal, and roster management
 * still needs owner/admin authority. A selection that fails any of them is
 * rejected with the policy's typed reasons and writes nothing.
 *
 * A save never disturbs people who are already in, and never readmits anyone
 * by accident:
 * - first issuance uses a deterministic grant id at revision 1, so a retried
 *   creation hashes to the same payload and replays to the same group;
 * - a member who is on the roster the caller saw keeps the exact grant their
 *   admission is bound to (id and revision), so the binding of any job bound to
 *   it is untouched. If that grant has been revoked or has expired it is passed
 *   through unchanged and the policy refuses the save with its typed reason:
 *   keeping someone whose access was withdrawn is never a silent renewal. The
 *   owner removes them, and adds them again if they should come back;
 * - a person who is not on the roster is being (re)admitted, which is the one
 *   explicit act that issues a grant. It is always a new, higher revision of
 *   the same grant, so nothing bound to an earlier admission (a job that
 *   finished while they were removed) can match the new one, and the store
 *   gives the new admission a fresh history frontier.
 *
 * The roster is read at the version the caller saw: the channel row is locked
 * and the version checked before anything is issued. A grant revoked since
 * the caller drafted is seen as it now is, so keeping that member is refused
 * with its typed reason and a stale draft can never regrant anyone.
 */
import { createHash } from 'node:crypto'

import type {
  ChannelSummary,
  GroupAdmission,
  GroupAgentEnlistmentGrant,
  GroupAudienceGrant,
  GroupCreationCandidate,
  UserPrincipalRef,
} from '@adea-ai/types'
import { and, eq, inArray } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import {
  createGroupChannelWithGrants,
  setGroupChannelParticipantsInTransaction,
  type GroupChannelCreateInput,
} from './group-channels'
import {
  issueGroupGrants,
  type GroupSelection,
  type StoredGroupGrants,
} from './group-grant-issuance'
import { validateGroupCreation } from './group-participation-policy'
import {
  GroupCreationError,
  groupCreationCandidatesFromGrants,
  loadGroupRoster,
  requireGroupManagementAuthority,
} from './group-participation-store'
import {
  agents,
  channelParticipants,
  channels,
  groupAdmissions,
  groupAudienceGrants,
  groupEnlistmentGrants,
} from './schema'
import { appendWorkspaceEvent } from './transactions'

export {
  NO_STORED_GROUP_GRANTS,
  audienceGrantIdFor,
  enlistmentGrantIdFor,
  issueGroupGrants,
  type GroupSelection,
  type IssuedGroupGrants,
  type StoredGroupGrants,
} from './group-grant-issuance'

type Database = AgentHqDatabase | AgentHqTransaction

/** The acting creator is always the founding member; a selection never has to name them. */
function withoutCreator(selection: GroupSelection, creator: UserPrincipalRef): GroupSelection {
  return {
    agents: selection.agents,
    humans: selection.humans.filter((id) => id !== creator.userId),
  }
}

export type GroupCreateFromSelectionInput = Readonly<
  Omit<GroupChannelCreateInput, 'candidates'> & { selection: GroupSelection }
>

/**
 * The id of a group whose creator named none. Its grants and so its payload hash name the group,
 * so the same request sent again must come to the same id to be answered with the same group.
 */
function groupChannelIdFor(workspaceId: string, idempotencyKey: string): string {
  const hex = createHash('sha256').update(`group\n${workspaceId}\n${idempotencyKey}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/**
 * Atomically create a group from a selection. The creator is founded
 * explicitly, every other member's grant is issued here, and the existing
 * atomic creation path validates and writes them. The roster is exactly what
 * the server committed; the caller supplies no grant of any kind.
 */
export async function createGroupChannelFromSelection(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  input: GroupCreateFromSelectionInput
) {
  const channelId = input.channelId ?? groupChannelIdFor(workspaceId, input.idempotencyKey.trim())
  const issued = issueGroupGrants({
    groupId: channelId,
    now: input.now,
    selection: withoutCreator(input.selection, principal),
  })
  const founder: GroupAudienceGrant = {
    expiresAt: null,
    grantId: `founder-${principal.userId}`,
    groupId: channelId,
    issuedAt: input.now,
    participant: principal,
    revision: 1,
    revokedAt: null,
  }
  return createGroupChannelWithGrants(database, workspaceId, principal, {
    candidates: groupCreationCandidatesFromGrants(workspaceId, {
      audienceGrants: [founder, ...issued.audienceGrants],
      enlistmentGrants: issued.enlistmentGrants,
    }),
    channelId,
    idempotencyKey: input.idempotencyKey,
    now: input.now,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    title: input.title,
  })
}

async function loadStoredGroupGrants(
  transaction: Database,
  workspaceId: string,
  channelId: string
): Promise<StoredGroupGrants> {
  const [audienceRows, enlistmentRows] = await Promise.all([
    transaction
      .select()
      .from(groupAudienceGrants)
      .where(
        and(
          eq(groupAudienceGrants.workspaceId, workspaceId),
          eq(groupAudienceGrants.channelId, channelId)
        )
      ),
    transaction
      .select({
        grant: groupEnlistmentGrants,
        agentWorkspaceId: agents.workspaceId,
      })
      .from(groupEnlistmentGrants)
      .innerJoin(agents, eq(agents.id, groupEnlistmentGrants.agentId))
      .where(
        and(
          eq(groupEnlistmentGrants.workspaceId, workspaceId),
          eq(groupEnlistmentGrants.channelId, channelId)
        )
      ),
  ])
  return {
    audienceGrants: audienceRows.map((row): GroupAudienceGrant => ({
      expiresAt: row.expiresAt,
      grantId: row.grantId,
      groupId: channelId,
      issuedAt: row.issuedAt,
      participant: { kind: 'user', userId: row.userId },
      revision: row.revision,
      revokedAt: row.revokedAt,
    })),
    enlistmentGrants: enlistmentRows.map(
      ({ grant, agentWorkspaceId }): GroupAgentEnlistmentGrant => ({
        agent: { agentId: grant.agentId, workspaceId: agentWorkspaceId },
        expiresAt: grant.expiresAt,
        grantId: grant.grantId,
        groupId: channelId,
        issuedAt: grant.issuedAt,
        revision: grant.revision,
        revokedAt: grant.revokedAt,
      })
    ),
  }
}

export type GroupSetFromSelectionInput = Readonly<{
  expectedVersion: number
  now: string
  selection: GroupSelection
}>

/**
 * Replace a group's roster from a selection, in one transaction with
 * optimistic concurrency. The channel row is locked first so the stored
 * grants read here cannot move before the roster is written; members whose
 * grants are still effective keep them exactly, and the unchanged roster
 * rewrite proves management authority, version and every member's standing.
 */
export async function setGroupChannelParticipantsFromSelection(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  input: GroupSetFromSelectionInput
): Promise<{ channel: ChannelSummary; roster: readonly GroupAdmission[] }> {
  return database.transaction(async (transaction) => {
    // Authority first: only a manager may take the channel lock below.
    await requireGroupManagementAuthority(transaction, workspaceId, principal)
    const [channel] = await transaction
      .select({
        kind: channels.kind,
        lifecycleState: channels.lifecycleState,
        version: channels.version,
      })
      .from(channels)
      .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
      .limit(1)
      .for('update')
    if (!channel || channel.kind !== 'group' || channel.lifecycleState !== 'active')
      throw new Error('Channel unavailable')
    // Standing is read at exactly the version the caller saw. A removal
    // since then advanced it, so a stale roster is a conflict; a revocation
    // does not, and is caught by the retained member's grant state instead.
    if (channel.version !== input.expectedVersion) throw new Error('Channel version conflict')
    const issued = issueGroupGrants({
      groupId: channelId,
      now: input.now,
      roster: await loadGroupRoster(transaction, workspaceId, channelId),
      selection: input.selection,
      stored: await loadStoredGroupGrants(transaction, workspaceId, channelId),
    })
    const candidates: readonly GroupCreationCandidate[] = groupCreationCandidatesFromGrants(
      workspaceId,
      issued
    )
    const validation = validateGroupCreation({
      candidates,
      groupId: channelId,
      now: input.now,
      workspaceId,
    })
    if (!validation.ok) throw new GroupCreationError(validation.rejections)
    const { removedUserIds, ...replaced } = await setGroupChannelParticipantsInTransaction(
      transaction,
      workspaceId,
      channelId,
      principal,
      {
        candidates,
        expectedVersion: input.expectedVersion,
        now: input.now,
        roster: validation.roster,
      }
    )
    // Someone just added learns of the group from this event, and every open roster of its version.
    // Someone just removed is told to drop what their window still shows (event-visibility.ts).
    await appendWorkspaceEvent(transaction, {
      eventType: 'channel.updated',
      payload: {
        actorUserId: principal.userId,
        channelId,
        previousVisibility: replaced.channel.visibility,
        ...(removedUserIds.length ? { removedUserIds } : {}),
        visibility: replaced.channel.visibility,
        version: replaced.channel.version,
      },
      workspaceId,
    })
    return replaced
  })
}

/** What a direct conversation is called once it becomes a group, until someone renames it. */
const CONVERTED_GROUP_TITLE = 'New group'

export type DirectConversationToGroupInput = GroupSetFromSelectionInput

/**
 * Turn a direct conversation into a group in place: same channel id, same history. The people and
 * the Agent already in the conversation become its founding members, admitted from the start of the
 * history they could already read. Everyone the selection adds joins at the current frontier under a
 * freshly issued grant, so earlier messages stay theirs to read only once a manager shares them.
 * A conversation filed in a project keeps its project: the group is then readable only by members
 * who can read that project, like every other project-linked conversation. Its name is reset: it was
 * taken from the first message, which nobody who joins now may read.
 *
 * One transaction, fenced by the version the caller saw. The caller must manage groups in this
 * workspace (owner/admin) and be a person in the conversation; the founders cannot be dropped by
 * the selection, and the selection must add someone. The roster write itself is the unchanged group
 * path, which proves every member's standing.
 */
export async function convertDirectConversationToGroup(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  input: DirectConversationToGroupInput
): Promise<{ channel: ChannelSummary; roster: readonly GroupAdmission[] }> {
  return database.transaction(async (transaction) => {
    await requireGroupManagementAuthority(transaction, workspaceId, principal)
    const [channel] = await transaction
      .select()
      .from(channels)
      .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
      .limit(1)
      .for('update')
    if (!channel || channel.lifecycleState !== 'active') throw new Error('Channel unavailable')
    const participantRows = await transaction
      .select({
        agentId: channelParticipants.agentId,
        principalKind: channelParticipants.principalKind,
        userId: channelParticipants.userId,
      })
      .from(channelParticipants)
      .where(
        and(
          eq(channelParticipants.workspaceId, workspaceId),
          eq(channelParticipants.channelId, channelId)
        )
      )
    // A conversation the caller is not in reads as missing, whatever its kind.
    if (
      !participantRows.some(
        (row) => row.principalKind === 'user' && row.userId === principal.userId
      )
    )
      throw new Error('Channel unavailable')
    // A group has no Agent binding. A conversation filed in a project stays in it: the group keeps
    // the project, so it stays readable only by people who can read that project.
    if (channel.kind !== 'direct_agent' || !channel.agentId)
      throw new Error('Channel participant policy conflict')
    if (channel.version !== input.expectedVersion) throw new Error('Channel version conflict')

    const founderHumans = [
      ...new Set(participantRows.flatMap((row) => (row.userId ? [row.userId] : []))),
    ]
    const founderAgentIds = [
      ...new Set([
        channel.agentId,
        ...participantRows.flatMap((row) => (row.agentId ? [row.agentId] : [])),
      ]),
    ]
    const agentHomes = await transaction
      .select({ id: agents.id, workspaceId: agents.workspaceId })
      .from(agents)
      .where(inArray(agents.id, founderAgentIds))
    const founders: GroupSelection = {
      agents: agentHomes.map((agent) => ({ agentId: agent.id, workspaceId: agent.workspaceId })),
      humans: founderHumans,
    }
    const founderKeys = new Set([
      ...founders.humans.map((userId) => `user:${userId}`),
      ...founders.agents.map(({ agentId }) => `agent:${agentId}`),
    ])
    const selection: GroupSelection = {
      agents: [
        ...founders.agents,
        ...input.selection.agents.filter(({ agentId }) => !founderKeys.has(`agent:${agentId}`)),
      ],
      humans: [
        ...founders.humans,
        ...input.selection.humans.filter((userId) => !founderKeys.has(`user:${userId}`)),
      ],
    }
    if (selection.humans.length + selection.agents.length === founderKeys.size)
      throw new Error('Invalid group request')

    // Found the group from the conversation's own members: they keep every message they could read.
    const founding = issueGroupGrants({ groupId: channelId, now: input.now, selection: founders })
    const foundingCandidates = groupCreationCandidatesFromGrants(workspaceId, founding)
    const foundingValidation = validateGroupCreation({
      candidates: foundingCandidates,
      groupId: channelId,
      now: input.now,
      workspaceId,
    })
    if (!foundingValidation.ok) throw new GroupCreationError(foundingValidation.rejections)
    if (founding.audienceGrants.length)
      await transaction.insert(groupAudienceGrants).values(
        founding.audienceGrants.map((grant) => ({
          channelId,
          expiresAt: grant.expiresAt,
          grantId: grant.grantId,
          issuedAt: grant.issuedAt,
          revision: grant.revision,
          revokedAt: grant.revokedAt,
          userId: grant.participant.userId,
          workspaceId,
        }))
      )
    if (founding.enlistmentGrants.length)
      await transaction.insert(groupEnlistmentGrants).values(
        founding.enlistmentGrants.map((grant) => ({
          agentId: grant.agent.agentId,
          channelId,
          expiresAt: grant.expiresAt,
          grantId: grant.grantId,
          issuedAt: grant.issuedAt,
          revision: grant.revision,
          revokedAt: grant.revokedAt,
          workspaceId,
        }))
      )
    await transaction.insert(groupAdmissions).values(
      foundingValidation.roster.map((admission) => ({
        agentId: admission.participant.kind === 'agent' ? admission.participant.agentId : null,
        authGrantId: admission.authorization.grantId,
        authGroupId: admission.authorization.groupId,
        authRevision: admission.authorization.revision,
        channelId,
        joinedAt: admission.joinPoint.joinedAt,
        joinedSequence: admission.joinPoint.joinedSequence,
        principalKind: admission.participant.kind,
        userId: admission.participant.kind === 'user' ? admission.participant.userId : null,
        workspaceId,
      }))
    )
    // The legacy default lane is keyed `direct-agent:<agentId>`. Once it is a group that key would
    // still be claimed, so reopening the default lane would hit an idempotency conflict. Move the
    // group onto its own key; it keeps its id and history, and a fresh default lane can open.
    const idempotencyKey = channel.idempotencyKey.startsWith('direct-agent:')
      ? `group-from-direct:${channelId}`
      : channel.idempotencyKey
    const [converted] = await transaction
      .update(channels)
      .set({
        agentId: null,
        idempotencyKey,
        kind: 'group',
        // A conversation is named from its first message, which the people joining may not read.
        title: CONVERTED_GROUP_TITLE,
        updatedAt: new Date(),
        version: channel.version + 1,
      })
      .where(
        and(
          eq(channels.id, channelId),
          eq(channels.workspaceId, workspaceId),
          eq(channels.version, input.expectedVersion)
        )
      )
      .returning({ version: channels.version })
    if (!converted) throw new Error('Channel version conflict')

    // Then add the selection through the ordinary group roster path.
    const issued = issueGroupGrants({
      groupId: channelId,
      now: input.now,
      roster: await loadGroupRoster(transaction, workspaceId, channelId),
      selection,
      stored: await loadStoredGroupGrants(transaction, workspaceId, channelId),
    })
    const candidates = groupCreationCandidatesFromGrants(workspaceId, issued)
    const validation = validateGroupCreation({
      candidates,
      groupId: channelId,
      now: input.now,
      workspaceId,
    })
    if (!validation.ok) throw new GroupCreationError(validation.rejections)
    const { removedUserIds: _none, ...result } = await setGroupChannelParticipantsInTransaction(
      transaction,
      workspaceId,
      channelId,
      principal,
      { candidates, expectedVersion: converted.version, now: input.now, roster: validation.roster }
    )
    await appendWorkspaceEvent(transaction, {
      eventType: 'channel.updated',
      payload: {
        actorUserId: principal.userId,
        channelId,
        kind: 'group',
        previousKind: 'direct_agent',
        ...(idempotencyKey === channel.idempotencyKey
          ? {}
          : { idempotencyKey, previousIdempotencyKey: channel.idempotencyKey }),
        previousVisibility: channel.visibility,
        version: result.channel.version,
        visibility: result.channel.visibility,
      },
      workspaceId,
    })
    return result
  })
}
