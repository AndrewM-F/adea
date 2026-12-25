import type { AgentHqApiClient, ApiLeadTurnStatus } from '@adea-ai/api-client'
import { leadMessageRequestIdFor } from '@adea-ai/api-client/relay-lead'

import { leadRefusalCode } from './lead-turn-state'

/** The longest follow-up the machine takes into a running turn, in characters. */
const FOLLOW_UP_MAX_CHARS = 8192

/**
 * The turn a follow-up typed now can join: one whose lead run is working on its machine. A turn
 * that is still being prepared, waits for an answer or has settled is not one.
 */
function steerableLeadTurn(
  turn: ApiLeadTurnStatus | null | undefined
): (ApiLeadTurnStatus & { dispatchId: string }) | null {
  return turn?.state === 'running' && typeof turn.dispatchId === 'string' && turn.messageId
    ? (turn as ApiLeadTurnStatus & { dispatchId: string })
    : null
}

/** The steer was sent on and its answer never came back, or could not be read. */
const OUTCOME_UNKNOWN: ReadonlySet<string> = new Set([
  'RELAY_UNAVAILABLE',
  'RELAY_RESULT_INVALID',
  'RELAY_OUTCOME_UNKNOWN',
  'RELAY_LEAD_RESPONSE_INVALID',
])

/**
 * Steers a person's follow-up into the running lead turn of their chat (#386), as Pi does with a
 * message typed while it works: the run takes it at its next step, in the chat's own session, and
 * answers both in one reply. Resolves false when the run did not take it, such as when it ended a
 * moment ago or its machine predates follow-ups (`leadMessage`); the message then goes as a turn of
 * its own, which waits behind the running one. The request id comes from the message's own
 * idempotency key, so a retried send steers the same follow-up, and one the machine already took
 * reads as taken rather than going again as a turn of its own. A steer whose answer was lost is asked
 * once more, as the same request: the run may have taken it, and a turn of its own would then answer
 * the message twice.
 */
export async function steerLeadFollowUp(
  client: Pick<AgentHqApiClient, 'messageLeadTurn'>,
  workspaceId: string,
  shown: ApiLeadTurnStatus | null | undefined,
  submission: Readonly<{ bodyText: string; idempotencyKey: string; artifactIds: readonly string[] }>
): Promise<boolean> {
  const turn = steerableLeadTurn(shown)
  const text = submission.bodyText.trim()
  if (!turn) return false
  // Attachments and long messages are only carried by a message's own turn.
  if (!text || text.length > FOLLOW_UP_MAX_CHARS || submission.artifactIds.length) return false
  const request = {
    dispatchId: turn.dispatchId,
    messageId: turn.messageId,
    requestId: await leadMessageRequestIdFor(submission.idempotencyKey),
    text,
  }
  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = await client.messageLeadTurn(workspaceId, request)
      return result.outcome === 'delivered' || result.outcome === 'already_delivered'
    } catch (error) {
      const code = leadRefusalCode(error)
      if (attempt === 0 && code && OUTCOME_UNKNOWN.has(code)) continue
      // The machine already took this very send (a retry after it settled): it is not sent twice.
      return code === 'PI_LEAD_COMMAND_CONFLICT'
    }
  }
}
