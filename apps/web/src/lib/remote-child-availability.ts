import type { AgentHqApiClient } from '@adea-ai/api-client'

/** A product observation enables presentation only; the host still reauthorizes attachment. */
export async function remoteChildAvailable(
  reader: Pick<AgentHqApiClient, 'getLeadTurnChildTarget'>,
  scope: Readonly<{
    workspaceId: string
    intentId: string
    dispatchId: string
    delegationId: string
  }>
): Promise<boolean> {
  try {
    const response = await reader.getLeadTurnChildTarget(
      scope.workspaceId,
      scope.intentId,
      scope.delegationId
    )
    const owner = response.childRemoteOwner
    const target = response.childTarget
    return Boolean(
      response.leadTurn.availability === 'available' &&
      response.leadTurn.intentId === scope.intentId &&
      response.leadTurn.dispatchId === scope.dispatchId &&
      target.availability === 'available' &&
      target.delegationId === scope.delegationId &&
      owner &&
      owner.permission === 'none' &&
      /^exe_[0-9A-HJKMNP-TV-Z]{26}$/.test(owner.childExecutionId) &&
      /^att_[0-9A-HJKMNP-TV-Z]{26}$/.test(owner.childAttemptId) &&
      /^rtc_[0-9A-HJKMNP-TV-Z]{26}$/.test(owner.runtimeConnectionId) &&
      /^ses_[0-9A-HJKMNP-TV-Z]{26}$/.test(owner.nativeSessionId) &&
      owner.delegationId === scope.delegationId &&
      owner.childExecutionId === target.childExecutionId &&
      owner.childAttemptId === target.childAttemptId &&
      owner.runtimeConnectionId === target.target.runtimeConnectionId &&
      owner.nativeSessionId === target.target.nativeSessionId &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        owner.ownerInstanceId
      )
    )
  } catch {
    return false
  }
}
