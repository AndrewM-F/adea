import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import {
  addWorkspaceMembership,
  channels,
  createDatabase,
  createGroupChannelWithGrants,
  createTemporaryUserSession,
  createWorkspaceWithOwner,
  ensureWorkspaceLead,
  groupCreationCandidatesFromGrants,
  markLeadTurnDispatchPending,
  observeLeadTurnRuntime,
  postGroupChannelMessage,
  prepareLeadTurnRuntime,
  revokeGroupGrant,
  setGroupChannelParticipantsWithGrants,
  workspaces,
  type DatabaseConnection,
} from '@adea-ai/db'
import type { UserPrincipalRef } from '@adea-ai/types'
import { createLeadTurnProduct } from '../../src/server/lead-turn-product'
import type { LeadRuntimeAdapter } from '../../src/server/lead-turn-runtime'
import { sealedMessage } from '../fixtures/sealed-body'

// Agent view's Threads for a group conversation (adea-ai/adea#1825): the product behind
// `GET …/channels/:id/lead-turns` (getChannelLeadTurns) and the lead-turn children read
// (getLeadTurnChildren) take a group channel through to the database read rule unchanged, so a
// granted member sees the group's turns and child jobs, and nobody else does.

const url = process.env.DATABASE_URL
const ISSUED = '2026-10-01T00:00:00.000Z'
const NOW = '2026-10-08T12:00:00.000Z'
const opaque = (prefix: string, digit: string) => `${prefix}_${digit.repeat(26)}`

const audience = (channelId: string, participant: UserPrincipalRef, grantId: string) => ({
  expiresAt: null,
  grantId,
  groupId: channelId,
  issuedAt: ISSUED,
  participant,
  revision: 1,
  revokedAt: null,
})

describe.skipIf(!url)('group conversation threads through the lead-turn product', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(url!)
  })
  afterAll(() => connection.close())

  const user = async () =>
    (
      await createTemporaryUserSession(connection.db, {
        credentialDigest: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      })
    ).principal

  async function fixture() {
    const owner = await user()
    const member = await user()
    const outsider = await user()
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      name: 'Group threads',
      owner,
      idempotencyKey: crypto.randomUUID(),
    })
    await addWorkspaceMembership(connection.db, workspace.id, member, 'member')
    await addWorkspaceMembership(connection.db, workspace.id, outsider, 'member')
    const lead = await ensureWorkspaceLead(connection.db, workspace.id, owner)
    const channelId = crypto.randomUUID()
    const enlistment = {
      agent: { agentId: lead.id, workspaceId: workspace.id },
      expiresAt: null,
      grantId: 'gra_lead',
      groupId: channelId,
      issuedAt: ISSUED,
      revision: 1,
      revokedAt: null,
    }
    await createGroupChannelWithGrants(connection.db, workspace.id, owner, {
      candidates: groupCreationCandidatesFromGrants(workspace.id, {
        audienceGrants: [
          audience(channelId, owner, 'gra_owner'),
          audience(channelId, member, 'gra_member'),
        ],
        enlistmentGrants: [enlistment],
      }),
      channelId,
      idempotencyKey: crypto.randomUUID(),
      now: NOW,
      title: 'Group',
    })
    const posted = await postGroupChannelMessage(
      connection.db,
      workspace.id,
      channelId,
      owner,
      owner,
      {
        lead: { ...sealedMessage('Start child', 'prompt'), idempotencyKey: crypto.randomUUID() },
        mode: 'lead',
      },
      { now: NOW }
    )
    const intentId = posted.leadTurn.intentId
    const [canonical] = await connection.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspace.id))
    const token = crypto
      .randomUUID()
      .replaceAll('-', '')
      .slice(0, 26)
      .toUpperCase()
      .replace(/[ILOU]/g, '0')
    const pin = {
      workspaceId: canonical!.controlPlaneWorkspaceId,
      intentId,
      executionId: `exe_${token}`,
      attemptId: `att_${token}`,
      selectionRef: `msel_${'a'.repeat(32)}`,
      selectionRevision: 1,
      preparationRef: `prep_${'b'.repeat(32)}`,
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    }
    const binding = {
      schemaVersion: 'pi-lead-dispatch/v1' as const,
      intentId,
      dispatchId: `dispatch_${crypto.randomUUID().replaceAll('-', '')}`,
      executionId: pin.executionId,
      attemptId: pin.attemptId,
      runtimeSessionId: `ses_${token}`,
    }
    await prepareLeadTurnRuntime(connection.db, workspace.id, intentId, owner, pin)
    await markLeadTurnDispatchPending(connection.db, workspace.id, intentId, owner, pin)
    await observeLeadTurnRuntime(connection.db, workspace.id, intentId, owner, {
      ...binding,
      state: 'running',
      observedAt: new Date().toISOString(),
    })
    const adapter = {
      async children() {
        return {
          ...binding,
          children: [
            {
              delegationId: opaque('dlg', '1'),
              childExecutionId: opaque('exe', '2'),
              childAttemptId: opaque('att', '2'),
              role: 'researcher',
              state: 'running',
              awaitingInput: false,
              stopRequested: false,
              acceptedAt: '2026-10-20T00:00:00.000Z',
              updatedAt: '2026-10-20T00:01:00.000Z',
              revision: 1,
            },
          ],
          totalChildren: 1,
          complete: true,
        }
      },
    } as unknown as LeadRuntimeAdapter
    const product = createLeadTurnProduct(connection.db, { adapter })
    const join = async (latecomer: UserPrincipalRef) => {
      await addWorkspaceMembership(connection.db, workspace.id, latecomer, 'member')
      const [channel] = await connection.db
        .select({ version: channels.version })
        .from(channels)
        .where(eq(channels.id, channelId))
      await setGroupChannelParticipantsWithGrants(connection.db, workspace.id, channelId, owner, {
        candidates: groupCreationCandidatesFromGrants(workspace.id, {
          audienceGrants: [
            audience(channelId, owner, 'gra_owner'),
            audience(channelId, member, 'gra_member'),
            audience(channelId, latecomer, 'gra_late'),
          ],
          enlistmentGrants: [enlistment],
        }),
        expectedVersion: channel!.version,
        now: NOW,
      })
    }
    return { channelId, intentId, join, member, outsider, owner, product, workspace }
  }

  test('a granted member lists the group turn and reads its child jobs', async () => {
    const f = await fixture()
    for (const who of [f.owner, f.member]) {
      const recent = await f.product.recent(f.workspace.id, f.channelId, who.userId, 20)
      expect(recent.map((turn) => turn?.intentId)).toEqual([f.intentId])
      const children = await f.product.children({
        workspaceId: f.workspace.id,
        intentId: f.intentId,
        userId: who.userId,
      })
      expect(children.childObservations).toMatchObject({
        availability: 'available',
        totalChildren: 1,
        children: [{ role: 'researcher', state: 'running' }],
      })
    }
  })

  test('an outsider, a revoked member and a latecomer before any post-join turn read nothing', async () => {
    const f = await fixture()
    const scope = (who: UserPrincipalRef) => ({
      workspaceId: f.workspace.id,
      intentId: f.intentId,
      userId: who.userId,
    })
    await expect(
      f.product.recent(f.workspace.id, f.channelId, f.outsider.userId, 20)
    ).rejects.toThrow('Lead turn unavailable')
    await expect(f.product.children(scope(f.outsider))).rejects.toThrow('Lead turn unavailable')

    const latecomer = await user()
    await f.join(latecomer)
    expect(await f.product.recent(f.workspace.id, f.channelId, latecomer.userId, 20)).toEqual([])
    await expect(f.product.children(scope(latecomer))).rejects.toThrow('Lead turn unavailable')

    await revokeGroupGrant(connection.db, f.workspace.id, f.channelId, f.owner, {
      grantId: 'gra_member',
      kind: 'audience',
      revokedAt: NOW,
    })
    await expect(
      f.product.recent(f.workspace.id, f.channelId, f.member.userId, 20)
    ).rejects.toThrow('Lead turn unavailable')
    await expect(f.product.children(scope(f.member))).rejects.toThrow('Lead turn unavailable')
    // The positive control on the same turn, after every refusal.
    expect((await f.product.children(scope(f.owner))).childObservations.availability).toBe(
      'available'
    )
  })
})
