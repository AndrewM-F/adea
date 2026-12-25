import { canonicalJson } from './control-plane-client'
import { isRecord } from './is-record'

/** Internal, trusted producer port. No route, DB export or credential is added. */
export type LeadInputComponentPort = Readonly<{
  withCurrent<T>(
    controlPlaneWorkspaceId: string,
    intentId: string,
    disclose: (canonicalComponent: string) => Promise<T>
  ): Promise<T | undefined>
}>

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).toSorted().join(',') === keys.toSorted().join(',')
}
const text = (value: unknown) =>
  typeof value === 'string' && value.length > 0 && value.length <= 256
const revision = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0
const digest = (value: unknown) => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)

/** Serialization boundary only. Source access is resolved by the canonical
 * producer; this shape never supplies a grant or full-transcript provenance. */
export async function readLeadInputComponent(
  port: LeadInputComponentPort,
  workspaceId: string,
  intentId: string
): Promise<string | undefined> {
  return port.withCurrent(workspaceId, intentId, async (serialized) => {
    if (serialized.length > 16_384) throw new Error('Lead input provenance unavailable')
    const value: unknown = JSON.parse(serialized)
    if (
      !exact(value, [
        'schemaVersion',
        'producerVersion',
        'policyVersion',
        'completeness',
        'permission',
        'intentId',
        'source',
        'scope',
        'profile',
        'audienceReference',
      ]) ||
      value.schemaVersion !== 'adea-lead-message-input/v1' ||
      value.producerVersion !== 'adea-canonical-lead-message/v1' ||
      value.policyVersion !== 'adea-current-lead-message-access/v1' ||
      value.completeness !== 'message_component_only' ||
      value.permission !== 'none' ||
      value.intentId !== intentId ||
      !text(intentId) ||
      !exact(value.source, ['ref', 'revision', 'contentDigest']) ||
      value.source.revision !== 1 ||
      !digest(value.source.contentDigest) ||
      !exact(value.scope, [
        'workspaceId',
        'controlPlaneWorkspaceId',
        'conversationId',
        'conversationVersion',
        'visibility',
        'audienceDigest',
      ]) ||
      value.scope.controlPlaneWorkspaceId !== workspaceId ||
      !text(workspaceId) ||
      !text(value.scope.workspaceId) ||
      !text(value.scope.conversationId) ||
      !revision(value.scope.conversationVersion) ||
      !['workspace', 'participants'].includes(value.scope.visibility as string) ||
      !digest(value.scope.audienceDigest) ||
      !exact(value.profile, [
        'agentId',
        'controlPlaneAgentId',
        'profileId',
        'profileVersion',
        'profileRevision',
      ]) ||
      !['agentId', 'controlPlaneAgentId', 'profileId', 'profileVersion'].every((key) =>
        text(Reflect.get(value.profile as object, key))
      ) ||
      !revision(value.profile.profileRevision) ||
      !exact(value.audienceReference, ['kind', 'workspaceId', 'intentId', 'messageId']) ||
      value.audienceReference.kind !== 'adea-canonical-lead-message' ||
      value.audienceReference.workspaceId !== value.scope.workspaceId ||
      value.audienceReference.intentId !== intentId ||
      !text(value.audienceReference.messageId) ||
      value.source.ref !== `message:${value.audienceReference.messageId}` ||
      canonicalJson(value) !== serialized
    )
      throw new Error('Lead input provenance unavailable')
    return serialized
  })
}
