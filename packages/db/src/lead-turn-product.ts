import { and, eq, isNull } from 'drizzle-orm'
import { isSealedMessageBody, type SealedMessageBody } from '@adea-ai/types'
import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import {
  parseRequestedRoleModelSelections,
  type RequestedRoleModelSelections,
} from './lead-model-selections'
import { withAuthorizedLeadTurn } from './lead-turns'
import { isLeadTurnProductSelector } from './lead-turn-product-selectors'
import { rollbackFenceEmission, type LeadTurnRollbackFenceEmission } from './lead-turn-rollback'
import { leadTurnIntents } from './schema/lead-turns'
import { agents } from './schema/agents'
import { channels } from './schema/conversations'
import { workspaces } from './schema/workspaces'
import { hostMessageId } from './turn-agents'

/**
 * Private canonical product evidence. This is not runtime, funding or transport authority.
 * `rollbackFence` and `dispatchPermitted` are the fence fields CP must honour (see the evidence
 * record's emitted-field contract). `dispatchPermitted` is false whenever `rollbackFence` is set.
 */
export type CurrentLeadTurnProduct = Readonly<{
  workspaceId: string
  /** Current home workspace of the pinned Agent, read under its existing row lock. */
  agentWorkspaceId: string
  controlPlaneWorkspaceId: string
  intentId: string
  intentCreatedAt: string
  channelId: string
  channelVersion: number
  channelVisibility: 'workspace' | 'participants'
  /**
   * The Adea project the conversation is filed in, read under the channel lock the authority holds;
   * null outside a project. Adea's own record of where the turn runs: the Pi host's `projectId` is a
   * Control Plane execution scope and is not this (see `leadIntentEvidence`).
   */
  conversationProjectId: string | null
  /** Whether the conversation is a group, whose readers may each see a different part of it. */
  inGroup: boolean
  /** Whether the turn is one of a group's other Agents, not its lead. */
  ownPrompt: boolean
  audience: readonly string[]
  /** The id the prompt is sealed for, which names the turn on its machine. */
  messageId: string
  /** The message that asked; the same as `messageId` except for a group's other Agents. */
  triggerMessageId: string
  messageVersion: number
  actorUserId: string
  agentId: string
  controlPlaneAgentId: string
  profileId: string
  profileVersion: string
  profileRevision: number
  /** The prompt, sealed for the user's machine; Adea cannot read it. */
  sealedPrompt: SealedMessageBody
  requestedModelSelections?: RequestedRoleModelSelections
  rollbackFence: LeadTurnRollbackFenceEmission | null
  dispatchPermitted: boolean
}>

/**
 * Trusted in-process reader: selectors resolve the exact mapped workspace and stored
 * original actor. Current actor, designated lead, profile, message and complete audience
 * authority remain locked through the awaited disclosure callback. No caller grants are accepted.
 */
export async function withCurrentLeadTurnProduct<T>(
  database: AgentHqDatabase | AgentHqTransaction,
  controlPlaneWorkspaceId: string,
  intentId: string,
  disclose: (product: CurrentLeadTurnProduct) => Promise<T>
): Promise<T | undefined> {
  if (!isLeadTurnProductSelector(controlPlaneWorkspaceId, intentId)) return undefined
  return database.transaction(async (tx) => {
    // Resolve selectors without early locks. The canonical helper owns lock order,
    // then checks this mapping again while its current workspace lock is held.
    const [workspace] = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.controlPlaneWorkspaceId, controlPlaneWorkspaceId),
          isNull(workspaces.deletedAt)
        )
      )
    if (!workspace) return undefined
    const [original] = await tx
      .select({ id: leadTurnIntents.id, actorUserId: leadTurnIntents.actorUserId })
      .from(leadTurnIntents)
      .where(and(eq(leadTurnIntents.id, intentId), eq(leadTurnIntents.workspaceId, workspace.id)))
    if (!original) return undefined
    return withAuthorizedLeadTurn(
      tx,
      workspace.id,
      original.id,
      { kind: 'user', userId: original.actorUserId },
      true,
      async (_locked, intent, message, mappedWorkspaceId) => {
        // withAuthorizedLeadTurn holds this exact Agent row's SHARE lock.
        // Read its home from that transaction, never from caller selectors.
        const [agent] = await _locked
          .select({ workspaceId: agents.workspaceId })
          .from(agents)
          .where(eq(agents.id, intent.agentId))
          .limit(1)
        // The channel row is locked by the authority, so its project cannot change under us.
        const [channel] = await _locked
          .select({ kind: channels.kind, projectId: channels.projectId })
          .from(channels)
          .where(eq(channels.id, intent.channelId))
          .limit(1)
        // Only this hand-over needs the prompt itself; the intent row leaves it out.
        const [own] = intent.promptMessageId
          ? await _locked
              .select({ promptSealed: leadTurnIntents.promptSealed })
              .from(leadTurnIntents)
              .where(eq(leadTurnIntents.id, intent.id))
          : []
        const sealedPrompt = intent.promptMessageId
          ? ownSealedPrompt(own?.promptSealed ?? null, message)
          : leadSealedPrompt(message)
        if (
          !agent ||
          !channel ||
          mappedWorkspaceId !== controlPlaneWorkspaceId ||
          message.channelId !== intent.channelId ||
          message.senderKind !== 'user' ||
          message.senderUserId !== original.actorUserId ||
          message.version !== 1 ||
          message.editedAt ||
          message.executionRef ||
          message.externalSessionRef ||
          message.bodyContentRefId ||
          !sealedPrompt ||
          intent.audience.length > 256 ||
          intent.audience.some((ref) => typeof ref !== 'string' || ref.length > 256) ||
          intent.profileId.length > 256 ||
          intent.profileVersion.length > 256 ||
          !['workspace', 'participants'].includes(intent.channelVisibility)
        )
          throw new Error('Lead turn unavailable')
        return disclose(
          Object.freeze({
            workspaceId: workspace.id,
            agentWorkspaceId: agent.workspaceId,
            controlPlaneWorkspaceId: mappedWorkspaceId,
            intentId: intent.id,
            intentCreatedAt: intent.createdAt.toISOString(),
            channelId: intent.channelId,
            channelVersion: intent.channelVersion,
            channelVisibility: intent.channelVisibility as 'workspace' | 'participants',
            conversationProjectId: channel.projectId,
            inGroup: channel.kind === 'group',
            ownPrompt: intent.promptMessageId !== null,
            audience: Object.freeze([...intent.audience]),
            messageId: hostMessageId(intent),
            triggerMessageId: message.id,
            messageVersion: message.version,
            actorUserId: intent.actorUserId,
            agentId: intent.agentId,
            controlPlaneAgentId: intent.controlPlaneAgentId,
            profileId: intent.profileId,
            profileVersion: intent.profileVersion,
            profileRevision: intent.profileRevision,
            sealedPrompt,
            ...(intent.requestedModelSelections === null
              ? {}
              : {
                  requestedModelSelections: parseRequestedRoleModelSelections(
                    intent.requestedModelSelections
                  ),
                }),
            rollbackFence: rollbackFenceEmission(intent),
            dispatchPermitted: intent.rollbackFencedAt === null,
          })
        )
      }
    )
  })
}

/** Snapshot convenience only. Disclosure requiring fresh authority uses the callback port. */
export function readCurrentLeadTurnProduct(
  database: AgentHqDatabase | AgentHqTransaction,
  controlPlaneWorkspaceId: string,
  intentId: string
): Promise<CurrentLeadTurnProduct | undefined> {
  return withCurrentLeadTurnProduct(
    database,
    controlPlaneWorkspaceId,
    intentId,
    async (product) => product
  )
}

/** The message's prompt as sealed again for one turn. */
function ownSealedPrompt(
  own: SealedMessageBody | null,
  message: Readonly<{ id: string; bodySealed: SealedMessageBody | null }>
): SealedMessageBody | undefined {
  // The message must still be a prompt that asked: its own seal says so.
  return leadSealedPrompt(message) && own && isSealedMessageBody(own) && own.field === 'prompt'
    ? own
    : undefined
}

/**
 * The prompt of a lead message: its body sealed for the message's own prompt field. Undefined for
 * any other body.
 */
export function leadSealedPrompt(
  message: Readonly<{ id: string; bodySealed: SealedMessageBody | null }>
): SealedMessageBody | undefined {
  return message.bodySealed !== null &&
    isSealedMessageBody(message.bodySealed) &&
    message.bodySealed.messageId === message.id &&
    message.bodySealed.field === 'prompt'
    ? message.bodySealed
    : undefined
}
