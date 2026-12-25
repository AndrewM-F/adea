import { Effect } from 'effect'
import { runEffectPromise, settledStep } from './effect/promise-boundary'
import 'server-only'
import { authorizeWorkspaceAction } from '@adea-ai/auth/authorization'
import type { AgentHqDatabase } from '@adea-ai/db'
import {
  authorizeGroupChannelTurnNow,
  channels,
  findWorkspaceMembership,
  isMembersProjectEditorForConversation,
  recordWorkspaceAuthorizationDecision,
  type WorkspaceAuthorizationRecord,
} from '@adea-ai/db'
import type { UserPrincipalRef, WorkspacePermission } from '@adea-ai/types'
import { and, eq } from 'drizzle-orm'
import { takeWorkspaceAccess } from './workspace-access-read'
export type WorkspaceMembership = Awaited<ReturnType<typeof findWorkspaceMembership>>
export function authorizeWorkspaceEffect(
  principal: UserPrincipalRef,
  permission: WorkspacePermission,
  workspaceId: string | null,
  options: Readonly<{
    /** The request's database (`RequestDatabase`). The caller provides it; there is no default. */
    database: AgentHqDatabase
    includeArchived?: boolean
    /**
     * A membership this request already read for the same principal and
     * workspace (with the same `includeArchived`), so several permission checks
     * cost one lookup.
     */
    membership?: WorkspaceMembership
    /**
     * Told the membership this check read from the database, so a caller can hand it to a later
     * check in the same request as `membership`. Not called when `membership` was given.
     */
    observeMembership?: (membership: WorkspaceMembership) => void
    /** The permission whose grant the statement that read `membership` already recorded. */
    auditedGrant?: WorkspacePermission
    /**
     * Given the record of an allowed decision instead of it being written here. The caller must
     * write it in the statement that uses the grant.
     */
    recordGrant?: (record: WorkspaceAuthorizationRecord) => void
  }>
) {
  return Effect.gen(function* () {
    const { database, membership, observeMembership, recordGrant } = options
    let { auditedGrant } = options
    return yield* settledStep(async () =>
      authorizeWorkspaceAction(
        { permission, principal, workspaceId },
        {
          audit: async (record) => {
            if (record.decision === 'allowed' && record.permission === auditedGrant) return
            if (record.decision === 'allowed' && recordGrant) return recordGrant(record)
            await recordWorkspaceAuthorizationDecision(database, record)
          },
          findMembership: async ({ principal: member, workspaceId: id }) => {
            if (membership !== undefined) return membership
            // Read with the principal a moment ago, for this check (live workspaces only).
            const resolved = options.includeArchived ? undefined : takeWorkspaceAccess(member, id)
            auditedGrant = resolved?.auditedGrant
            const read = resolved
              ? resolved.membership
              : await findWorkspaceMembership(database, id, member, {
                  includeArchived: options.includeArchived,
                })
            observeMembership?.(read)
            return read
          },
        }
      )
    )
  })
}
/**
 * Authorization for writing a conversation (posting, editing or deleting a
 * message). The workspace-wide write role (`workspace.update`) still applies
 * everywhere; an `editor` of a members-only project may additionally write in
 * that project's channels (ADR 0012). A live group audience grant additionally
 * admits a workspace reader to the transactional group write fence, which
 * re-checks current admission atomically with the write.
 */
export function authorizeConversationWriteEffect(
  principal: UserPrincipalRef,
  workspaceId: string,
  target: Readonly<
    | {
        channelId: string
      }
    | {
        messageId: string
      }
  >,
  /** The request's database (`RequestDatabase`). The caller provides it; there is no default. */
  database: AgentHqDatabase
): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    // One membership read serves all three checks; they used to read it three times.
    const resolved = takeWorkspaceAccess(principal, workspaceId)
    const membership = resolved
      ? resolved.membership
      : yield* settledStep(async () => findWorkspaceMembership(database, workspaceId, principal))
    if (membership?.deletionPending) return false
    if (
      (yield* authorizeWorkspaceEffect(principal, 'workspace.update', workspaceId, {
        database,
        membership,
      })).allowed
    )
      return true
    if (
      !(yield* authorizeWorkspaceEffect(principal, 'workspace.read', workspaceId, {
        database,
        membership,
      })).allowed
    )
      return false
    if (
      'channelId' in target &&
      (yield* isLiveGroupParticipantEffect(principal, workspaceId, target.channelId, database))
    )
      return true
    return yield* settledStep(async () =>
      isMembersProjectEditorForConversation(database, workspaceId, principal.userId, target)
    )
  })
}
/**
 * A live canonical group admission is the write authority for a group channel:
 * the participant holds an explicit, unexpired, unrevoked audience grant and
 * the channel gate is open. Workspace membership alone never qualifies, and the
 * workspace-wide write role is not required. The group fence re-evaluates the
 * same decision atomically with the write, so this pre-gate only refuses early.
 */
function isLiveGroupParticipantEffect(
  principal: UserPrincipalRef,
  workspaceId: string,
  channelId: string,
  database: AgentHqDatabase
): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    const [channel] = yield* settledStep(async () =>
      database
        .select({ kind: channels.kind })
        .from(channels)
        .where(and(eq(channels.workspaceId, workspaceId), eq(channels.id, channelId)))
        .limit(1)
    )
    if (channel?.kind !== 'group') return false
    const decision = yield* settledStep(async () =>
      authorizeGroupChannelTurnNow(
        database,
        workspaceId,
        channelId,
        { kind: 'user', userId: principal.userId },
        new Date().toISOString()
      )
    )
    return decision.action === 'allow'
  })
}

export function authorizeWorkspace(...args: Parameters<typeof authorizeWorkspaceEffect>) {
  return runEffectPromise(authorizeWorkspaceEffect(...args))
}

export function authorizeConversationWrite(
  ...args: Parameters<typeof authorizeConversationWriteEffect>
) {
  return runEffectPromise(authorizeConversationWriteEffect(...args))
}
