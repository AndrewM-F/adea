import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { managementInputDigest } from '@adea-ai/types/management'
import { createLeadManagementHandler } from '../../../../apps/web/src/server/lead-management-route'
import { createLeadManagementServiceVerifier } from '../../../../apps/web/src/server/lead-management-service-auth'
import { managementAuthorityDecision } from '../../../../apps/web/test/helpers/management-authority'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createTemporaryUserSession } from '../../src/identity'
import {
  claimManagementAuthorityDecision,
  completeManagementAuthorityDecision,
} from '../../src/management-authority-consumption'
import { managementAuthorityConsumptions } from '../../src/schema'
import { createWorkspaceWithOwner } from '../../src/workspaces'

const connectionUrl = process.env.DATABASE_URL
const now = Date.parse('2026-10-09T12:00:00.000Z')
const actor = '0f3a2e1c-0000-4000-8000-0000000000bb'
const target = '0f3a2e1c-0000-4000-8000-000000000002'
const canonicalRequest = {
  attemptId: 'att_fixture',
  executionId: 'exe_fixture',
  toolCallId: 'tlc_fixture',
}
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

describe.skipIf(!connectionUrl)('management handler with durable consumption', () => {
  let first: DatabaseConnection
  let second: DatabaseConnection
  let workspaceId: string
  beforeAll(async () => {
    first = createDatabase(connectionUrl!)
    second = createDatabase(connectionUrl!)
    const temporary = await createTemporaryUserSession(first.db, {
      credentialDigest: `digest-${randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const result = await createWorkspaceWithOwner(first.db, {
      idempotencyKey: `management-${randomUUID()}`,
      name: 'Management handler fixture',
      owner: temporary.principal,
    })
    workspaceId = result.workspace.id
  })
  afterAll(async () => {
    await first.close()
    await second.close()
  })

  test('signed delivery, restart replay, revocation and interrupted claim retain no bearer', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
    const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
    const issuer = 'https://cp-fixture.invalid',
      keyId = 'test-key',
      principalId = 'svc_test'
    const verify = createLeadManagementServiceVerifier(
      {
        PI_LEAD_MANAGEMENT_TRUST: JSON.stringify({
          issuer,
          keyId,
          principalId,
          publicJwk,
          revokedCredentialIds: [],
          workspaceIds: [workspaceId],
        }),
      },
      () => now
    )
    const input = { name: 'Renamed' }
    const make = async (decisionId: string) => {
      const decision = await managementAuthorityDecision({
        operation: 'project.update',
        input,
        targetId: target,
        workspaceId,
        decisionId,
        now,
        principal: { kind: 'user', userId: actor },
      })
      const claims = {
        actionDigest: decision.binding.actionDigest,
        actorUserId: actor,
        approvalAudienceRef: decision.approval.audienceRef,
        approvalExpiresAt: decision.approval.expiresAt,
        approvalInteractionId: decision.approval.interactionId,
        audience: 'adea-lead-management',
        audienceRef: decision.audienceRef,
        authorityRevision: decision.authorityRevision,
        canonicalRequestDigest: await managementInputDigest(canonicalRequest),
        credentialId: 'synthetic-credential',
        credentialKind: 'service',
        decision: 'allowed',
        decisionId,
        expiresAt: decision.expiresAt,
        inputDigest: decision.binding.inputDigest,
        intentId: decision.intentId,
        issuedAt: decision.issuedAt,
        issuer,
        keyId,
        leadAgentId: decision.leadAgentId,
        operation: decision.binding.operation,
        planRef: decision.planRef,
        planRevision: decision.planRevision,
        principalId,
        projectIds: [],
        scopes: ['management:execute'],
        targetDigest: decision.binding.targetDigest,
        targetId: target,
        workspaceIds: [workspaceId],
      }
      const signed = `${encode({ alg: 'EdDSA', kid: keyId, typ: 'JWT' })}.${encode(claims)}`
      const signature = await crypto.subtle.sign(
        'Ed25519',
        pair.privateKey,
        new TextEncoder().encode(signed)
      )
      const token = `${signed}.${Buffer.from(signature).toString('base64url')}`
      const request = () =>
        new Request('https://fixture.invalid/api/internal/pi-durable/management', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            schemaVersion: 'adea-management-call/v1',
            operation: 'project.update',
            workspaceId,
            targetId: target,
            input,
            canonicalRequest,
          }),
        })
      return { decision, request, token }
    }
    let effects = 0,
      claims = 0,
      revoked = false
    const handler = (connection: DatabaseConnection) =>
      createLeadManagementHandler({
        verify,
        now: () => now,
        assertCurrent: async () => {
          if (revoked) throw new Error('revoked')
        },
        claim: async (decision) => {
          claims++
          return claimManagementAuthorityDecision(connection.db, {
            ...decision.binding,
            decisionId: decision.decisionId,
            authorityRef: decision.authorityRef,
            authorityRevision: decision.authorityRevision,
          })
        },
        complete: (decision, completion) =>
          completeManagementAuthorityDecision(connection.db, decision.decisionId, completion),
        operationsFor: () =>
          ({
            projectUpdate: async () => {
              effects++
              return { ok: true, operation: 'project.update', value: { id: target } }
            },
          }) as never,
      })
    const initial = await make(`decision-${randomUUID()}`)
    expect((await handler(first)(initial.request())).status).toBe(200)
    expect(effects).toBe(1)
    const restarted = createDatabase(connectionUrl!)
    try {
      const replay = await handler(restarted)(initial.request())
      expect(replay.status).toBe(403)
      expect(await replay.json()).toMatchObject({ reason: 'authority_replay' })
    } finally {
      await restarted.close()
    }
    expect(effects).toBe(1)
    const beforeRevoked = claims
    revoked = true
    const denied = await make(`decision-${randomUUID()}`)
    const refusal = await handler(second)(denied.request())
    expect(refusal.status).toBe(403)
    expect(await refusal.json()).toMatchObject({ reason: 'authority_unavailable' })
    expect(claims).toBe(beforeRevoked)
    expect(effects).toBe(1)
    revoked = false
    const interrupted = await make(`decision-${randomUUID()}`)
    const verified = await verify(interrupted.request())
    expect(verified).not.toBeNull()
    const d = verified!.decision
    expect(
      await claimManagementAuthorityDecision(first.db, {
        ...d.binding,
        decisionId: d.decisionId,
        authorityRef: d.authorityRef,
        authorityRevision: d.authorityRevision,
      })
    ).toEqual({ state: 'claimed' })
    const recovery = await handler(second)(interrupted.request())
    expect(recovery.status).toBe(403)
    expect(await recovery.json()).toMatchObject({ reason: 'authority_recovery_required' })
    expect(effects).toBe(1)
    const rows = await first.db
      .select()
      .from(managementAuthorityConsumptions)
      .where(eq(managementAuthorityConsumptions.workspaceId, workspaceId))
    expect(rows).toHaveLength(2)
    expect(JSON.stringify(rows)).not.toContain(initial.token)
    expect(JSON.stringify(rows)).not.toContain(interrupted.token)
    expect(rows.map((row) => row.state).toSorted()).toEqual(['claimed', 'succeeded'])
  })
})
