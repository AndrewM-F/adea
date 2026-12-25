import type { ApiLeadTurnStatus } from '@adea-ai/api-client'

import type { WorkerResult } from './connector'

/**
 * What a chat-app message reads as while the host has not started its turn, or undefined when the
 * turn's own state decides. Once the turn's intent has run out (`lapsed`) the host refuses it for
 * good, whatever is fixed since, so it gives way and the messages after it are answered.
 */
export function unstartedMessagingTurn(
  status: ApiLeadTurnStatus,
  options: Readonly<{
    lapsed: boolean
    /** The last refusal the turn recorded before this check was that no model was ready. */
    modelNeeded: boolean
  }>
): WorkerResult | undefined {
  const waiting = status.state === 'blocked' || (status.state === 'prepared' && !status.dispatchId)
  const modelNeeded = options.modelNeeded || status.reasonCode === 'MODEL_NOT_READY'
  if (options.lapsed && waiting && status.availability === 'unavailable')
    return modelNeeded ? { state: 'model_needed', expired: true } : { state: 'expired' }
  if (status.availability !== 'unavailable') return undefined
  return status.reasonCode === 'MODEL_NOT_READY'
    ? { state: 'model_needed', expired: false }
    : { state: 'offline' }
}
