import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import {
  leadPromptBody,
  withCurrentLeadTurnProduct,
  type CurrentLeadTurnProduct,
} from './lead-turn-product'
import { withAuthorizedLeadTurn } from './lead-turns'
import { channels } from './schema/conversations'

type Product = Pick<
  CurrentLeadTurnProduct,
  | 'workspaceId'
  | 'controlPlaneWorkspaceId'
  | 'intentId'
  | 'channelId'
  | 'channelVersion'
  | 'channelVisibility'
  | 'audience'
  | 'messageId'
  | 'messageVersion'
  | 'agentId'
  | 'controlPlaneAgentId'
  | 'profileId'
  | 'profileVersion'
  | 'profileRevision'
  | 'prompt'
  | 'sealedPrompt'
>

/** Internal canonical JSON for this closed, JSON-only component. */
function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (
    typeof value === 'object' &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  )
    return `{${Object.keys(value)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${canonical(Reflect.get(value, key))}`)
      .join(',')}}`
  throw new Error('Lead input provenance unavailable')
}
const digest = (text: string) => `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`

/** Only called with current canonical rows held by the authorization callback. */
function component(product: Product) {
  return {
    schemaVersion: 'adea-lead-message-input/v1' as const,
    producerVersion: 'adea-canonical-lead-message/v1' as const,
    policyVersion: 'adea-current-lead-message-access/v1' as const,
    completeness: 'message_component_only' as const,
    permission: 'none' as const,
    intentId: product.intentId,
    source: {
      ref: `message:${product.messageId}`,
      revision: product.messageVersion,
      // A sealed prompt is attested by its seal; Adea cannot read the text.
      contentDigest: digest(
        product.prompt ?? (product.sealedPrompt ? canonical(product.sealedPrompt) : '')
      ),
    },
    scope: {
      workspaceId: product.workspaceId,
      controlPlaneWorkspaceId: product.controlPlaneWorkspaceId,
      conversationId: product.channelId,
      conversationVersion: product.channelVersion,
      visibility: product.channelVisibility,
      audienceDigest: digest(canonical(product.audience)),
    },
    profile: {
      agentId: product.agentId,
      controlPlaneAgentId: product.controlPlaneAgentId,
      profileId: product.profileId,
      profileVersion: product.profileVersion,
      profileRevision: product.profileRevision,
    },
    audienceReference: {
      kind: 'adea-canonical-lead-message' as const,
      workspaceId: product.workspaceId,
      intentId: product.intentId,
      messageId: product.messageId,
    },
  }
}
export type LeadInputComponent = ReturnType<typeof component>
export function serializeLeadInputComponent(value: LeadInputComponent): string {
  return canonical(value)
}

/** No grant, entry ID, ContextPackage or full-input completeness is created here. */
export function withCurrentLeadInputEvidence<T>(
  database: AgentHqDatabase | AgentHqTransaction,
  controlPlaneWorkspaceId: string,
  intentId: string,
  disclose: (
    value: Readonly<{ product: CurrentLeadTurnProduct; component: LeadInputComponent }>
  ) => Promise<T>
) {
  return database.transaction((tx) =>
    withCurrentLeadTurnProduct(tx, controlPlaneWorkspaceId, intentId, async (product) => {
      const [channel] = await tx
        .select({ projectId: channels.projectId, kind: channels.kind })
        .from(channels)
        .where(eq(channels.id, product.channelId))
        .for('share')
      if (!channel || channel.projectId !== null || channel.kind !== 'direct_agent')
        return undefined
      return disclose(Object.freeze({ product, component: component(product) }))
    })
  )
}

/** Component-only compatibility projection of the same single canonical read. */
export function withCurrentLeadInputComponent<T>(
  database: AgentHqDatabase | AgentHqTransaction,
  controlPlaneWorkspaceId: string,
  intentId: string,
  disclose: (value: LeadInputComponent) => Promise<T>
) {
  return withCurrentLeadInputEvidence(
    database,
    controlPlaneWorkspaceId,
    intentId,
    async (evidence) => disclose(evidence.component)
  )
}

/** Revalidate this one source for a current human viewer. The callback must keep
 * its final disclosure inside these locks; this is not a reusable capability. */
export async function withCurrentLeadInputComponentAccess<T>(
  database: AgentHqDatabase | AgentHqTransaction,
  expected: LeadInputComponent,
  userId: string,
  disclose: (value: LeadInputComponent) => Promise<T>
): Promise<T | undefined> {
  try {
    return await withAuthorizedLeadTurn(
      database,
      expected.scope.workspaceId,
      expected.intentId,
      { kind: 'user', userId },
      false,
      async (tx, intent, message, controlPlaneWorkspaceId) => {
        if (
          message.senderKind !== 'user' ||
          message.version !== 1 ||
          message.editedAt ||
          message.executionRef ||
          message.externalSessionRef ||
          message.bodyContentRefId ||
          !leadPromptBody(message) ||
          message.channelId !== intent.channelId
        )
          return undefined
        const [channel] = await tx
          .select({ projectId: channels.projectId, kind: channels.kind })
          .from(channels)
          .where(eq(channels.id, intent.channelId))
          .for('share')
        if (!channel || channel.projectId !== null || channel.kind !== 'direct_agent')
          return undefined
        const current = component({
          workspaceId: intent.workspaceId,
          controlPlaneWorkspaceId,
          intentId: intent.id,
          channelId: intent.channelId,
          channelVersion: intent.channelVersion,
          channelVisibility: intent.channelVisibility as 'workspace' | 'participants',
          audience: intent.audience,
          messageId: message.id,
          messageVersion: message.version,
          agentId: intent.agentId,
          controlPlaneAgentId: intent.controlPlaneAgentId,
          profileId: intent.profileId,
          profileVersion: intent.profileVersion,
          profileRevision: intent.profileRevision,
          ...leadPromptBody(message)!,
        })
        if (canonical(current) !== canonical(expected)) return undefined
        return disclose(current)
      }
    )
  } catch (error) {
    if (
      error instanceof Error &&
      ['Lead turn unavailable', 'Lead turn version conflict'].includes(error.message)
    )
      return undefined
    throw error
  }
}
