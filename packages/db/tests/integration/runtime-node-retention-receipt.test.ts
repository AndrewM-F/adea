import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import {
  runtimeNodeRetentionReceiptMessage,
  RUNTIME_NODE_RECEIPT_WINDOW_MS,
} from '@adea-ai/types/runtime-node-retention-receipt'

import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createTemporaryUserSession } from '../../src/identity'
import { grantRetentionDeletionAuthorization } from '../../src/retention-cleanup'
import { recordRuntimeNodeRetentionReceipt } from '../../src/runtime-node-retention-receipt'
import {
  createRuntimeNodeChallenge,
  registerRuntimeNode,
  rotateRuntimeNodeKeys,
} from '../../src/runtime-nodes'
import { retentionCleanupReceipts } from '../../src/schema'
import { createWorkspaceWithOwner } from '../../src/workspaces'

const publicKey = async (key: CryptoKey) =>
  Buffer.from(await crypto.subtle.exportKey('raw', key)).toString('base64url')
const randomKey = () =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')

describe.skipIf(!process.env.DATABASE_URL)('node-signed retention cleanup receipts', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(process.env.DATABASE_URL!)
  })
  afterAll(() => connection.close())

  async function fixture() {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 300_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Receipt fixture',
      owner: owner.principal,
    })
    const signing = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])
    const challenge = await createRuntimeNodeChallenge(connection.db, {
      createdByUserId: owner.principal.userId,
      kind: 'local_device',
      nonce: crypto.randomUUID(),
      purpose: 'pair',
      workspaceId: workspace.id,
    })
    const node = await registerRuntimeNode(connection.db, {
      challengeId: challenge.challengeId,
      displayName: 'Host',
      keys: [
        { algorithm: 'ed25519', role: 'signing', publicKey: await publicKey(signing.publicKey) },
        { algorithm: 'x25519', role: 'command_encryption', publicKey: randomKey() },
      ],
      kind: 'local_device',
      ownerUserId: owner.principal.userId,
      platform: 'fixture',
      softwareVersion: '1.0.0',
      workspaceId: workspace.id,
    })
    const scope = { workspaceId: workspace.id, runtimeNodeId: node.id }
    return { owner, workspace, node, signing, scope }
  }

  async function retentionReceiptFixture(
    f: Awaited<ReturnType<typeof fixture>>,
    subjectId = `retention-${crypto.randomUUID()}`
  ) {
    const authorization = await grantRetentionDeletionAuthorization(connection.db, {
      actor: f.owner.principal,
      category: 'messages',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      subjectId,
      workspaceId: f.workspace.id,
    })
    return { authorization, subjectId }
  }

  async function signedRetentionReceipt(
    f: Awaited<ReturnType<typeof fixture>>,
    receipt: Awaited<ReturnType<typeof retentionReceiptFixture>>,
    issuedAt = new Date().toISOString()
  ) {
    const body = {
      category: 'messages',
      envelope: {
        version: 1 as const,
        keyId: f.node.keys.find((key) => key.role === 'signing')!.keyId,
        nonce: crypto.randomUUID(),
        issuedAt,
        signature: '',
      },
      receipt: {
        coverage: 'primary',
        observedAt: new Date().toISOString(),
        operation: 'delete',
        outcome: 'completed',
        requestId: receipt.authorization.id,
        residualCount: 0,
        subjectId: receipt.subjectId,
      },
    }
    const signature = Buffer.from(
      await crypto.subtle.sign(
        'Ed25519',
        f.signing.privateKey,
        new TextEncoder().encode(await runtimeNodeRetentionReceiptMessage(f.scope, body))
      )
    ).toString('base64url')
    return { ...body, envelope: { ...body.envelope, signature } }
  }

  async function holdRetentionSubjectLock(
    f: Awaited<ReturnType<typeof fixture>>,
    subjectId: string
  ) {
    let announce!: (pid: number) => void
    let release!: () => void
    const acquired = new Promise<number>((resolve) => (announce = resolve))
    const released = new Promise<void>((resolve) => (release = resolve))
    const holder = connection.db.transaction(async (transaction) => {
      await transaction.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`retention:${f.workspace.id}:messages:${subjectId}`}, 0))`
      )
      const [row] = await transaction.execute(sql`select pg_backend_pid() as pid`)
      announce(Number((row as { pid?: unknown } | undefined)?.pid))
      await released
    })
    const pid = await acquired
    return { holder, pid, release }
  }

  async function waitForBlockedSubjectAdmission(holderPid: number) {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const [row] = await connection.db.execute(
        sql`select count(*)::int as n from pg_stat_activity as waiter
          where waiter.wait_event = 'advisory'
            and waiter.pid <> ${holderPid}
            and ${holderPid}::int = any(pg_blocking_pids(waiter.pid))`
      )
      if (Number((row as { n?: unknown } | undefined)?.n) > 0) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error(`receipt admission did not wait behind subject lock ${holderPid}`)
  }

  test('a valid current-key receipt is recorded with the fingerprint that verified it', async () => {
    const f = await fixture()
    const receipt = await retentionReceiptFixture(f)
    const request = await signedRetentionReceipt(f, receipt)
    const admitted = await recordRuntimeNodeRetentionReceipt(connection.db, f.scope, request)
    expect(admitted.outcome).toBe('recorded')
    expect(admitted.receipt.executorSigningFingerprint).toBe(
      f.node.keys.find((key) => key.role === 'signing')!.fingerprint
    )
  })

  test('a receipt waiting behind the subject lock is rejected if its signing key rotates', async () => {
    const f = await fixture()
    const receipt = await retentionReceiptFixture(f)
    const request = await signedRetentionReceipt(f, receipt)
    const lock = await holdRetentionSubjectLock(f, receipt.subjectId)
    const pending = recordRuntimeNodeRetentionReceipt(connection.db, f.scope, request)
    try {
      await waitForBlockedSubjectAdmission(lock.pid)
      const replacementSigning = await crypto.subtle.generateKey('Ed25519', false, [
        'sign',
        'verify',
      ])
      const challenge = await createRuntimeNodeChallenge(connection.db, {
        createdByUserId: f.owner.principal.userId,
        kind: 'local_device',
        nonce: crypto.randomUUID(),
        purpose: 'rotate',
        workspaceId: f.workspace.id,
        runtimeNodeId: f.node.id,
      })
      await rotateRuntimeNodeKeys(connection.db, {
        approvedByFingerprint: f.node.keys.find((key) => key.role === 'signing')!.fingerprint,
        challengeId: challenge.challengeId,
        ownerUserId: f.owner.principal.userId,
        runtimeNodeId: f.node.id,
        workspaceId: f.workspace.id,
        keys: [
          {
            algorithm: 'ed25519',
            role: 'signing',
            publicKey: await publicKey(replacementSigning.publicKey),
          },
          {
            algorithm: 'x25519',
            role: 'command_encryption',
            publicKey: f.node.keys.find((key) => key.role === 'command_encryption')!.publicKey,
          },
        ],
      })
    } finally {
      lock.release()
      await lock.holder
    }
    await expect(pending).rejects.toMatchObject({ code: 'unavailable' })
    const stored = await connection.db
      .select()
      .from(retentionCleanupReceipts)
      .where(eq(retentionCleanupReceipts.idempotencyKey, request.envelope.nonce))
    expect(stored).toEqual([])
  })

  test('a receipt that expires while waiting for the subject lock is refused at admission', async () => {
    const f = await fixture()
    const receipt = await retentionReceiptFixture(f)
    const issuedAt = new Date(Date.now() - RUNTIME_NODE_RECEIPT_WINDOW_MS + 1_500).toISOString()
    const request = await signedRetentionReceipt(f, receipt, issuedAt)
    const lock = await holdRetentionSubjectLock(f, receipt.subjectId)
    // Settled into a value at once, so the refusal is never an unhandled rejection.
    const outcome = recordRuntimeNodeRetentionReceipt(connection.db, f.scope, request).then(
      () => 'recorded',
      (error: unknown) => error
    )
    try {
      await waitForBlockedSubjectAdmission(lock.pid)
      // The window is judged by the host clock: move it to the moment the receipt expires.
      setSystemTime(new Date(Date.parse(issuedAt) + RUNTIME_NODE_RECEIPT_WINDOW_MS))
      lock.release()
      expect(await outcome).toMatchObject({ code: 'unavailable' })
    } finally {
      setSystemTime()
      lock.release()
      await lock.holder
    }
    const stored = await connection.db
      .select()
      .from(retentionCleanupReceipts)
      .where(eq(retentionCleanupReceipts.idempotencyKey, request.envelope.nonce))
    expect(stored).toEqual([])
  })
})
