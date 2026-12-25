import { and, eq, isNull, sql } from 'drizzle-orm'

import type { AgentHqTransaction } from './connection'
import { runtimeNodeChallenges, runtimeNodes, workspaceInvitations } from './schema'
import { appendWorkspaceEvents, type WorkspaceEventInput } from './transactions'

/**
 * Takes back what one person holds through a workspace membership, inside the caller's transaction:
 * the machines they paired are revoked, the pairing challenges they opened go, and the pending
 * invitations they sent are revoked. In one workspace when `workspaceId` is given (a membership
 * removal), otherwise in all of them (account deletion). Each change appends the event its own
 * route would.
 *
 * The caller holds the membership row, or rows, exclusively (`lockWorkspaceMembership`). From there
 * the order is challenges, machines, invitations, and only then the event sequences, which is the
 * order every other writer of these rows takes. The challenges go first because a pairing consumes
 * its challenge and adds its machine in one transaction: one in flight is waited for, and its
 * machine is seen by the next statement. Kept apart from `runtime-nodes.ts` and
 * `workspace-invitations.ts`, which both read `workspaces.ts`.
 */
export async function revokeMemberGrants(
  transaction: AgentHqTransaction,
  input: Readonly<{ now: Date; reason: string; userId: string; workspaceId?: string }>
): Promise<Readonly<{ invitationsRevoked: number; machinesRevoked: number }>> {
  const { now, reason, userId, workspaceId } = input
  await transaction
    .delete(runtimeNodeChallenges)
    .where(
      and(
        eq(runtimeNodeChallenges.createdByUserId, userId),
        eq(runtimeNodeChallenges.purpose, 'pair'),
        isNull(runtimeNodeChallenges.consumedAt),
        workspaceId ? eq(runtimeNodeChallenges.workspaceId, workspaceId) : sql`true`
      )
    )
  const machines = await transaction
    .update(runtimeNodes)
    .set({ pairingState: 'revoked', revokedAt: now, revocationReason: reason, updatedAt: now })
    .where(
      and(
        eq(runtimeNodes.ownerUserId, userId),
        isNull(runtimeNodes.revokedAt),
        workspaceId ? eq(runtimeNodes.workspaceId, workspaceId) : sql`true`
      )
    )
    .returning({ id: runtimeNodes.id, workspaceId: runtimeNodes.workspaceId })
  const invitations = await transaction
    .update(workspaceInvitations)
    .set({ revokedAt: now, updatedAt: now })
    .where(
      and(
        eq(workspaceInvitations.invitedByUserId, userId),
        isNull(workspaceInvitations.acceptedAt),
        isNull(workspaceInvitations.revokedAt),
        workspaceId ? eq(workspaceInvitations.workspaceId, workspaceId) : sql`true`
      )
    )
    .returning({ id: workspaceInvitations.id, workspaceId: workspaceInvitations.workspaceId })

  const events: WorkspaceEventInput[] = [
    ...machines.map((machine) => ({
      eventType: 'runtime_node.revoked' as const,
      payload: { actorUserId: userId, reason, runtimeNodeId: machine.id },
      workspaceId: machine.workspaceId,
    })),
    ...invitations.map((invitation) => ({
      eventType: 'workspace.invitation_revoked' as const,
      payload: { actorUserId: userId, invitationId: invitation.id },
      workspaceId: invitation.workspaceId,
    })),
  ]
  // One workspace's sequence after another, always in the same order.
  for (const id of [...new Set(events.map((event) => event.workspaceId))].toSorted())
    await appendWorkspaceEvents(
      transaction,
      id,
      events.filter((event) => event.workspaceId === id)
    )
  return { invitationsRevoked: invitations.length, machinesRevoked: machines.length }
}
