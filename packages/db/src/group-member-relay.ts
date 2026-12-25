import { authorizeWorkspaceAction } from '@adea-ai/auth/authorization'
import { and, eq, isNull } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import { admissionInForce, loadGroupRosters } from './group-participation-store'
import { channels, users, workspaceMemberships, workspaces } from './schema'
import { groupAdmissions } from './schema/group-participation'
import { leadTurnIntents } from './schema/lead-turns'
import { fingerprintOf } from './runtime-nodes'
import { runtimeNodeKeys, runtimeNodes } from './schema/runtime-nodes'

/**
 * The group-scoped way onto the device relay (adea-ai/adea#388).
 *
 * The relay's routes need workspace-wide `runtime.invoke`. A plain member admitted to a group may
 * still ask that group's agents; the turn runs as them, on their own machine. These reads decide
 * the narrow alternative the relay routes accept for such a member, and nothing wider:
 *
 * - a turn: its intent's actor is the member and its conversation is an active group the member is
 *   admitted to right now (`groupMemberLeadTurn`);
 * - a machine: a paired machine the member owns (`runtimeNodeOwner`), and, for a sealed command
 *   whose turn Adea cannot read, a member admitted to at least one active group of the workspace
 *   (`admittedToAnyGroup`).
 *
 * A machine whose owner lacks `runtime.invoke` serves only that owner (the relay routes check it
 * with `runtimeNodeOwner` and `holdsRuntimeInvoke`), so a member's machine never becomes a runtime
 * for anyone else's turn.
 */

type Database = AgentHqDatabase | AgentHqTransaction

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

const liveClock = () => new Date().toISOString()

/** Whether the user holds workspace-wide `runtime.invoke`; false for a non-member. */
export async function holdsRuntimeInvoke(
  database: Database,
  workspaceId: string,
  userId: string
): Promise<boolean> {
  const [membership] = await database
    .select({ role: workspaceMemberships.role })
    .from(workspaceMemberships)
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(workspaceMemberships.userId, userId)
      )
    )
    .limit(1)
  if (!membership) return false
  return (
    await authorizeWorkspaceAction(
      { permission: 'runtime.invoke', principal: { kind: 'user', userId }, workspaceId },
      { findMembership: async () => membership }
    )
  ).allowed
}

/**
 * The same question for the workspace a Control Plane id is mapped to: whether the user may still use
 * that workspace's agents. Nobody signed in stands behind it, so it also checks what a sign-in would:
 * a disabled user, a deleted workspace and an unknown id all answer false.
 */
export async function holdsRuntimeInvokeByControlPlaneId(
  database: Database,
  controlPlaneWorkspaceId: string,
  userId: string
): Promise<boolean> {
  if (!UUID.test(userId)) return false
  const [workspace] = await database
    .select({ id: workspaces.id })
    .from(workspaces)
    .innerJoin(users, and(eq(users.id, userId), isNull(users.disabledAt)))
    .where(
      and(
        eq(workspaces.controlPlaneWorkspaceId, controlPlaneWorkspaceId),
        isNull(workspaces.deletedAt),
        isNull(workspaces.deletionRequestedAt)
      )
    )
    .limit(1)
  return workspace !== undefined && holdsRuntimeInvoke(database, workspace.id, userId)
}

/** Whether the member's admission to at least one of these active groups is in force now. */
async function admittedToOneOf(
  database: Database,
  workspaceId: string,
  channelIds: readonly string[],
  userId: string,
  now: string
): Promise<boolean> {
  // One read of every roster, however many groups there are.
  for (const [channelId, roster] of await loadGroupRosters(database, workspaceId, channelIds)) {
    const admission =
      roster.find(
        (candidate) =>
          candidate.participant.kind === 'user' && candidate.participant.userId === userId
      ) ?? null
    if (admissionInForce(admission, channelId, now)) return true
  }
  return false
}

/**
 * Whether a lead turn may be driven over the relay by a member without `runtime.invoke`: the
 * intent is the member's own, in an active group the member is admitted to right now. A direct
 * conversation, someone else's turn, or a group the member left or was removed from is refused.
 */
export async function groupMemberLeadTurn(
  database: Database,
  workspaceId: string,
  intentId: string,
  userId: string,
  options: Readonly<{ now?: string }> = {}
): Promise<boolean> {
  const [group] = await database
    .select({ channelId: channels.id })
    .from(leadTurnIntents)
    .innerJoin(
      channels,
      and(
        eq(channels.id, leadTurnIntents.channelId),
        eq(channels.workspaceId, leadTurnIntents.workspaceId)
      )
    )
    .where(
      and(
        eq(leadTurnIntents.id, intentId),
        eq(leadTurnIntents.workspaceId, workspaceId),
        eq(leadTurnIntents.actorUserId, userId),
        eq(channels.kind, 'group'),
        eq(channels.lifecycleState, 'active')
      )
    )
    .limit(1)
  if (!group) return false
  return admittedToOneOf(
    database,
    workspaceId,
    [group.channelId],
    userId,
    options.now ?? liveClock()
  )
}

/** Whether the member is admitted, right now, to at least one active group of the workspace. */
export async function admittedToAnyGroup(
  database: Database,
  workspaceId: string,
  userId: string,
  options: Readonly<{ now?: string }> = {}
): Promise<boolean> {
  const rows = await database
    .select({ channelId: groupAdmissions.channelId })
    .from(groupAdmissions)
    .innerJoin(
      channels,
      and(eq(channels.id, groupAdmissions.channelId), eq(channels.workspaceId, workspaceId))
    )
    .where(
      and(
        eq(groupAdmissions.workspaceId, workspaceId),
        eq(groupAdmissions.userId, userId),
        eq(channels.kind, 'group'),
        eq(channels.lifecycleState, 'active')
      )
    )
    .limit(64)
  return admittedToOneOf(
    database,
    workspaceId,
    rows.map((row) => row.channelId),
    userId,
    options.now ?? liveClock()
  )
}

/**
 * The owner of a paired machine of the workspace, by its Adea id or its Control Plane reference;
 * undefined when the workspace has no such paired machine.
 */
export async function runtimeNodeOwner(
  database: Database,
  workspaceId: string,
  machine: Readonly<{ runtimeNodeId: string } | { deviceId: string }>
): Promise<string | undefined> {
  const [node] = await database
    .select({ ownerUserId: runtimeNodes.ownerUserId })
    .from(runtimeNodes)
    .where(
      and(
        eq(runtimeNodes.workspaceId, workspaceId),
        'runtimeNodeId' in machine
          ? eq(runtimeNodes.id, machine.runtimeNodeId)
          : eq(runtimeNodes.controlPlaneRuntimeNodeRefId, machine.deviceId),
        eq(runtimeNodes.pairingState, 'paired'),
        isNull(runtimeNodes.revokedAt)
      )
    )
    .limit(1)
  return node?.ownerUserId
}

/**
 * What the relay needs to know of one machine before it carries a sealed command there, in one
 * statement: its Control Plane reference, its pairing, and the owner `runtimeNodeOwner` answers for
 * it (none once it is no longer paired). Undefined when the workspace has no such machine.
 */
export async function relayMachineOf(
  database: Database,
  workspaceId: string,
  runtimeNodeId: string
): Promise<
  Readonly<{ deviceId: string | null; owner: string | undefined; pairingState: string }> | undefined
> {
  const [node] = await database
    .select({
      deviceId: runtimeNodes.controlPlaneRuntimeNodeRefId,
      ownerUserId: runtimeNodes.ownerUserId,
      pairingState: runtimeNodes.pairingState,
      revokedAt: runtimeNodes.revokedAt,
    })
    .from(runtimeNodes)
    .where(and(eq(runtimeNodes.id, runtimeNodeId), eq(runtimeNodes.workspaceId, workspaceId)))
    .limit(1)
  if (!node) return undefined
  const paired = node.pairingState === 'paired' && node.revokedAt === null
  return {
    deviceId: node.deviceId,
    owner: paired ? node.ownerUserId : undefined,
    pairingState: node.pairingState,
  }
}

/** The ids of the workspace's machines the user owns, paired or revoked. */
export async function runtimeNodeIdsOwnedBy(
  database: Database,
  workspaceId: string,
  userId: string
): Promise<ReadonlySet<string>> {
  const rows = await database
    .select({ id: runtimeNodes.id })
    .from(runtimeNodes)
    .where(and(eq(runtimeNodes.workspaceId, workspaceId), eq(runtimeNodes.ownerUserId, userId)))
  return new Set(rows.map(({ id }) => id))
}

/**
 * The owner of the workspace's machine that already holds this signing key, which pairing it again
 * would resume; undefined when no machine holds it.
 */
export async function runtimeNodeOwnerBySigningKey(
  database: Database,
  workspaceId: string,
  signingPublicKey: string
): Promise<string | undefined> {
  const [node] = await database
    .select({ ownerUserId: runtimeNodes.ownerUserId })
    .from(runtimeNodeKeys)
    .innerJoin(runtimeNodes, eq(runtimeNodeKeys.runtimeNodeId, runtimeNodes.id))
    .where(
      and(
        eq(runtimeNodes.workspaceId, workspaceId),
        eq(runtimeNodeKeys.role, 'signing'),
        isNull(runtimeNodeKeys.retiredAt),
        eq(runtimeNodeKeys.fingerprint, fingerprintOf(signingPublicKey))
      )
    )
    .limit(1)
  return node?.ownerUserId
}
