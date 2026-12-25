// Two receipts that reuse one idempotency key for different subjects are a conflict the executor
// can read, also when they arrive together and neither sees the other's row.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createTemporaryUserSession } from '../../src/identity'
import {
  grantRetentionDeletionAuthorization,
  recordRetentionCleanupReceipt,
} from '../../src/retention-cleanup'
import { fingerprintOf } from '../../src/runtime-nodes'
import { retentionCleanupReceipts, runtimeNodeKeys, runtimeNodes } from '../../src/schema'
import { createWorkspaceWithOwner } from '../../src/workspaces'
import { waitsOnLock } from '../fixtures/database-waits'

const connectionUrl = process.env.DATABASE_URL

describe.skipIf(!connectionUrl)('one idempotency key for two retention subjects', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  test('the receipt that loses the race is refused as a conflict, not a database error', async () => {
    const db = connection.db
    const { principal: owner } = await createTemporaryUserSession(db, {
      credentialDigest: `receipt-key-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 600_000),
    })
    const { workspace } = await createWorkspaceWithOwner(db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Shared receipt key',
      owner,
    })
    const [node] = await db
      .insert(runtimeNodes)
      .values({
        displayName: 'Executor',
        kind: 'local_device',
        ownerUserId: owner.userId,
        platform: 'darwin',
        softwareVersion: '1.0.0',
        workspaceId: workspace.id,
      })
      .returning()
    const publicKey = `receipt-key-signing-${crypto.randomUUID()}`
    await db.insert(runtimeNodeKeys).values({
      algorithm: 'ed25519',
      fingerprint: fingerprintOf(publicKey),
      keyVersion: 1,
      publicKey,
      role: 'signing',
      runtimeNodeId: node!.id,
      verifiedAt: new Date(),
    })
    const receiptFor = async (subjectId: string) => {
      const authority = await grantRetentionDeletionAuthorization(db, {
        actor: owner,
        category: 'messages',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        subjectId,
        workspaceId: workspace.id,
      })
      return {
        category: 'messages' as const,
        executor: { kind: 'runtime_node' as const, runtimeNodeId: node!.id },
        idempotencyKey: 'one-key',
        receipt: {
          category: 'messages',
          coverage: 'primary',
          // The grant instant itself is inside its window and never ahead of the database clock.
          observedAt: authority.grantedAt,
          operation: 'delete',
          outcome: 'completed',
          requestId: authority.id,
          residualCount: 0,
          subjectId,
        },
        workspaceId: workspace.id,
      }
    }
    const [first, second] = [
      await receiptFor(crypto.randomUUID()),
      await receiptFor(crypto.randomUUID()),
    ]

    let losing: Promise<unknown> | undefined
    await db.transaction(async (held) => {
      expect((await recordRetentionCleanupReceipt(held as never, first)).outcome).toBe('recorded')
      losing = recordRetentionCleanupReceipt(db, second).catch((error: unknown) => error)
      // It has looked for the key, found nothing, and is parked on the uncommitted row.
      expect(await waitsOnLock(db, losing, 'the second receipt')).toBe(true)
    })
    expect(await losing).toMatchObject({ code: 'receipt_conflict' })

    const stored = await db
      .select({ subjectId: retentionCleanupReceipts.subjectId })
      .from(retentionCleanupReceipts)
      .where(eq(retentionCleanupReceipts.workspaceId, workspace.id))
    expect(stored).toEqual([{ subjectId: first.receipt.subjectId }])
  })
})
