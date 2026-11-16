import { afterAll, beforeAll, describe, expect, test as bunTest } from 'bun:test'
import type { UserPrincipalRef } from '@adea-ai/types'
import { eq } from 'drizzle-orm'

import { createAgent } from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import {
  createGroupChannelWithGrants,
  groupCreationCandidatesFromGrants,
  postGroupChannelMessage,
} from '../../src/group-channels'
import { addressGroupTurn, readGroupAddressRequest } from '../../src/group-turn-product'
import { createTemporaryUserSession } from '../../src/identity'
import { resolveLeadTurnAuthority } from '../../src/lead-turn-runtime'
import * as schema from '../../src/schema'
import { createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody, sealedPrompt } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL
const test = (name: string, fn: () => Promise<void>) => bunTest(name, fn, 60_000)
const ISSUED = '2026-10-01T00:00:00.000Z'

/**
 * A group's lead turns take a payer pick with the same meaning as a direct lead turn's: stored on the
 * intent, part of its retry identity, and handed to the runtime authority that prepare and the
 * confirmed start check the disclosed funding against.
 */
describe.skipIf(!connectionUrl)('a payer requested for a group lead turn', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  async function fixture() {
    const owner: UserPrincipalRef = (
      await createTemporaryUserSession(connection.db, {
        credentialDigest: `group-payer-${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 120_000),
      })
    ).principal
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Group payer',
      owner,
    })
    const lead = await createAgent(connection.db, workspace.id, owner, {
      name: 'Lead',
      profileId: 'lead',
      profileVersion: '1',
    })
    await connection.db
      .update(schema.agents)
      .set({ isWorkspaceLead: true })
      .where(eq(schema.agents.id, lead.id))
    const channelId = crypto.randomUUID()
    await createGroupChannelWithGrants(connection.db, workspace.id, owner, {
      candidates: groupCreationCandidatesFromGrants(workspace.id, {
        audienceGrants: [
          {
            expiresAt: null,
            grantId: 'gra_owner',
            groupId: channelId,
            issuedAt: ISSUED,
            participant: owner,
            revision: 1,
            revokedAt: null,
          },
        ],
        enlistmentGrants: [
          {
            agent: { agentId: lead.id, workspaceId: workspace.id },
            expiresAt: null,
            grantId: 'gra_lead',
            groupId: channelId,
            issuedAt: ISSUED,
            revision: 1,
            revokedAt: null,
          },
        ],
      }),
      channelId,
      idempotencyKey: crypto.randomUUID(),
      now: new Date().toISOString(),
      title: 'Group',
    })
    const trigger = await postGroupChannelMessage(
      connection.db,
      workspace.id,
      channelId,
      owner,
      owner,
      {
        message: { ...sealedBody('please answer'), idempotencyKey: crypto.randomUUID() },
        mode: 'direct',
      }
    )
    const intentOf = async (intentId: string) =>
      (
        await connection.db
          .select()
          .from(schema.leadTurnIntents)
          .where(eq(schema.leadTurnIntents.id, intentId))
      )[0]!
    const intentFor = async (messageId: string) =>
      (
        await connection.db
          .select()
          .from(schema.leadTurnIntents)
          .where(eq(schema.leadTurnIntents.messageId, messageId))
      )[0]
    return { channelId, intentFor, intentOf, lead, owner, trigger, workspace }
  }

  test('an addressed lead turn keeps the payer on its intent and hands it to the runtime', async () => {
    const f = await fixture()
    const result = await addressGroupTurn(connection.db, f.workspace.id, f.channelId, f.owner, {
      agentId: f.lead.id,
      dispatchRevision: 1,
      requestedPayer: { fundingSource: 'byo_api' },
      triggerMessageId: f.trigger.id,
    })
    expect(result.dispatch).toBe('admitted')
    const intent = await f.intentFor(f.trigger.id)
    expect(intent?.requestedFundingSource).toBe('byo_api')
    expect(
      (await resolveLeadTurnAuthority(connection.db, f.workspace.id, intent!.id, f.owner))
        .requestedFundingSource
    ).toBe('byo_api')
  })

  test('the payer is part of the addressed turn’s retry identity', async () => {
    const f = await fixture()
    const request = {
      agentId: f.lead.id,
      dispatchRevision: 1,
      requestedPayer: { fundingSource: 'byo_api' as const },
      triggerMessageId: f.trigger.id,
    }
    await addressGroupTurn(connection.db, f.workspace.id, f.channelId, f.owner, request)
    // The identical request converges on the same turn and intent.
    const again = await addressGroupTurn(
      connection.db,
      f.workspace.id,
      f.channelId,
      f.owner,
      request
    )
    expect(again.created).toBe(false)
    const { requestedPayer: _payer, ...withoutPayer } = request
    for (const changed of [
      { ...withoutPayer, requestedPayer: { fundingSource: 'hq_managed' as const } },
      withoutPayer,
    ])
      await expect(
        addressGroupTurn(connection.db, f.workspace.id, f.channelId, f.owner, changed)
      ).rejects.toThrow('Lead turn model selection conflict')
    const intents = await connection.db
      .select()
      .from(schema.leadTurnIntents)
      .where(eq(schema.leadTurnIntents.channelId, f.channelId))
    expect(intents.map((intent) => intent.requestedFundingSource)).toEqual(['byo_api'])
  })

  test('the payer picked with an address request is retained, so a retry after a reload keeps it', async () => {
    const f = await fixture()
    const addressedPost = (requestedPayer: unknown) =>
      postGroupChannelMessage(connection.db, f.workspace.id, f.channelId, f.owner, f.owner, {
        message: {
          ...sealedBody('pay with my key'),
          idempotencyKey: crypto.randomUUID(),
          groupAddressRequest: {
            schemaVersion: 'group-address/v1',
            agentIds: [f.lead.id],
            ...(requestedPayer === undefined ? {} : { requestedPayer: requestedPayer as never }),
          },
        },
        mode: 'direct',
      })
    const posted = await addressedPost({ fundingSource: 'byo_api' })
    // The receipt the client recovers from after a reload names the payer.
    const retained = await readGroupAddressRequest(
      connection.db,
      f.workspace.id,
      f.channelId,
      posted.id,
      f.owner
    )
    expect(retained).toMatchObject({
      outcomes: [{ agentId: f.lead.id, status: 'pending' }],
      requestedPayer: { fundingSource: 'byo_api' },
    })
    expect(Object.keys(retained!.outcomes[0]!).toSorted()).toEqual(['agentId', 'status', 'turnId'])

    // A different payer than the one retained is a conflict, even before any admission.
    await expect(
      addressGroupTurn(connection.db, f.workspace.id, f.channelId, f.owner, {
        agentId: f.lead.id,
        dispatchRevision: 1,
        requestedPayer: { fundingSource: 'hq_managed' },
        triggerMessageId: posted.id,
      })
    ).rejects.toThrow('Lead turn model selection conflict')
    expect(await f.intentFor(posted.id)).toBeUndefined()

    // The admission failed and the page reloaded: the retry names no payer, yet admits with the retained one.
    const retried = await addressGroupTurn(connection.db, f.workspace.id, f.channelId, f.owner, {
      agentId: f.lead.id,
      dispatchRevision: 1,
      triggerMessageId: posted.id,
    })
    expect(retried.dispatch).toBe('admitted')
    expect((await f.intentFor(posted.id))?.requestedFundingSource).toBe('byo_api')
    // The disposition rewrite keeps the payer with the request.
    expect(
      (
        await readGroupAddressRequest(
          connection.db,
          f.workspace.id,
          f.channelId,
          posted.id,
          f.owner
        )
      )?.requestedPayer
    ).toEqual({ fundingSource: 'byo_api' })

    // A request without a payer reads without one, and a malformed payer is refused.
    const plain = await addressedPost(undefined)
    expect(
      await readGroupAddressRequest(connection.db, f.workspace.id, f.channelId, plain.id, f.owner)
    ).not.toHaveProperty('requestedPayer')
    await expect(addressedPost({ fundingSource: 'card' })).rejects.toThrow('Message body invalid')
  })

  test('an addressed turn without a payer leaves it to the selection, as before', async () => {
    const f = await fixture()
    await addressGroupTurn(connection.db, f.workspace.id, f.channelId, f.owner, {
      agentId: f.lead.id,
      dispatchRevision: 1,
      triggerMessageId: f.trigger.id,
    })
    expect((await f.intentFor(f.trigger.id))?.requestedFundingSource).toBeNull()
  })

  test('a group lead-mode turn takes the payer like a direct one, and refuses a malformed one', async () => {
    const f = await fixture()
    const prompt = { ...sealedPrompt('Pay with my key'), idempotencyKey: crypto.randomUUID() }
    const lead = (requestedPayer: unknown, body = prompt) =>
      postGroupChannelMessage(connection.db, f.workspace.id, f.channelId, f.owner, f.owner, {
        lead: {
          ...body,
          ...(requestedPayer === undefined ? {} : { requestedPayer: requestedPayer as never }),
        },
        mode: 'lead',
      })
    const admitted = await lead({ fundingSource: 'external_subscription' })
    expect((await f.intentOf(admitted.leadTurn.intentId)).requestedFundingSource).toBe(
      'external_subscription'
    )
    // The same message with another payer, or none, is a conflict, never the old receipt.
    for (const changed of [{ fundingSource: 'byo_api' }, undefined])
      await expect(lead(changed)).rejects.toThrow('Lead turn model selection conflict')
    await expect(
      lead(
        { fundingSource: 'card' },
        { ...sealedPrompt('Bad payer'), idempotencyKey: crypto.randomUUID() }
      )
    ).rejects.toThrow('Invalid requested payer')
  })
})
