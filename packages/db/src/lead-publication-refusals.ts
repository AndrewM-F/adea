import { and, eq, inArray } from 'drizzle-orm'
import type { UserPrincipalRef } from '@adea-ai/types'
import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import {
  readDirectLeadTurnAtOnce,
  withAuthorizedLeadTurn,
  withHistoricalLeadTurn,
} from './lead-turns'
import { leadTurnRuntime } from './schema/lead-turn-runtime'
import { leadPublicationRefusals } from './schema/lead-publication-refusals'
import { leadChildPublications } from './schema/lead-child-publications'

import {
  publicationRefusalBindingMatches,
  type RetainedPublicationRefusal,
} from './lead-publication-refusal-binding'

/** Trusted boundary: caller supplies cryptographically attested evidence, not browser claims.
 * Called after the failed publication transaction has unwound. Authority and runtime binding
 * are independently reloaded under the canonical channel/intent locks before persistence.
 */
export function retainLeadPublicationRefusal(
  database: AgentHqDatabase,
  workspaceId: string,
  intentId: string,
  reader: UserPrincipalRef,
  input: {
    deviceId: string
    delegationId?: string
    refusal: RetainedPublicationRefusal
    evidence: { result: Record<string, unknown>; plaintext: string }
  }
) {
  return withAuthorizedLeadTurn(
    database,
    workspaceId,
    intentId,
    reader,
    false,
    (outerTx, actorIntent) =>
      withAuthorizedLeadTurn(
        outerTx,
        workspaceId,
        intentId,
        { kind: 'user', userId: actorIntent.actorUserId },
        true,
        async (tx, intent, _message, controlPlaneWorkspaceId) => {
          const [runtime] = await tx
            .select()
            .from(leadTurnRuntime)
            .where(eq(leadTurnRuntime.intentId, intent.id))
            .for('update')
          if (
            !runtime?.dispatchId ||
            runtime.runtimeNodeRefId !== input.deviceId ||
            !publicationRefusalBindingMatches(input.refusal, {
              workspaceId: controlPlaneWorkspaceId,
              dispatchId: runtime.dispatchId,
              preparationRef: runtime.preparationRef,
              delegationId: input.delegationId,
            })
          )
            throw new Error('PUBLICATION_REFUSAL_BINDING_MISMATCH')
          if (!input.delegationId && runtime.publishedMessageId)
            throw new Error('PUBLICATION_REFUSAL_CONFLICT')
          if (input.delegationId) {
            const [published] = await tx
              .select({ id: leadChildPublications.intentId })
              .from(leadChildPublications)
              .where(
                and(
                  eq(leadChildPublications.intentId, intentId),
                  eq(leadChildPublications.delegationId, input.delegationId)
                )
              )
            if (published) throw new Error('PUBLICATION_REFUSAL_CONFLICT')
          }
          const subject = input.delegationId ?? 'lead'
          const [existing] = await tx
            .select()
            .from(leadPublicationRefusals)
            .where(
              and(
                eq(leadPublicationRefusals.intentId, intentId),
                eq(leadPublicationRefusals.subject, subject)
              )
            )
          if (existing) {
            if (
              existing.refusalId !== input.refusal.refusalId ||
              existing.reasonCode !== input.refusal.reasonCode ||
              existing.deviceId !== input.deviceId
            )
              throw new Error('PUBLICATION_REFUSAL_CONFLICT')
            return
          }
          await tx.insert(leadPublicationRefusals).values({
            intentId,
            subject,
            dispatchId: runtime.dispatchId,
            preparationRef: runtime.preparationRef,
            deviceId: input.deviceId,
            ...input.refusal,
            evidence: input.evidence,
          })
        },
        { admittedRun: true }
      ),
    { admittedRun: true }
  )
}

export async function readLeadPublicationRefusals(
  database: AgentHqDatabase,
  workspaceId: string,
  intentId: string,
  reader: UserPrincipalRef
) {
  const direct = await readDirectLeadTurnAtOnce(database, workspaceId, intentId, reader)
  if (direct && !direct.refused) return []
  return withHistoricalLeadTurn(
    database,
    workspaceId,
    intentId,
    reader,
    'read',
    async (tx) => (await retainedLeadPublicationRefusals(tx, [intentId])).get(intentId) ?? []
  )
}

const refusalColumns = {
  intentId: leadPublicationRefusals.intentId,
  subject: leadPublicationRefusals.subject,
  code: leadPublicationRefusals.code,
  reasonCode: leadPublicationRefusals.reasonCode,
  refusalId: leadPublicationRefusals.refusalId,
  refusedAt: leadPublicationRefusals.refusedAt,
}

/**
 * The retained refusals of turns the caller has already proven readable in `tx`, by intent, in one
 * read. Only a reader that holds that proof (`readLeadPublicationRefusals`, or the set form of the
 * recent-turns read) may call it: it authorizes nothing itself.
 */
export async function retainedLeadPublicationRefusals(
  tx: AgentHqTransaction,
  intentIds: readonly string[]
) {
  const byIntent = new Map<
    string,
    Array<{
      subject: string
      code: RetainedPublicationRefusal['code']
      reasonCode: string
      refusalId: string
      refusedAt?: string
    }>
  >()
  if (intentIds.length === 0) return byIntent
  const rows = await tx
    .select(refusalColumns)
    .from(leadPublicationRefusals)
    .where(
      intentIds.length === 1
        ? eq(leadPublicationRefusals.intentId, intentIds[0]!)
        : inArray(leadPublicationRefusals.intentId, [...intentIds])
    )
  for (const row of rows) {
    const list = byIntent.get(row.intentId) ?? []
    list.push({
      subject: row.subject,
      code: row.code as RetainedPublicationRefusal['code'],
      reasonCode: row.reasonCode,
      refusalId: row.refusalId,
      ...(row.refusedAt ? { refusedAt: row.refusedAt } : {}),
    })
    byIntent.set(row.intentId, list)
  }
  return byIntent
}
