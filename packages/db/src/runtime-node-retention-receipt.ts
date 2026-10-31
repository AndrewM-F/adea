import {
  parseRuntimeNodeRetentionReceiptRequest,
  verifyRuntimeNodeRetentionReceipt,
  RUNTIME_NODE_RECEIPT_FUTURE_MS,
  RUNTIME_NODE_RECEIPT_WINDOW_MS,
  type RuntimeNodeScope,
  type RuntimeNodeSignedEnvelope,
} from '@adea-ai/types/runtime-node-retention-receipt'
import { and, eq, isNull, sql } from 'drizzle-orm'

import type { AgentHqDatabase } from './connection'
import { runtimeNodeKeys, runtimeNodes, workspaces } from './schema'
import { recordRuntimeNodeRetentionCleanupReceipt } from './retention-cleanup'
import type { RetentionCategory } from './retention-policy'

export class RuntimeNodeReceiptError extends Error {
  readonly code = 'unavailable' as const

  constructor() {
    super('Runtime node receipt unavailable')
    this.name = 'RuntimeNodeReceiptError'
  }
}

function withinWindow(envelope: RuntimeNodeSignedEnvelope, now: number) {
  const issued = Date.parse(envelope.issuedAt)
  return (
    now < issued + RUNTIME_NODE_RECEIPT_WINDOW_MS && issued <= now + RUNTIME_NODE_RECEIPT_FUTURE_MS
  )
}

async function signingKey(database: AgentHqDatabase, scope: RuntimeNodeScope, keyId: string) {
  const [key] = await database
    .select({ id: runtimeNodeKeys.id, publicKey: runtimeNodeKeys.publicKey })
    .from(runtimeNodeKeys)
    .innerJoin(runtimeNodes, eq(runtimeNodes.id, runtimeNodeKeys.runtimeNodeId))
    .innerJoin(workspaces, eq(workspaces.id, runtimeNodes.workspaceId))
    .where(
      and(
        eq(runtimeNodes.workspaceId, scope.workspaceId),
        eq(runtimeNodes.id, scope.runtimeNodeId),
        eq(runtimeNodes.pairingState, 'paired'),
        isNull(workspaces.deletedAt),
        eq(runtimeNodeKeys.id, keyId),
        eq(runtimeNodeKeys.role, 'signing'),
        eq(runtimeNodeKeys.algorithm, 'ed25519'),
        isNull(runtimeNodeKeys.retiredAt),
        sql`${runtimeNodeKeys.verifiedAt} is not null`
      )
    )
  return key
}

/**
 * Node-authenticated trusted cleanup receipt (#1221). Envelope authentication
 * needs the node's active signing key, the bounded issuance window, and a
 * signature over the body digest. Every envelope failure gives the same
 * `unavailable` answer, so an unknown, unpaired, or revoked node looks like a
 * bad signature. The envelope nonce is the receipt's idempotency key, so a
 * replay of the same body is a replay and a different body under that nonce
 * conflicts.
 */
export async function recordRuntimeNodeRetentionReceipt(
  database: AgentHqDatabase,
  scope: RuntimeNodeScope,
  value: unknown
) {
  const body = parseRuntimeNodeRetentionReceiptRequest(value)
  if (!body || !withinWindow(body.envelope, Date.now())) throw new RuntimeNodeReceiptError()
  const key = await signingKey(database, scope, body.envelope.keyId)
  if (!key || !(await verifyRuntimeNodeRetentionReceipt(scope, body, key.publicKey)))
    throw new RuntimeNodeReceiptError()
  return recordRuntimeNodeRetentionCleanupReceipt(
    database,
    {
      category: body.category as RetentionCategory,
      executor: { kind: 'runtime_node', runtimeNodeId: scope.runtimeNodeId },
      idempotencyKey: body.envelope.nonce,
      receipt: { ...body.receipt, category: body.category },
      workspaceId: scope.workspaceId,
    },
    async (transaction, runtimeNodeId) => {
      if (runtimeNodeId !== scope.runtimeNodeId) throw new RuntimeNodeReceiptError()
      // The subject lock is already held by receipt admission; then lock the
      // workspace, the node and its keys, and re-verify under those locks.
      const [workspace] = await transaction
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(and(eq(workspaces.id, scope.workspaceId), isNull(workspaces.deletedAt)))
        .for('share')
      const [node] = await transaction
        .select()
        .from(runtimeNodes)
        .where(
          and(eq(runtimeNodes.workspaceId, scope.workspaceId), eq(runtimeNodes.id, runtimeNodeId))
        )
        .for('update')
      if (!workspace || !node || node.pairingState !== 'paired') throw new RuntimeNodeReceiptError()
      const keys = await transaction
        .select()
        .from(runtimeNodeKeys)
        .where(eq(runtimeNodeKeys.runtimeNodeId, runtimeNodeId))
        .for('share')
      const admittedKey = keys.find(
        (candidate) =>
          candidate.id === body.envelope.keyId &&
          candidate.role === 'signing' &&
          candidate.algorithm === 'ed25519' &&
          candidate.verifiedAt !== null &&
          candidate.retiredAt === null
      )
      if (
        !admittedKey ||
        !withinWindow(body.envelope, Date.now()) ||
        !(await verifyRuntimeNodeRetentionReceipt(scope, body, admittedKey.publicKey)) ||
        !withinWindow(body.envelope, Date.now())
      )
        throw new RuntimeNodeReceiptError()
      return admittedKey.fingerprint
    }
  )
}
