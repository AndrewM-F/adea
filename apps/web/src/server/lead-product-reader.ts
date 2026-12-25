import { createHash } from 'node:crypto'
import type { CurrentLeadTurnProduct } from '@adea-ai/db'
import { canonicalJson } from './control-plane-client'
import { isRecord } from './is-record'

const fenceReasons: ReadonlySet<string> = new Set(['operator_intervention', 'rollback_cohort'])
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const operatorIdPattern = /^[a-z0-9][a-z0-9._:-]{0,127}$/
type FenceFacts = Readonly<{
  fencedAt: string
  reason: string
  actor: Readonly<{ kind: 'user'; userId: string } | { kind: 'operator'; operatorId: string }>
}>
const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).toSorted().join(',') === [...keys].toSorted().join(',')

/**
 * Checks the fence envelope against dispatchPermitted before any response branch is chosen.
 * Returns null for a dispatchable, unfenced admission, the fence facts for a valid fenced one, and
 * undefined to refuse. Any shape that is neither refuses.
 */
export function readFenceEnvelope(
  product: CurrentLeadTurnProduct,
  now: number
): FenceFacts | null | undefined {
  const fence: unknown = product.rollbackFence
  const dispatchPermitted: unknown = product.dispatchPermitted
  if (fence === null) return dispatchPermitted === true ? null : undefined
  if (!isRecord(fence) || dispatchPermitted !== false) return undefined
  if (!hasExactKeys(fence, ['actor', 'fencedAt', 'reason'])) return undefined
  const { fencedAt, reason, actor } = fence
  if (typeof fencedAt !== 'string' || typeof reason !== 'string' || !fenceReasons.has(reason))
    return undefined
  if (!isRecord(actor)) return undefined
  // Only the canonical UTC form the database emits, and never later than this verifier's clock.
  const at = Date.parse(fencedAt)
  if (!Number.isFinite(at) || at > now || new Date(at).toISOString() !== fencedAt) return undefined
  if (
    actor.kind === 'user' &&
    hasExactKeys(actor, ['kind', 'userId']) &&
    typeof actor.userId === 'string' &&
    uuidPattern.test(actor.userId)
  )
    return { fencedAt, reason, actor: { kind: 'user', userId: actor.userId } }
  if (
    actor.kind === 'operator' &&
    hasExactKeys(actor, ['kind', 'operatorId']) &&
    typeof actor.operatorId === 'string' &&
    operatorIdPattern.test(actor.operatorId)
  )
    return { fencedAt, reason, actor: { kind: 'operator', operatorId: actor.operatorId } }
  return undefined
}

/**
 * The product scope pin. It is computed the same way for an unfenced admission and for its fenced successor,
 * so a marker retained before the fence still matches the fenced body while the product state is unchanged.
 * It confers no CP spending or execution authority.
 */
function scopeRefFor(product: CurrentLeadTurnProduct): string {
  const digest = createHash('sha256')
    .update(
      canonicalJson({
        workspaceId: product.workspaceId,
        channelId: product.channelId,
        channelVersion: product.channelVersion,
        visibility: product.channelVisibility,
        audience: product.audience,
        messageId: product.messageId,
        messageVersion: product.messageVersion,
        actor: `user:${product.actorUserId}`,
        agentId: product.agentId,
        controlPlaneAgentId: product.controlPlaneAgentId,
        profileId: product.profileId,
        profileVersion: product.profileVersion,
        profileRevision: product.profileRevision,
        ...(product.requestedModelSelections
          ? { requestedModelSelections: product.requestedModelSelections }
          : {}),
      })
    )
    .digest('hex')
  return `adea-product:sha256:${digest}`
}

/**
 * The admitted turn's intent evidence for an unfenced, dispatchable product with a sealed prompt,
 * while its lifetime lasts, or undefined. A session hands it to the machine over the device relay,
 * and the machine sets the audience.
 */
export function leadIntentEvidence(
  product: CurrentLeadTurnProduct,
  lifetimeMs: number,
  now: number
) {
  const createdAt = Date.parse(product.intentCreatedAt)
  const expiresAt = createdAt + lifetimeMs
  const sealedPrompt = product.sealedPrompt
  if (!sealedPrompt || !Number.isFinite(createdAt) || createdAt > now || expiresAt <= now)
    return undefined
  const actor = `user:${product.actorUserId}`
  return {
    schemaVersion: 'pi-lead-intent/v1' as const,
    intentId: product.intentId,
    workspaceId: product.controlPlaneWorkspaceId,
    // Always null, even for a conversation filed in an Adea project (`conversationProjectId`). The Pi
    // host reads `projectId` as a Control Plane execution scope: a value switches the turn from the
    // workspace plan to a project plan the device's relay principal holds no grant for. The project
    // travels beside the intent in the handover, and the session adds it to the intent as
    // `conversationProjectId` only for a machine that advertises it takes one: hosts before that
    // refuse the field, and Adea cannot read which host a machine runs. See
    // https://adea.dev/docs/reference/adea/model-connections/.
    projectId: null,
    messageRef: `message:${product.messageId}`,
    authorityRevision: product.channelVersion,
    principalRef: actor,
    canonicalActorPrincipalId: actor,
    scopeRef: scopeRefFor(product),
    expiresAt: new Date(expiresAt).toISOString(),
    // The prompt goes to the user's machine sealed; only the machine opens it.
    sealedPrompt: {
      ckv: sealedPrompt.ckv,
      nonce: sealedPrompt.nonce,
      ciphertext: sealedPrompt.ciphertext,
    },
    profileId: product.profileId,
    profileVersion: product.profileVersion,
    profileRevision: product.profileRevision,
    ...(product.requestedModelSelections
      ? { requestedModelSelections: product.requestedModelSelections }
      : {}),
    // The composer's Mode. Auto sends no model pins and Customize sends them, so the turn's own
    // selections say which mode it was composed in; the machine's decision layer enforces it.
    decisionMode: product.requestedModelSelections ? ('customize' as const) : ('auto' as const),
  }
}
