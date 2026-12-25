import { externalAgentGroupDeliveryKey, type UserPrincipalRef } from '@adea-ai/types'
import { and, eq, inArray, sql } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import { externalAgentBindings, externalAgentConnections, externalAgentDeliveries } from './schema'
import { addressedAgentTurns, type AddressedAgentTurn } from './schema/addressed-agent-turns'

/**
 * Addressed turns of agents that live with a provider (#388). Such a turn runs no lead turn: the
 * desktop that linked the agent hands the message over and posts the answer, so the turn is live
 * from its claim until that answer, a cancellation, or a refused delivery.
 */

type Store = Pick<AgentHqDatabase | AgentHqTransaction, 'select' | 'update'>

export type ExternalTurnBinding = Readonly<{
  connectionId: string
  /** Whose account the provider's agent runs on: the only person who can ask it. */
  ownerUserId: string
  revoked: boolean
}>

/** The link behind an agent, or null for an agent Adea runs itself. */
export async function externalTurnBinding(
  store: Store,
  agentId: string
): Promise<ExternalTurnBinding | null> {
  const [row] = await store
    .select({
      connectionId: externalAgentConnections.id,
      ownerUserId: externalAgentConnections.userId,
      state: externalAgentConnections.state,
    })
    .from(externalAgentBindings)
    .innerJoin(
      externalAgentConnections,
      eq(externalAgentConnections.id, externalAgentBindings.connectionId)
    )
    .where(eq(externalAgentBindings.agentId, agentId))
    .limit(1)
  return row
    ? {
        connectionId: row.connectionId,
        ownerUserId: row.ownerUserId,
        revoked: row.state === 'revoked',
      }
    : null
}

/** Marks a live claim as handed to the owner's desktop; a turn that already ended is left alone. */
export async function admitExternalTurn(
  store: Store,
  workspaceId: string,
  turnId: string
): Promise<void> {
  await store
    .update(addressedAgentTurns)
    .set({ state: 'dispatching' })
    .where(
      and(
        eq(addressedAgentTurns.id, turnId),
        eq(addressedAgentTurns.workspaceId, workspaceId),
        eq(addressedAgentTurns.state, 'claimed')
      )
    )
}

/** Turns of agents Adea runs itself: what a newer message by the same person may supersede. */
export const notExternalTurn = sql`not exists (
  select 1 from app.external_agent_bindings as external_binding
  where external_binding.agent_id = ${addressedAgentTurns.agentId}
)`

/** What became of the message handed to a provider, as the turn's readers see it. */
export type ExternalTurnDelivery = Readonly<{
  delivery: 'queued' | 'sent' | 'failed' | 'answered' | 'cancelled'
  failureCode: string | null
  late: boolean
}>

/** The provider delivery of each external turn, by turn id; turns Adea runs itself are absent. */
export async function externalTurnDeliveries(
  store: Store,
  turns: readonly AddressedAgentTurn[]
): Promise<ReadonlyMap<string, ExternalTurnDelivery>> {
  // An agent Adea runs has a lead intent once dispatched: only the rest can be external.
  const possible = turns.filter((turn) => turn.intentId === null)
  if (possible.length === 0) return new Map()
  const bindings = await store
    .select({
      agentId: externalAgentBindings.agentId,
      connectionId: externalAgentBindings.connectionId,
    })
    .from(externalAgentBindings)
    .where(
      inArray(externalAgentBindings.agentId, [...new Set(possible.map((turn) => turn.agentId))])
    )
  if (bindings.length === 0) return new Map()
  const connections = new Map(bindings.map((entry) => [entry.agentId, entry.connectionId]))
  const external = possible.filter((turn) => connections.has(turn.agentId))
  const rows = await store
    .select({
      answerDueAt: externalAgentDeliveries.answerDueAt,
      connectionId: externalAgentDeliveries.connectionId,
      deliveryKey: externalAgentDeliveries.deliveryKey,
      failureCode: externalAgentDeliveries.failureCode,
      state: externalAgentDeliveries.state,
    })
    .from(externalAgentDeliveries)
    .where(
      and(
        inArray(externalAgentDeliveries.connectionId, [...new Set(connections.values())]),
        inArray(
          externalAgentDeliveries.deliveryKey,
          external.map((turn) => externalAgentGroupDeliveryKey(turn.triggerMessageId, turn.agentId))
        )
      )
    )
  const byKey = new Map(rows.map((row) => [`${row.connectionId}:${row.deliveryKey}`, row]))
  return new Map(
    external.map((turn) => {
      const row = byKey.get(
        `${connections.get(turn.agentId)}:${externalAgentGroupDeliveryKey(turn.triggerMessageId, turn.agentId)}`
      )
      const answered = turn.state === 'responded'
      return [
        turn.id,
        {
          // The relay marks a delivery answered when the reply reaches it; the group has the answer
          // only once it is posted there.
          delivery: answered
            ? 'answered'
            : !row
              ? 'queued'
              : row.state === 'answered'
                ? 'sent'
                : row.state,
          failureCode: !answered && row?.state === 'failed' ? row.failureCode : null,
          late: answered && row !== undefined && turn.updatedAt > row.answerDueAt,
        },
      ] as const
    })
  )
}

/** Whether this person may ask the agent: anyone for one Adea runs, only its owner otherwise. */
export function externalTurnRefusal(
  binding: ExternalTurnBinding | null,
  principal: UserPrincipalRef
): 'turn_external_not_owner' | 'turn_agent_revoked' | null {
  if (!binding) return null
  if (binding.ownerUserId !== principal.userId) return 'turn_external_not_owner'
  return binding.revoked ? 'turn_agent_revoked' : null
}
