import { and, eq, sql } from 'drizzle-orm'

import type { AgentHqTransaction } from './connection'
import { addressedAgentTurns } from './schema/addressed-agent-turns'

/**
 * Binds the Agent's published answer to the addressed turn that dispatched its lead-turn intent
 * (M15.02, adea-ai/adea#1179), inside the publication transaction that holds the intent's canonical locks.
 * The claim row is the one slot per (message, Agent, revision), so a replayed publication converges on the
 * same response. Live claims (`claimed`, `dispatching`) move, and so does one a newer human message
 * superseded after its run had finished: it was answered after all. A turn its addresser cancelled keeps
 * that state, and its late answer is withheld before this runs (`publishLeadTurnResult`). The claim is matched by the intent bound at dispatch, never by Agent or channel alone.
 */
export async function bindAddressedTurnResponse(
  transaction: AgentHqTransaction,
  workspaceId: string,
  intentId: string,
  responseMessageId: string
): Promise<void> {
  await transaction
    .update(addressedAgentTurns)
    .set({ responseMessageId, state: 'responded' })
    .where(
      and(
        eq(addressedAgentTurns.workspaceId, workspaceId),
        eq(addressedAgentTurns.intentId, intentId),
        sql`${addressedAgentTurns.state} in ('claimed', 'dispatching', 'superseded')`
      )
    )
}
