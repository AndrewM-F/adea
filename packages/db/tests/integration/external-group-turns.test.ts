// Agents that live with a provider, in a signed-in workspace's group (#388), against a real
// PostgreSQL: who can ask one, that its turn runs beside the lead's, and that its answer lands once,
// attributed, and never after the turn or the membership that allowed it ended.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'

import {
  externalAgentGroupConversationRef,
  externalAgentGroupDeliveryKey,
  type UserPrincipalRef,
} from '@adea-ai/types'
import { eq } from 'drizzle-orm'

import { createAgent } from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import {
  bindExternalAgent,
  ExternalAgentBindingError,
  postExternalAgentReply,
} from '../../src/external-agent-bindings'
import {
  createExternalAgentConnection,
  externalAgentReplyTarget,
  recordExternalAgentDelivery,
  revokeExternalAgentConnection,
  settleExternalAgentDelivery,
  storeExternalAgentReply,
} from '../../src/external-agents'
import {
  createGroupChannelWithGrants,
  groupCreationCandidatesFromGrants,
  postGroupChannelMessage,
  revokeGroupGrant,
} from '../../src/group-channels'
import { AddressedTurnError } from '../../src/group-turn-coordinator'
import {
  addressGroupTurn,
  cancelGroupTurn,
  listAddressedTurnsForUser,
  readGroupAddressRequest,
} from '../../src/group-turn-product'
import { createUserWithAuthIdentity } from '../../src/identity'
import * as schema from '../../src/schema'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody, textOf } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL
const ISSUED = '2026-10-01T00:00:00.000Z'

const refusal = async (work: Promise<unknown>) => {
  try {
    await work
  } catch (error) {
    if (error instanceof ExternalAgentBindingError) return error.code
    if (error instanceof AddressedTurnError) return error.reason
    if (error instanceof Error) return error.message
  }
  throw new Error('expected a refusal')
}

const T = (name: string, fn: () => Promise<void>) => test(name, fn, 60_000)

describe.skipIf(!connectionUrl)('external agents in a signed-in group (#388)', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  const person = (label: string): Promise<UserPrincipalRef> =>
    createUserWithAuthIdentity(connection.db, {
      identity: { provider: 'better-auth', subject: `xgt-${label}-${crypto.randomUUID()}` },
      profile: { displayName: label },
    })

  /** The owner, a coworker, the lead and the owner's linked Grok Bot, all in one group. */
  async function fixture() {
    const db = connection.db
    const owner = await person('owner')
    const coworker = await person('coworker')
    const { workspace } = await createWorkspaceWithOwner(db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'External group',
      owner,
    })
    await addWorkspaceMembership(db, workspace.id, coworker, 'admin')
    const lead = await createAgent(db, workspace.id, owner, {
      name: 'Octy',
      profileId: 'lead',
      profileVersion: '1',
    })
    await db
      .update(schema.agents)
      .set({ isWorkspaceLead: true })
      .where(eq(schema.agents.id, lead.id))
    const linked = await createExternalAgentConnection(db, owner, {
      provider: 'grok_bot',
      tokenDigest: randomBytes(32).toString('hex'),
      recipientKey: randomBytes(32).toString('base64url'),
      label: 'Grok',
    })
    const grok = await bindExternalAgent(db, workspace.id, owner, {
      connectionId: linked.id,
      name: 'Grok',
    })
    const channelId = crypto.randomUUID()
    const grant = { expiresAt: null, groupId: channelId, issuedAt: ISSUED, revokedAt: null }
    await createGroupChannelWithGrants(db, workspace.id, owner, {
      candidates: groupCreationCandidatesFromGrants(workspace.id, {
        audienceGrants: [owner, coworker].map((participant) => ({
          ...grant,
          grantId: `gra_${participant.userId}`,
          participant,
          revision: 1,
        })),
        enlistmentGrants: [lead, grok].map((agent) => ({
          ...grant,
          agent: { agentId: agent.id, workspaceId: workspace.id },
          grantId: `gra_${agent.id}`,
          revision: 1,
        })),
      }),
      channelId,
      idempotencyKey: crypto.randomUUID(),
      now: new Date().toISOString(),
      title: 'Launch',
    })
    const ask = (sender: UserPrincipalRef, text: string, agentIds: readonly string[]) =>
      postGroupChannelMessage(db, workspace.id, channelId, sender, sender, {
        message: {
          ...sealedBody(text),
          idempotencyKey: crypto.randomUUID(),
          ...(agentIds.length
            ? { groupAddressRequest: { schemaVersion: 'group-address/v1' as const, agentIds } }
            : {}),
        },
        mode: 'direct',
      })
    const address = (principal: UserPrincipalRef, triggerMessageId: string, agentId: string) =>
      addressGroupTurn(db, workspace.id, channelId, principal, {
        agentId,
        dispatchRevision: 1,
        triggerMessageId,
      })
    /** What the owner's desktop does: records the hand-over with the relay. */
    const handOver = async (messageId: string) => {
      const claimDigest = randomBytes(32).toString('hex')
      const deliveryKey = externalAgentGroupDeliveryKey(messageId, grok.id)
      await recordExternalAgentDelivery(db, owner, linked.id, {
        deliveryKey,
        conversationRef: await externalAgentGroupConversationRef(workspace.id, channelId, grok.id),
        purpose: 'message',
        claimDigest,
        answerDueAt: new Date(Date.now() + 60_000),
        claimExpiresAt: new Date(Date.now() + 120_000),
      })
      return {
        deliveryKey,
        answer: async (replyId: string) => {
          const target = await externalAgentReplyTarget(db, {
            connectionId: linked.id,
            claimDigest,
            now: new Date(),
          })
          if ('refused' in target) throw new Error(target.refused)
          await storeExternalAgentReply(db, target, {
            replyId,
            sealed: { enc: 'sealed-key', ciphertext: 'sealed-body' },
          })
        },
      }
    }
    const post = (replyId: string, text: string, principal = owner) =>
      postExternalAgentReply(db, workspace.id, channelId, principal, {
        agentId: grok.id,
        replyId,
        ...sealedBody(text),
      })
    const turns = async (reader = owner) =>
      (await listAddressedTurnsForUser(db, workspace.id, channelId, reader)).turns
    const agentMessages = async () =>
      (
        await db.select().from(schema.messages).where(eq(schema.messages.channelId, channelId))
      ).filter((message) => message.senderKind === 'agent')
    return {
      address,
      agentMessages,
      ask,
      channelId,
      coworker,
      grok,
      handOver,
      lead,
      linked,
      owner,
      post,
      turns,
      workspaceId: workspace.id,
    }
  }

  T('one message asks the lead and the external agent, each on its own turn', async () => {
    const f = await fixture()
    const message = await f.ask(f.owner, 'Both of you?', [f.lead.id, f.grok.id])
    expect((await f.address(f.owner, message.id, f.lead.id)).dispatch).toBe('admitted')
    const external = await f.address(f.owner, message.id, f.grok.id)
    expect(external.dispatch).toBe('admitted')
    expect(external.turn).toMatchObject({
      dispatched: true,
      external: { delivery: 'queued', failureCode: null, late: false },
      leadTurnIntentId: null,
      state: 'dispatching',
    })
    const intents = await connection.db
      .select({ agentId: schema.leadTurnIntents.agentId })
      .from(schema.leadTurnIntents)
      .where(eq(schema.leadTurnIntents.workspaceId, f.workspaceId))
    expect(intents).toEqual([{ agentId: f.lead.id }])

    const delivery = await f.handOver(message.id)
    await settleExternalAgentDelivery(connection.db, f.owner, f.linked.id, delivery.deliveryKey, {
      state: 'sent',
    })
    await delivery.answer('reply-1')
    // The relay has the answer, the group does not yet: the turn never reads answered early.
    expect((await f.turns()).find((turn) => turn.agentId === f.grok.id)?.external?.delivery).toBe(
      'sent'
    )
    const posted = await f.post('reply-1', 'From Grok')
    expect(posted.created).toBe(true)
    expect(posted.message).toMatchObject({
      replyToMessageId: message.id,
      sender: { agentId: f.grok.id, kind: 'agent' },
    })
    expect(textOf(posted.message)).toBe('From Grok')
    // A coworker sees the same outcome, without the owner's lead intent.
    for (const reader of [f.owner, f.coworker]) {
      const turns = await f.turns(reader)
      const answered = turns.find((turn) => turn.agentId === f.grok.id)
      expect(answered).toMatchObject({
        external: { delivery: 'answered', late: false },
        responseMessageId: posted.message.id,
        state: 'responded',
      })
      expect(turns.find((turn) => turn.agentId === f.lead.id)?.external).toBeUndefined()
    }
    // The answer asked nobody: no turn exists beyond the two the person asked for.
    expect(await f.turns()).toHaveLength(2)

    // The desktop restarted before acknowledging, and posts the same reply again.
    expect(await f.post('reply-1', 'From Grok')).toEqual({
      created: false,
      message: posted.message,
    })
    // A second answer to the same message is not a second message.
    await delivery.answer('reply-2')
    expect(await refusal(f.post('reply-2', 'And another thing'))).toBe('turn_ended')
    expect(await f.agentMessages()).toHaveLength(1)
  })

  T('two concurrent posts of one reply leave one message', async () => {
    const f = await fixture()
    const message = await f.ask(f.owner, 'Quick?', [f.grok.id])
    await f.address(f.owner, message.id, f.grok.id)
    await (await f.handOver(message.id)).answer('reply-1')
    const settled = await Promise.allSettled([f.post('reply-1', 'Yes'), f.post('reply-1', 'Yes')])
    expect(settled.some((entry) => entry.status === 'fulfilled')).toBe(true)
    expect(await f.agentMessages()).toHaveLength(1)
    // Whichever lost is told the same message on its next pass.
    expect((await f.post('reply-1', 'Yes')).created).toBe(false)
  })

  T('only whoever linked it can ask it, whatever their role', async () => {
    const f = await fixture()
    const message = await f.ask(f.coworker, 'Hey Grok', [f.grok.id, f.lead.id])
    expect(await refusal(f.address(f.coworker, message.id, f.grok.id))).toBe(
      'turn_agent_not_enlisted'
    )
    const request = await readGroupAddressRequest(
      connection.db,
      f.workspaceId,
      f.channelId,
      message.id,
      f.coworker
    )
    expect(request?.outcomes.map((outcome) => outcome.status)).toEqual(['unavailable', 'pending'])
    const plain = await f.ask(f.coworker, 'Hey again', [])
    expect(await refusal(f.address(f.coworker, plain.id, f.grok.id))).toBe(
      'turn_external_not_owner'
    )
    expect((await f.turns()).some((turn) => turn.agentId === f.grok.id)).toBe(false)
  })

  T(
    'a newer message leaves the provider turn running, and cancelling drops its answer',
    async () => {
      const f = await fixture()
      const first = await f.ask(f.owner, 'First', [f.lead.id, f.grok.id])
      await f.address(f.owner, first.id, f.lead.id)
      const { turn } = await f.address(f.owner, first.id, f.grok.id)
      const delivery = await f.handOver(first.id)
      await f.ask(f.owner, 'Something else', [])
      const states = new Map((await f.turns()).map((entry) => [entry.agentId, entry.state]))
      expect(states.get(f.lead.id)).toBe('superseded')
      expect(states.get(f.grok.id)).toBe('dispatching')

      await cancelGroupTurn(connection.db, f.workspaceId, f.channelId, f.owner, turn.id)
      await delivery.answer('reply-1')
      expect(await refusal(f.post('reply-1', 'Too late'))).toBe('turn_ended')
      expect(await refusal(f.address(f.owner, first.id, f.grok.id))).toBe('turn_cancelled')
      expect(await f.agentMessages()).toHaveLength(0)
    }
  )

  T('an answer never outlives the agent’s or the person’s place in the group', async () => {
    const f = await fixture()
    const db = connection.db
    const message = await f.ask(f.owner, 'Still here?', [f.grok.id])
    await f.address(f.owner, message.id, f.grok.id)
    await (await f.handOver(message.id)).answer('reply-1')
    await revokeGroupGrant(db, f.workspaceId, f.channelId, f.owner, {
      grantId: `gra_${f.grok.id}`,
      kind: 'enlistment',
      revokedAt: new Date().toISOString(),
    })
    expect(await refusal(f.post('reply-1', 'I was removed'))).toBe('turn_ended')

    const other = await fixture()
    const asked = await other.ask(other.owner, 'And you?', [other.grok.id])
    await other.address(other.owner, asked.id, other.grok.id)
    await (await other.handOver(asked.id)).answer('reply-1')
    await revokeGroupGrant(db, other.workspaceId, other.channelId, other.coworker, {
      grantId: `gra_${other.owner.userId}`,
      kind: 'audience',
      revokedAt: new Date().toISOString(),
    })
    expect(await refusal(other.post('reply-1', 'Owner left'))).toMatch(/unavailable/)
    expect(await other.agentMessages()).toHaveLength(0)
  })

  T('a delivery the provider refused reads failed, and a revoked link takes no turn', async () => {
    const f = await fixture()
    const message = await f.ask(f.owner, 'Hello?', [f.grok.id])
    await f.address(f.owner, message.id, f.grok.id)
    const { deliveryKey } = await f.handOver(message.id)
    await settleExternalAgentDelivery(connection.db, f.owner, f.linked.id, deliveryKey, {
      failureCode: 'WEBHOOK_REFUSED',
      state: 'failed',
    })
    expect((await f.turns())[0]).toMatchObject({
      external: { delivery: 'failed', failureCode: 'WEBHOOK_REFUSED' },
      state: 'failed',
    })
    await revokeExternalAgentConnection(connection.db, f.owner, f.linked.id)
    const next = await f.ask(f.owner, 'And now?', [])
    expect(await refusal(f.address(f.owner, next.id, f.grok.id))).toBe('turn_agent_revoked')
  })

  T('an answer handed out for another conversation is never posted in the group', async () => {
    const f = await fixture()
    const message = await f.ask(f.owner, 'In the group', [f.grok.id])
    await f.address(f.owner, message.id, f.grok.id)
    const claimDigest = randomBytes(32).toString('hex')
    await recordExternalAgentDelivery(connection.db, f.owner, f.linked.id, {
      answerDueAt: new Date(Date.now() + 60_000),
      claimDigest,
      claimExpiresAt: new Date(Date.now() + 120_000),
      conversationRef: `conv_${'c'.repeat(64)}`,
      deliveryKey: 'a-private-chat',
      purpose: 'message',
    })
    const target = await externalAgentReplyTarget(connection.db, {
      claimDigest,
      connectionId: f.linked.id,
      now: new Date(),
    })
    if ('refused' in target) throw new Error(target.refused)
    await storeExternalAgentReply(connection.db, target, {
      replyId: 'private',
      sealed: { ciphertext: 'sealed-body', enc: 'sealed-key' },
    })
    expect(await refusal(f.post('private', 'From a private chat'))).toBe('not_found')
    expect(await f.agentMessages()).toHaveLength(0)
  })
})
