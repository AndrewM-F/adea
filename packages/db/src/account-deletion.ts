import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm'

import type { AgentHqDatabase } from './connection'
import type { AuthIdentityKey } from './identity'
import {
  authIdentities,
  desktopAuthorizationCodes,
  desktopSessions,
  projectMembers,
  pushDevices,
  pushNotices,
  runtimeNodeChallenges,
  runtimeNodes,
  agentMemory,
  userProfiles,
  users,
  workspaceInvitations,
  workspaceMemberships,
  workspaces,
} from './schema'
import { revokeOwnerExternalAgentConnections } from './external-agents'
import { revokeOwnerGuestShares } from './guest-share-revocation'
import { appendWorkspaceEvent } from './transactions'
import { lockWorkspaceMembership } from './workspaces'

/**
 * Self-service account deletion (adea-ai/adea#1561).
 *
 * The rule for the workspaces the account owns is the safest one the data allows: refuse rather
 * than orphan.
 *
 * - Any workspace the account owns besides its personal one (active or archived) refuses the
 *   deletion. Other people's work may live there, ownership cannot be handed over yet, and
 *   permanent workspace deletion stays off until Adea can verify cleanup on the server
 *   (`deleteWorkspace`). Nothing is changed.
 * - A personal workspace that anyone else is a member of refuses the deletion the same way.
 * - A personal workspace with no other member is closed: the owner's membership goes, no account
 *   can reach it again, and its rows stay in place, unreadable, until server-verified workspace
 *   cleanup exists. Its content is end-to-end encrypted or server-side metadata; nothing in it is
 *   handed to anyone.
 *
 * Everything else the account holds on Adea's servers is taken back in one transaction:
 * - every workspace membership and project membership;
 * - every desktop session and unused desktop authorization code;
 * - every machine (runtime node) the account paired is revoked, so its relay socket, Pi service
 *   calls and device sync stop at once, and every pairing challenge it opened and nobody used goes;
 * - every pending invitation the account sent is revoked;
 * - every guest link the account made is revoked and its sealed snapshot dropped;
 * - every link to an agent that lives with a provider is revoked, with the tokens issued for it;
 * - the auth identity is revoked and the user row becomes a nameless, disabled tombstone. The row
 *   stays because messages and tasks other members can still see name it as their author.
 *
 * The relay keyring and the sealed content-key wraps live in each workspace's relay object and are
 * signed by that workspace's primary device: the server cannot rewrite them. They become
 * unreachable for this account because every relay and sync route first resolves a live account
 * and a membership, and the account's machines are revoked.
 *
 * Nothing on any of the person's devices is touched. A desktop signed in to this account is signed
 * out on its next refresh and keeps working as a local, signed-out app.
 */

export type AccountDeletionRefusal = 'owns_workspaces' | 'personal_workspace_shared'

export class AccountDeletionRefusedError extends Error {
  readonly reason: AccountDeletionRefusal
  readonly workspaceCount: number
  constructor(reason: AccountDeletionRefusal, workspaceCount: number) {
    super(
      reason === 'owns_workspaces'
        ? 'This account owns workspaces besides its personal one, and ADEA cannot hand a workspace over or delete it yet.'
        : 'Other people are members of this account’s personal workspace. Remove them first.'
    )
    this.name = 'AccountDeletionRefusedError'
    this.reason = reason
    this.workspaceCount = workspaceCount
  }
}

export type AccountDeletionResult = Readonly<{
  /** False when no Adea user was ever provisioned for the identity. */
  userFound: boolean
  alreadyDeleted: boolean
  membershipsRemoved: number
  machinesRevoked: number
  desktopSessionsEnded: number
  invitationsRevoked: number
  /** The personal workspace that stays closed and unreachable, when there was one. */
  personalWorkspaceClosed: boolean
}>

/** Reads what the deletion would refuse on, without changing anything. */
export async function accountDeletionRefusal(
  database: AgentHqDatabase,
  userId: string
): Promise<AccountDeletionRefusedError | null> {
  const owned = await database
    .select({ id: workspaces.id, isPersonal: workspaces.isPersonal })
    .from(workspaces)
    .where(eq(workspaces.ownerUserId, userId))
  const others = owned.filter((workspace) => !workspace.isPersonal)
  if (others.length > 0) return new AccountDeletionRefusedError('owns_workspaces', others.length)
  const personal = owned
    .filter((workspace) => workspace.isPersonal)
    .map((workspace) => workspace.id)
  if (personal.length === 0) return null
  const [shared] = await database
    .select({ count: sql<number>`count(*)::int` })
    .from(workspaceMemberships)
    .where(
      and(
        inArray(workspaceMemberships.workspaceId, personal),
        ne(workspaceMemberships.userId, userId)
      )
    )
  return (shared?.count ?? 0) > 0
    ? new AccountDeletionRefusedError('personal_workspace_shared', personal.length)
    : null
}

/**
 * Deletes the Adea side of the account an auth identity names. Safe to run again: a second run
 * on an already deleted account changes nothing and reports `alreadyDeleted`.
 */
export async function deleteAccountForAuthIdentity(
  database: AgentHqDatabase,
  identity: AuthIdentityKey,
  now: Date = new Date()
): Promise<AccountDeletionResult> {
  return database.transaction(async (transaction) => {
    // The same lock a temporary-session claim on this identity takes, so a claim cannot race this.
    await transaction.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`${identity.provider}:${identity.subject}`}))`
    )
    const [mapped] = await transaction
      .select({ userId: authIdentities.userId })
      .from(authIdentities)
      .where(
        and(
          eq(authIdentities.provider, identity.provider),
          eq(authIdentities.subject, identity.subject)
        )
      )
      .limit(1)
    const nothing = {
      membershipsRemoved: 0,
      machinesRevoked: 0,
      desktopSessionsEnded: 0,
      invitationsRevoked: 0,
      personalWorkspaceClosed: false,
    }
    if (!mapped) return { userFound: false, alreadyDeleted: false, ...nothing }
    const userId = mapped.userId
    const [user] = await transaction
      .select({ disabledAt: users.disabledAt })
      .from(users)
      .where(eq(users.id, userId))
      .for('update')
      .limit(1)
    if (!user) return { userFound: false, alreadyDeleted: false, ...nothing }
    if (user.disabledAt) return { userFound: true, alreadyDeleted: true, ...nothing }

    // Workspaces the account owns: refuse before anything is written.
    const owned = await transaction
      .select({ id: workspaces.id, isPersonal: workspaces.isPersonal })
      .from(workspaces)
      .where(eq(workspaces.ownerUserId, userId))
      .for('update')
    const others = owned.filter((workspace) => !workspace.isPersonal)
    if (others.length > 0) throw new AccountDeletionRefusedError('owns_workspaces', others.length)
    const personal = owned.filter((workspace) => workspace.isPersonal).map((row) => row.id)
    if (personal.length > 0) {
      const [shared] = await transaction
        .select({ count: sql<number>`count(*)::int` })
        .from(workspaceMemberships)
        .where(
          and(
            inArray(workspaceMemberships.workspaceId, personal),
            ne(workspaceMemberships.userId, userId)
          )
        )
      if ((shared?.count ?? 0) > 0)
        throw new AccountDeletionRefusedError('personal_workspace_shared', personal.length)
    }

    // Memberships, each through the revocation side of the membership fence.
    const memberships = await transaction
      .select({ workspaceId: workspaceMemberships.workspaceId })
      .from(workspaceMemberships)
      .where(eq(workspaceMemberships.userId, userId))
    for (const { workspaceId } of memberships)
      await lockWorkspaceMembership(transaction, workspaceId, userId, 'revoke')
    const removed = await transaction
      .delete(workspaceMemberships)
      .where(eq(workspaceMemberships.userId, userId))
      .returning({ id: workspaceMemberships.id })
    await transaction.delete(projectMembers).where(eq(projectMembers.userId, userId))
    // Guest links the account made (#409) stop with its memberships, and their ciphertext goes.
    await revokeOwnerGuestShares(transaction, userId, now)
    // Agents that live with a provider: the keys and tokens the provider holds stop working.
    await revokeOwnerExternalAgentConnections(transaction, userId)

    // Machines the account paired: revoked, so relay, Pi service trust and sync end now.
    const machines = await transaction
      .update(runtimeNodes)
      .set({
        pairingState: 'revoked',
        revokedAt: now,
        revocationReason: 'account deleted',
        updatedAt: now,
      })
      .where(and(eq(runtimeNodes.ownerUserId, userId), isNull(runtimeNodes.revokedAt)))
      .returning({ id: runtimeNodes.id, workspaceId: runtimeNodes.workspaceId })
    for (const machine of machines)
      await appendWorkspaceEvent(transaction, {
        eventType: 'runtime_node.revoked',
        payload: { actorUserId: userId, reason: 'account deleted', runtimeNodeId: machine.id },
        workspaceId: machine.workspaceId,
      })
    // Pairing challenges the account opened and nobody consumed can no longer pair anything.
    await transaction
      .delete(runtimeNodeChallenges)
      .where(
        and(
          eq(runtimeNodeChallenges.createdByUserId, userId),
          isNull(runtimeNodeChallenges.consumedAt)
        )
      )

    // Desktop sign-ins: the rows go, so no credential the desktop holds resolves again.
    const sessions = await transaction
      .delete(desktopSessions)
      .where(eq(desktopSessions.userId, userId))
      .returning({ id: desktopSessions.sessionId })
    await transaction
      .delete(desktopAuthorizationCodes)
      .where(eq(desktopAuthorizationCodes.userId, userId))

    const invitations = await transaction
      .update(workspaceInvitations)
      .set({ revokedAt: now, updatedAt: now })
      .where(
        and(
          eq(workspaceInvitations.invitedByUserId, userId),
          isNull(workspaceInvitations.acceptedAt),
          isNull(workspaceInvitations.revokedAt)
        )
      )
      .returning({ id: workspaceInvitations.id })

    await transaction
      .update(authIdentities)
      .set({ revokedAt: now, updatedAt: now })
      .where(and(eq(authIdentities.userId, userId), isNull(authIdentities.revokedAt)))
    // The profile name and photo go with the account, not with its disabled row.
    await transaction.delete(userProfiles).where(eq(userProfiles.userId, userId))
    // Phones and browsers stop being notified, and what they were told about goes.
    await transaction.delete(pushDevices).where(eq(pushDevices.userId, userId))
    await transaction.delete(pushNotices).where(eq(pushNotices.userId, userId))
    // What any Agent remembers about this person is theirs alone, and goes with the account.
    await transaction.delete(agentMemory).where(eq(agentMemory.ownerUserId, userId))
    await transaction
      .update(users)
      .set({ disabledAt: now, displayName: null, updatedAt: now })
      .where(eq(users.id, userId))

    return {
      userFound: true,
      alreadyDeleted: false,
      membershipsRemoved: removed.length,
      machinesRevoked: machines.length,
      desktopSessionsEnded: sessions.length,
      invitationsRevoked: invitations.length,
      personalWorkspaceClosed: personal.length > 0,
    }
  })
}
