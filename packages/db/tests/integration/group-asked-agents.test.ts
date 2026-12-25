// The Agents of a signed-in group besides its lead (adea#506), against a real PostgreSQL: one that
// runs on the workspace's machines takes a turn of its own when a person asks it, under a second seal
// of the message, beside the lead's turn for the same message. Any other Agent stays unanswered.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  DEVICE_LEAD_PROFILE_PIN,
  type SealedMessageBody,
  type UserPrincipalRef,
} from '@adea-ai/types'
import { and, eq, sql } from 'drizzle-orm'

import { createAgent, ensureWorkspaceLead } from '../../src/agents'
import {
  createDatabase,
  type AgentHqTransaction,
  type DatabaseConnection,
} from '../../src/connection'
import { createDirectAgentTopic, deleteMessage } from '../../src/conversations'
import {
  createGroupChannelWithGrants,
  groupCreationCandidatesFromGrants,
  postGroupChannelMessage,
} from '../../src/group-channels'
import { addressGroupTurn, listAddressedTurnsForUser } from '../../src/group-turn-product'
import { createTemporaryUserSession } from '../../src/identity'
import { withCurrentLeadTurnProduct } from '../../src/lead-turn-product'
import {
  markLeadTurnDispatchPending,
  observeLeadTurnRuntime,
  prepareLeadTurnRuntime,
  publishLeadTurnResult,
  readLeadTurnRuntime,
  resolveLeadTurnAuthority,
} from '../../src/lead-turn-runtime'
import {
  createLeadTurn,
  groupDispatchedTurnProof,
  withHistoricalLeadTurn,
} from '../../src/lead-turns'
import * as schema from '../../src/schema'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedAnswer } from '../fixtures/sealed-answer'
import { sealedBody, sealedPrompt } from '../fixtures/sealed-body'
import { leadTurnRuntimePin } from './lead-turn-runtime-pin'

const connectionUrl = process.env.DATABASE_URL
const ISSUED = '2026-10-01T00:00:00.000Z'

describe.skipIf(!connectionUrl)('the Agents of a group besides its lead', () => {
  let connection: DatabaseConnection
  const db = () => connection.db
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  async function user(label: string): Promise<UserPrincipalRef> {
    return (
      await createTemporaryUserSession(db(), {
        credentialDigest: `asked-agents-${label}-${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 120_000),
      })
    ).principal
  }

  async function workspaceOf(owner: UserPrincipalRef) {
    const { workspace } = await createWorkspaceWithOwner(db(), {
      idempotencyKey: crypto.randomUUID(),
      name: 'Asked agents',
      owner,
    })
    return workspace
  }
  const deviceAgent = (workspaceId: string, owner: UserPrincipalRef, name: string) =>
    createAgent(db(), workspaceId, owner, { name, ...DEVICE_LEAD_PROFILE_PIN })

  /** The owner's group with a member, Octy, two created Agents and one no machine can run. */
  async function fixture() {
    const owner = await user('owner')
    const member = await user('member')
    const workspace = await workspaceOf(owner)
    await addWorkspaceMembership(db(), workspace.id, member, 'member')
    const lead = await ensureWorkspaceLead(db(), workspace.id, owner)
    const ada = await deviceAgent(workspace.id, owner, 'Ada')
    const ben = await deviceAgent(workspace.id, owner, 'Ben')
    const elsewhere = await createAgent(db(), workspace.id, owner, {
      name: 'Elsewhere',
      profileId: 'lead',
      profileVersion: '1',
    })
    const foreignHome = await workspaceOf(owner)
    const foreign = await deviceAgent(foreignHome.id, owner, 'Foreign')
    const channelId = crypto.randomUUID()
    const grant = { expiresAt: null, groupId: channelId, issuedAt: ISSUED, revision: 1 }
    await createGroupChannelWithGrants(db(), workspace.id, owner, {
      candidates: groupCreationCandidatesFromGrants(workspace.id, {
        audienceGrants: [owner, member].map((participant, index) => ({
          ...grant,
          grantId: `gra_user_${index}`,
          participant,
          revokedAt: null,
        })),
        enlistmentGrants: [
          [lead.id, workspace.id],
          [ada.id, workspace.id],
          [ben.id, workspace.id],
          [elsewhere.id, workspace.id],
          [foreign.id, foreignHome.id],
        ].map(([agentId, workspaceId], index) => ({
          ...grant,
          agent: { agentId: agentId!, workspaceId: workspaceId! },
          grantId: `gra_agent_${index}`,
          revokedAt: null,
        })),
      }),
      channelId,
      idempotencyKey: crypto.randomUUID(),
      now: new Date().toISOString(),
      title: 'Group',
    })
    const trigger = await postGroupChannelMessage(
      db(),
      workspace.id,
      channelId,
      owner,
      owner,
      {
        message: { ...sealedPrompt('please answer'), idempotencyKey: crypto.randomUUID() },
        mode: 'direct',
      },
      { now: new Date().toISOString() }
    )
    return { ada, ben, channelId, elsewhere, foreign, lead, member, owner, trigger, workspace }
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>

  const address = (
    f: Fixture,
    agentId: string,
    // null sends none, as an app from before this does.
    promptSealed: SealedMessageBody | null = sealedPrompt('please answer').bodySealed
  ) =>
    addressGroupTurn(db(), f.workspace.id, f.channelId, f.owner, {
      agentId,
      dispatchRevision: 1,
      ...(promptSealed ? { promptSealed } : {}),
      triggerMessageId: f.trigger.id,
    })
  const intents = (f: Fixture) =>
    db()
      .select()
      .from(schema.leadTurnIntents)
      .where(eq(schema.leadTurnIntents.messageId, f.trigger.id))
  const run = async (f: Fixture, intentId: string) => {
    const { pin, binding } = await leadTurnRuntimePin(db(), f.workspace.id, intentId)
    await prepareLeadTurnRuntime(db(), f.workspace.id, intentId, f.owner, pin)
    await markLeadTurnDispatchPending(db(), f.workspace.id, intentId, f.owner, pin)
    const observe = (state: 'running' | 'completed') =>
      observeLeadTurnRuntime(db(), f.workspace.id, intentId, f.owner, {
        ...binding,
        observedAt: new Date().toISOString(),
        state,
      })
    return { binding, observe }
  }

  test('two Agents and the lead each answer one message once, as themselves', async () => {
    const f = await fixture()
    const seals = new Map(
      [f.ada.id, f.ben.id].map((id) => [id, sealedPrompt('please answer').bodySealed])
    )
    const asked = [
      await address(f, f.lead.id, null),
      await address(f, f.ada.id, seals.get(f.ada.id)),
      await address(f, f.ben.id, seals.get(f.ben.id)),
    ]
    expect(asked.map(({ dispatch }) => dispatch)).toEqual(['admitted', 'admitted', 'admitted'])
    expect(new Set(asked.map(({ turn }) => turn.leadTurnIntentId)).size).toBe(3)

    // A retry with a seal of its own is the same turn, with the prompt it was admitted with.
    const again = await address(f, f.ada.id)
    expect(again).toMatchObject({ created: false, turn: { id: asked[1]!.turn.id } })
    const stored = new Map((await intents(f)).map((row) => [row.agentId, row]))
    expect(stored.size).toBe(3)
    expect(stored.get(f.lead.id)!.promptSealed).toBeNull()
    for (const [id, seal] of seals) expect(stored.get(id)!.promptSealed).toEqual(seal)

    const [canonical] = await db()
      .select({ id: schema.workspaces.controlPlaneWorkspaceId })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, f.workspace.id))
    // All three run at once; each is recorded under the id its machine knows it by.
    const runs = await Promise.all(asked.map(({ turn }) => run(f, turn.leadTurnIntentId!)))
    for (const { observe } of runs) await observe('running')
    for (const [index, { turn }] of asked.entries()) {
      const intentId = turn.leadTurnIntentId!
      const hostId = seals.get(turn.agentId)?.messageId ?? f.trigger.id
      const authority = await resolveLeadTurnAuthority(db(), f.workspace.id, intentId, f.owner)
      expect(authority).toMatchObject({ messageId: hostId })
      expect(authority.triggerMessageId).toBe(index === 0 ? undefined : f.trigger.id)
      expect((await readLeadTurnRuntime(db(), f.workspace.id, intentId, f.owner))?.messageId).toBe(
        hostId
      )
      const product = await withCurrentLeadTurnProduct(
        db(),
        canonical!.id,
        intentId,
        async (current) => current
      )
      expect(product).toMatchObject({
        agentId: turn.agentId,
        inGroup: true,
        messageId: hostId,
        ownPrompt: index !== 0,
        triggerMessageId: f.trigger.id,
        sealedPrompt: seals.get(turn.agentId) ?? { messageId: f.trigger.id },
      })
      await runs[index]!.observe('completed')
      const publish = () =>
        publishLeadTurnResult(
          db(),
          f.workspace.id,
          intentId,
          f.owner,
          runs[index]!.binding,
          sealedAnswer(`From ${turn.agentId}`),
          async () => {}
        )
      await publish()
      await publish()
    }
    const answers = await db()
      .select({ agentId: schema.messages.senderAgentId, replyTo: schema.messages.replyToMessageId })
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.channelId, f.channelId),
          sql`${schema.messages.senderAgentId} is not null`
        )
      )
    expect(answers.map(({ agentId }) => agentId).toSorted()).toEqual(
      [f.lead.id, f.ada.id, f.ben.id].toSorted()
    )
    expect(answers.every(({ replyTo }) => replyTo === f.trigger.id)).toBe(true)
    const { turns } = await listAddressedTurnsForUser(
      db(),
      f.workspace.id,
      f.channelId,
      f.owner,
      {}
    )
    expect(turns.map(({ state }) => state)).toEqual(['responded', 'responded', 'responded'])
  }, 60_000)

  test('an Agent that cannot run here keeps its claim and nothing starts for it', async () => {
    const f = await fixture()
    for (const agent of [f.elsewhere, f.foreign])
      expect(await address(f, agent.id)).toMatchObject({
        dispatch: 'not_lead',
        turn: { dispatched: false, leadTurnIntentId: null, state: 'claimed' },
      })
    // Nor for one that could, asked without a prompt of its own. Asked again with one, it runs.
    expect(await address(f, f.ada.id, null)).toMatchObject({ dispatch: 'not_lead' })
    expect(await intents(f)).toHaveLength(0)
    expect(await address(f, f.ada.id)).toMatchObject({ created: false, dispatch: 'admitted' })
  }, 60_000)

  test('a prompt that is not a second seal of this message is refused', async () => {
    const f = await fixture()
    const good = sealedPrompt('please answer').bodySealed
    for (const bad of [
      { ...good, field: 'body' as const },
      { ...good, messageId: f.trigger.id },
      { ...good, workspaceId: 'cp-another-workspace' },
    ])
      await expect(address(f, f.ada.id, bad)).rejects.toThrow()
    expect(await intents(f)).toHaveLength(0)
  }, 60_000)

  test('a prompt under an id that is already in use is refused', async () => {
    const f = await fixture()
    const seal = sealedPrompt('please answer').bodySealed
    expect(await address(f, f.ada.id, seal)).toMatchObject({ dispatch: 'admitted' })
    // Another turn's prompt.
    await expect(address(f, f.ben.id, seal)).rejects.toThrow('Addressed turn unavailable')
    // A message, whoever wrote it and wherever.
    const elsewhere = await fixture()
    await expect(
      address(f, f.ben.id, { ...seal, messageId: elsewhere.trigger.id })
    ).rejects.toThrow('Addressed turn unavailable')
    expect((await intents(f)).map(({ agentId }) => agentId)).toEqual([f.ada.id])
    // Asked again under an id of its own, the Agent answers.
    expect(await address(f, f.ben.id)).toMatchObject({ dispatch: 'admitted' })
  }, 60_000)

  test('deleting the message drops the prompts sealed again from it', async () => {
    const f = await fixture()
    await address(f, f.ada.id)
    expect((await intents(f))[0]!.promptSealed).not.toBeNull()
    await deleteMessage(db(), f.workspace.id, f.trigger.id, f.owner, f.trigger.version)
    expect((await intents(f))[0]!.promptSealed).toBeNull()
  }, 60_000)

  test('a running turn is recorded only while the Agent may still answer here', async () => {
    const f = await fixture()
    const intentId = (await address(f, f.ada.id)).turn.leadTurnIntentId!
    await run(f, intentId)
    const rolledBack = new Error('rolled back')
    async function proofs(
      change: (tx: AgentHqTransaction) => Promise<unknown>,
      principal = f.owner
    ) {
      let answer: Readonly<{ atOnce: boolean; full: boolean }> | undefined
      await db()
        .transaction(async (tx) => {
          await change(tx)
          const [row] = await tx
            .select({
              proved: sql<boolean>`${groupDispatchedTurnProof(tx, f.workspace.id, intentId, principal)}`,
            })
            .from(schema.leadTurnRuntime)
            .where(eq(schema.leadTurnRuntime.intentId, intentId))
          const full = await withHistoricalLeadTurn(
            tx,
            f.workspace.id,
            intentId,
            principal,
            'bind',
            async () => true
          ).catch(() => false)
          answer = { atOnce: row!.proved, full }
          throw rolledBack
        })
        .catch((error: unknown) => {
          if (error !== rolledBack) throw error
        })
      return answer
    }
    const agent = (set: Partial<typeof schema.agents.$inferInsert>) => (tx: AgentHqTransaction) =>
      tx.update(schema.agents).set(set).where(eq(schema.agents.id, f.ada.id))
    const enlistment =
      (agentId: string, set: Partial<typeof schema.groupEnlistmentGrants.$inferInsert>) =>
      (tx: AgentHqTransaction) =>
        tx
          .update(schema.groupEnlistmentGrants)
          .set(set)
          .where(
            and(
              eq(schema.groupEnlistmentGrants.channelId, f.channelId),
              eq(schema.groupEnlistmentGrants.agentId, agentId)
            )
          )
    const yes = { atOnce: true, full: true }
    const no = { atOnce: false, full: false }
    const past = new Date(Date.now() - 60_000).toISOString()
    expect(await proofs(async () => undefined)).toEqual(yes)
    // The lead's place in the group is not this Agent's.
    expect(await proofs(enlistment(f.lead.id, { revokedAt: past }))).toEqual(yes)
    expect(await proofs(async () => undefined, f.member)).toEqual(no)
    const refused: Record<string, (tx: AgentHqTransaction) => Promise<unknown>> = {
      'agent revoked': enlistment(f.ada.id, { revokedAt: past }),
      'agent expired': enlistment(f.ada.id, { expiresAt: past }),
      'a profile no machine has': agent({ profileId: 'lead' }),
      'its prompt was dropped': (tx) =>
        tx
          .update(schema.leadTurnIntents)
          .set({ promptSealed: null })
          .where(eq(schema.leadTurnIntents.id, intentId)),
    }
    for (const [label, change] of Object.entries(refused))
      expect([label, await proofs(change)]).toEqual([label, no])
  }, 60_000)

  test('another workspace’s lead in the group does not silence this one’s', async () => {
    const f = await fixture()
    await db()
      .update(schema.agents)
      .set({ isWorkspaceLead: true })
      .where(eq(schema.agents.id, f.foreign.id))
    const own = await address(f, f.lead.id, null)
    expect(own.dispatch).toBe('admitted')
    const intentId = own.turn.leadTurnIntentId!
    const { observe } = await run(f, intentId)
    await observe('running')
    const [proof] = await db()
      .select({
        proved: sql<boolean>`${groupDispatchedTurnProof(db(), f.workspace.id, intentId, f.owner)}`,
      })
      .from(schema.leadTurnRuntime)
      .where(eq(schema.leadTurnRuntime.intentId, intentId))
    expect(proof).toEqual({ proved: true })
    expect((await address(f, f.foreign.id)).dispatch).toBe('not_lead')
  }, 60_000)

  test('the same Agents take turns in their own direct chats, and no others do', async () => {
    const f = await fixture()
    const send = async (agentId: string) => {
      const topic = await createDirectAgentTopic(db(), f.workspace.id, agentId, f.owner, {
        idempotencyKey: crypto.randomUUID(),
        title: 'Direct',
      })
      return createLeadTurn(db(), f.workspace.id, topic.id, f.owner, {
        ...sealedPrompt('hello'),
        idempotencyKey: crypto.randomUUID(),
      })
    }
    const { leadTurn } = await send(f.ada.id)
    const { observe } = await run(f, leadTurn.intentId)
    expect((await observe('running'))?.messageId).toBe(leadTurn.messageId)
    await expect(send(f.elsewhere.id)).rejects.toThrow()
  }, 60_000)

  test('a plain message still asks no one', async () => {
    const f = await fixture()
    await postGroupChannelMessage(db(), f.workspace.id, f.channelId, f.member, f.member, {
      message: { ...sealedBody('hello all'), idempotencyKey: crypto.randomUUID() },
      mode: 'direct',
    })
    expect(await intents(f)).toHaveLength(0)
  }, 60_000)
})
