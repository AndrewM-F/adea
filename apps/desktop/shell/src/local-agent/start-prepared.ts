import type { ApiLeadTurnResponse, ApiLeadTurnStatus } from '@adea-ai/api-client'
import { leadPreparationShort } from '@adea-ai/api-client/lead-turn-observation'

/** The two steps of a turn's drive this needs. */
type PreparedTurnDriver = Readonly<{
  prepare: (intentId: string) => Promise<ApiLeadTurnResponse>
  start: (intentId: string, prepared: ApiLeadTurnStatus) => Promise<ApiLeadTurnResponse>
}>

/**
 * Starts a prepared turn no person confirms. One whose preparation runs out soon, or that the host
 * no longer takes, is prepared again first; the host then said it had not started.
 */
export async function startPreparedTurn(
  driver: PreparedTurnDriver,
  intentId: string,
  prepared: ApiLeadTurnStatus,
  now: () => number
): Promise<ApiLeadTurnResponse> {
  const again = async () => {
    const answer = await driver.prepare(intentId)
    return answer.leadTurn.state === 'prepared' &&
      !answer.machineQueue &&
      !answer.machineRefusal &&
      Date.parse(answer.leadTurn.preparationExpiresAt ?? '') > now()
      ? driver.start(intentId, answer.leadTurn)
      : answer
  }
  if (leadPreparationShort(prepared, now())) return again()
  const started = await driver.start(intentId, prepared)
  return started.machineRefusal === 'PI_LEAD_FUNDING_CONFIRMATION_STALE' ? again() : started
}
