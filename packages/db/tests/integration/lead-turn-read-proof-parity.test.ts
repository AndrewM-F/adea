// listRecentLeadTurnsForChannel used to prove each listed turn with withHistoricalLeadTurn, a
// savepoint that locked the channel again. It now proves the page with proveHistoricalLeadTurnReads
// under the one channel lock it already holds. This file holds the set proof to the single read,
// kept as the oracle, across direct and group channels, every principal and every refusal, and
// pins what a full page now costs.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { UserPrincipalRef } from '@adea-ai/types'
import { and, eq, sql } from 'drizzle-orm'

import { ensureWorkspaceLead } from '../../src/agents'
import {
  createDatabase,
  type AgentHqTransaction,
  type DatabaseConnection,
} from '../../src/connection'
import { archiveChannel, createDirectAgentTopic } from '../../src/conversations'
import {
  createGroupChannelWithGrants,
  groupCreationCandidatesFromGrants,
  postGroupChannelMessage,
  revokeGroupGrant,
  setGroupChannelParticipantsWithGrants,
  shareGroupHistory,
} from '../../src/group-channels'
import { createTemporaryUserSession } from '../../src/identity'
import {
  markLeadTurnDispatchPending,
  prepareLeadTurnRuntime,
  readLeadTurnRuntime,
  readLeadTurnStatusRecord,
  resolveLeadTurnAuthority,
} from '../../src/lead-turn-runtime'
import { readLeadPublicationRefusals } from '../../src/lead-publication-refusals'
import {
  createLeadTurn,
  groupDispatchedTurnProof,
  listRecentLeadTurnsForChannel,
  proveHistoricalLeadTurnReads,
  readLeadTurnAtOnce,
  withHistoricalLeadTurn,
} from '../../src/lead-turns'
import * as schema from '../../src/schema'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody } from '../fixtures/sealed-body'
import { leadTurnRuntimePin } from './lead-turn-runtime-pin'

const connectionUrl = process.env.DATABASE_URL
const migrationUrl = process.env.DATABASE_MIGRATION_URL
const ISSUED = '2026-10-01T00:00:00.000Z'
const NOW = '2026-10-08T12:00:00.000Z'

const audience = (channelId: string, participant: UserPrincipalRef, grantId: string) => ({
  expiresAt: null,
  grantId,
  groupId: channelId,
  issuedAt: ISSUED,
  participant,
  revision: 1,
  revokedAt: null,
})

type Outcome = Readonly<{ dispatchKey: string; intentId: string; messageId: string }> | string

// Count the statements a reader builds on its database, through its transactions.
function countingStatements<T extends object>(target: T, tally: { statements: number }): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver)
      if (property === 'transaction')
        return (operation: (inner: T) => unknown, ...rest: unknown[]) =>
          (value as (...args: unknown[]) => unknown).call(
            object,
            (inner: T) => operation(countingStatements(inner, tally)),
            ...rest
          )
      if (['select', 'insert', 'update', 'delete', 'execute'].includes(String(property)))
        tally.statements += 1
      return typeof value === 'function' ? value.bind(object) : value
    },
  })
}

describe.skipIf(!connectionUrl || !migrationUrl)('lead turn read proof: set proof parity', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())
  const db = () => connection.db

  async function user(label: string): Promise<UserPrincipalRef> {
    return (
      await createTemporaryUserSession(db(), {
        credentialDigest: `lead-parity-${label}-${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 300_000),
      })
    ).principal
  }

  /** The single historical read, kept only as the oracle. */
  function oracle(workspaceId: string, intentId: string, principal: UserPrincipalRef) {
    return withHistoricalLeadTurn(
      db(),
      workspaceId,
      intentId,
      principal,
      'read',
      async (_tx, intent) => ({
        dispatchKey: intent.dispatchKey,
        intentId: intent.id,
        messageId: intent.messageId,
      })
    ).catch((error: unknown) => (error as Error).message) as Promise<Outcome>
  }

  async function setProof(
    workspaceId: string,
    channelId: string,
    principal: UserPrincipalRef,
    ids: readonly string[]
  ): Promise<Map<string, Outcome>> {
    const proved = await db()
      .transaction((tx) => proveHistoricalLeadTurnReads(tx, workspaceId, channelId, principal, ids))
      .catch((error: unknown) => error as Error)
    return new Map(
      ids.map((id) => {
        if (proved instanceof Error) return [id, proved.message]
        const outcome = proved.get(id)!
        return [
          id,
          outcome.ok
            ? {
                dispatchKey: outcome.receipt.dispatchKey,
                intentId: outcome.receipt.intentId,
                messageId: outcome.receipt.messageId,
              }
            : outcome.error.message,
        ]
      })
    )
  }

  const seen = new Map<string, number>()
  /** Turns read without the full proof, by conversation. */
  const atOnceReads = new Map<string, number>()

  /**
   * Every principal's set proof of `channelIntents` matches the single read of each, and every id
   * outside the channel (another channel's, another workspace's, a missing one) is refused.
   */
  async function expectParity(
    label: string,
    workspaceId: string,
    channelId: string,
    channelIntents: readonly string[],
    otherIds: readonly string[],
    principals: Readonly<Record<string, UserPrincipalRef>>
  ) {
    for (const [name, principal] of Object.entries(principals)) {
      const proved = await setProof(workspaceId, channelId, principal, [
        ...channelIntents,
        ...otherIds,
      ])
      for (const id of channelIntents) {
        const expected = await oracle(workspaceId, id, principal)
        expect([label, name, id, proved.get(id)]).toEqual([label, name, id, expected])
        // The read without the full proof only ever agrees: it answers a turn the single read
        // answers, and leaves everything else to it.
        const atOnce = await readLeadTurnAtOnce(db(), workspaceId, id, principal)
        if (atOnce) {
          expect([label, name, id, expected]).toEqual([
            label,
            name,
            id,
            {
              dispatchKey: atOnce.intent.dispatchKey,
              intentId: atOnce.intent.id,
              messageId: atOnce.intent.messageId,
            },
          ])
          atOnceReads.set(channelId, (atOnceReads.get(channelId) ?? 0) + 1)
        } else if (label === 'created')
          // Every trigger is a top-level message here, so it leaves no readable turn out.
          expect([label, name, id, expected]).toEqual([label, name, id, 'Lead turn unavailable'])
        const kind = typeof expected === 'string' ? expected : 'readable'
        seen.set(kind, (seen.get(kind) ?? 0) + 1)
      }
      for (const id of otherIds)
        expect([label, name, id, proved.get(id)]).toEqual([
          label,
          name,
          id,
          'Lead turn unavailable',
        ])
    }
  }

  test('the set proof answers every turn as the single read does', async () => {
    const owner = await user('owner')
    const member = await user('member')
    const participant = await user('participant')
    const outsider = await user('outsider')
    const sharee = await user('sharee')
    const leaver = await user('leaver')
    const revoked = await user('revoked')
    const stranger = await user('stranger')
    const { workspace } = await createWorkspaceWithOwner(db(), {
      idempotencyKey: crypto.randomUUID(),
      name: 'Lead parity',
      owner,
    })
    // The member is an admin, so they may address the lead too and the group holds two actors.
    await addWorkspaceMembership(db(), workspace.id, member, 'admin')
    for (const principal of [participant, outsider, sharee, leaver, revoked])
      await addWorkspaceMembership(db(), workspace.id, principal, 'member')
    const lead = await ensureWorkspaceLead(db(), workspace.id, owner)

    // A direct topic with a participant, four turns, one dispatched, and a trigger whose reply
    // points into another channel, so its ancestry cannot be proven.
    const topic = await createDirectAgentTopic(db(), workspace.id, lead.id, owner, {
      idempotencyKey: crypto.randomUUID(),
      title: 'Direct parity',
    })
    await db().insert(schema.channelParticipants).values({
      channelId: topic.id,
      principalKind: 'user',
      userId: participant.userId,
      workspaceId: workspace.id,
    })
    const direct: string[] = []
    for (const text of ['one', 'two', 'three', 'four'])
      direct.push(
        (
          await createLeadTurn(db(), workspace.id, topic.id, owner, {
            ...sealedBody(text, 'prompt'),
            idempotencyKey: crypto.randomUUID(),
          })
        ).leadTurn.intentId
      )
    const { pin } = await leadTurnRuntimePin(db(), workspace.id, direct[0]!)
    await prepareLeadTurnRuntime(db(), workspace.id, pin.intentId, owner, pin)
    await markLeadTurnDispatchPending(db(), workspace.id, pin.intentId, owner, pin)

    // A group: owner, member, leaver and revoked from the start; outsider and sharee join late,
    // the sharee with an earlier-history grant; the leaver is removed and the revoked loses their grant.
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
    await createGroupChannelWithGrants(db(), workspace.id, owner, {
      candidates: groupCreationCandidatesFromGrants(workspace.id, {
        audienceGrants: [
          audience(channelId, owner, 'gra_owner'),
          audience(channelId, member, 'gra_member'),
          audience(channelId, leaver, 'gra_leaver'),
          audience(channelId, revoked, 'gra_revoked'),
        ],
        enlistmentGrants: [enlistment],
      }),
      channelId,
      idempotencyKey: crypto.randomUUID(),
      now: NOW,
      title: 'Group parity',
    })
    const addressLead = async (poster: UserPrincipalRef, text: string) =>
      (
        await postGroupChannelMessage(
          db(),
          workspace.id,
          channelId,
          poster,
          poster,
          {
            lead: { ...sealedBody(text, 'prompt'), idempotencyKey: crypto.randomUUID() },
            mode: 'lead',
          },
          { now: new Date().toISOString() }
        )
      ).leadTurn.intentId
    const group = [
      await addressLead(owner, 'early owner'),
      await addressLead(member, 'early member'),
    ]
    const [channel] = await db()
      .select({ version: schema.channels.version })
      .from(schema.channels)
      .where(eq(schema.channels.id, channelId))
    await setGroupChannelParticipantsWithGrants(db(), workspace.id, channelId, owner, {
      candidates: groupCreationCandidatesFromGrants(workspace.id, {
        audienceGrants: [
          audience(channelId, owner, 'gra_owner'),
          audience(channelId, member, 'gra_member'),
          audience(channelId, revoked, 'gra_revoked'),
          audience(channelId, outsider, 'gra_outsider'),
          audience(channelId, sharee, 'gra_sharee'),
        ],
        enlistmentGrants: [enlistment],
      }),
      expectedVersion: channel!.version,
      now: new Date().toISOString(),
    })
    await revokeGroupGrant(db(), workspace.id, channelId, owner, {
      grantId: 'gra_revoked',
      kind: 'audience',
      revokedAt: new Date().toISOString(),
    })
    await shareGroupHistory(db(), workspace.id, channelId, owner, {
      expiresAt: null,
      grantId: 'gra_share_sharee',
      groupId: channelId,
      issuedAt: ISSUED,
      participant: sharee,
      revision: 1,
      revokedAt: null,
      scope: 'earlier_history',
    })
    group.push(await addressLead(owner, 'late owner'))

    // Another workspace's turn, and a missing id.
    const foreignOwner = await user('foreign-owner')
    const { workspace: foreignWorkspace } = await createWorkspaceWithOwner(db(), {
      idempotencyKey: crypto.randomUUID(),
      name: 'Foreign lead parity',
      owner: foreignOwner,
    })
    const foreignLead = await ensureWorkspaceLead(db(), foreignWorkspace.id, foreignOwner)
    const foreignTopic = await createDirectAgentTopic(
      db(),
      foreignWorkspace.id,
      foreignLead.id,
      foreignOwner,
      { idempotencyKey: crypto.randomUUID(), title: 'Foreign' }
    )
    const foreign = (
      await createLeadTurn(db(), foreignWorkspace.id, foreignTopic.id, foreignOwner, {
        ...sealedBody('foreign', 'prompt'),
        idempotencyKey: crypto.randomUUID(),
      })
    ).leadTurn.intentId
    const missing = crypto.randomUUID()

    const directPrincipals = { member, outsider, owner, participant, stranger }
    const groupPrincipals = { leaver, member, outsider, owner, revoked, sharee, stranger }
    const triggerOf = async (intentId: string) =>
      (
        await db()
          .select({ messageId: schema.leadTurnIntents.messageId })
          .from(schema.leadTurnIntents)
          .where(eq(schema.leadTurnIntents.id, intentId))
      )[0]!.messageId

    // Phase 1: as created.
    await expectParity(
      'created',
      workspace.id,
      topic.id,
      direct,
      [...group, foreign, missing],
      directPrincipals
    )
    await expectParity(
      'created',
      workspace.id,
      channelId,
      group,
      [...direct, foreign, missing],
      groupPrincipals
    )

    // Phase 2: hidden content. One direct trigger replies into the group, so its ancestry fails;
    // one group trigger is deleted; one direct trigger names another sender than the intent's actor.
    await db()
      .update(schema.messages)
      .set({ replyToMessageId: await triggerOf(group[0]!) })
      .where(eq(schema.messages.id, await triggerOf(direct[3]!)))
    await db()
      .update(schema.messages)
      .set({ deletedAt: new Date() })
      .where(eq(schema.messages.id, await triggerOf(group[2]!)))
    await db()
      .update(schema.messages)
      .set({ senderUserId: participant.userId })
      .where(eq(schema.messages.id, await triggerOf(direct[2]!)))
    await expectParity(
      'hidden',
      workspace.id,
      topic.id,
      direct,
      [...group, foreign, missing],
      directPrincipals
    )
    await expectParity(
      'hidden',
      workspace.id,
      channelId,
      group,
      [...direct, foreign, missing],
      groupPrincipals
    )

    // Phase 3: superseded pins. The lead's profile moves on, so turns pinned to the current profile
    // conflict while the dispatched one keeps reading under the profile it was admitted with.
    await db()
      .update(schema.agents)
      .set({ profileVersion: '2' })
      .where(eq(schema.agents.id, lead.id))
    await expectParity(
      'repinned',
      workspace.id,
      topic.id,
      direct,
      [...group, foreign, missing],
      directPrincipals
    )

    // Phase 4: the direct topic is archived.
    const [topicRow] = await db()
      .select({ version: schema.channels.version })
      .from(schema.channels)
      .where(and(eq(schema.channels.id, topic.id), eq(schema.channels.workspaceId, workspace.id)))
    await archiveChannel(db(), workspace.id, topic.id, owner, topicRow!.version)
    await expectParity(
      'archived',
      workspace.id,
      topic.id,
      direct,
      [...group, foreign, missing],
      directPrincipals
    )

    // The fixture reaches every outcome, so equality is not two refusals agreeing.
    expect(seen.get('readable')).toBeGreaterThan(0)
    expect(seen.get('Lead turn unavailable')).toBeGreaterThan(0)
    expect(seen.get('Lead turn version conflict')).toBeGreaterThan(0)
    expect(atOnceReads.get(topic.id)).toBeGreaterThan(0)
    expect(atOnceReads.get(channelId)).toBeGreaterThan(0)
  }, 240_000)

  test('a full page of twenty turns costs a fixed few statements', async () => {
    const owner = await user('count-owner')
    const { workspace } = await createWorkspaceWithOwner(db(), {
      idempotencyKey: crypto.randomUUID(),
      name: 'Lead count',
      owner,
    })
    const lead = await ensureWorkspaceLead(db(), workspace.id, owner)
    const topic = await createDirectAgentTopic(db(), workspace.id, lead.id, owner, {
      idempotencyKey: crypto.randomUUID(),
      title: 'Count',
    })
    for (let index = 0; index < 20; index += 1)
      await createLeadTurn(db(), workspace.id, topic.id, owner, {
        ...sealedBody(`turn ${index}`, 'prompt'),
        idempotencyKey: crypto.randomUUID(),
      })
    const tally = { statements: 0 }
    const listed = await listRecentLeadTurnsForChannel(
      countingStatements(db(), tally),
      workspace.id,
      topic.id,
      owner,
      20
    )
    expect(listed).toHaveLength(20)
    // A savepoint per turn that locked the channel again made this page 227 statements.
    expect(tally.statements).toBe(11)
  }, 120_000)

  // The one statement that records a running group turn's status proves the turn as it writes. Each
  // case changes one thing the full proof asks for, in a transaction that is rolled back.
  test('a group turn’s recorded status is proved in one statement only where the full proof says yes', async () => {
    const owner = await user('bind-owner')
    const member = await user('bind-member')
    const { workspace } = await createWorkspaceWithOwner(db(), {
      idempotencyKey: crypto.randomUUID(),
      name: 'Lead bind',
      owner,
    })
    await addWorkspaceMembership(db(), workspace.id, member, 'admin')
    const lead = await ensureWorkspaceLead(db(), workspace.id, owner)
    const channelId = crypto.randomUUID()
    await createGroupChannelWithGrants(db(), workspace.id, owner, {
      candidates: groupCreationCandidatesFromGrants(workspace.id, {
        audienceGrants: [
          audience(channelId, owner, 'gra_owner'),
          audience(channelId, member, 'gra_member'),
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
      now: NOW,
      title: 'Group bind',
    })
    const { leadTurn } = await postGroupChannelMessage(
      db(),
      workspace.id,
      channelId,
      member,
      member,
      {
        lead: { ...sealedBody('member asks', 'prompt'), idempotencyKey: crypto.randomUUID() },
        mode: 'lead',
      },
      { now: new Date().toISOString() }
    )
    const { intentId } = leadTurn
    const { pin } = await leadTurnRuntimePin(db(), workspace.id, intentId)
    await prepareLeadTurnRuntime(db(), workspace.id, intentId, member, pin)
    await markLeadTurnDispatchPending(db(), workspace.id, intentId, member, pin)

    const rolledBack = new Error('rolled back')
    /** What each proof answers after `change`. */
    async function proofs(
      change: (tx: AgentHqTransaction) => Promise<unknown>,
      principal: UserPrincipalRef = member,
      database = db()
    ) {
      let atOnce: boolean | undefined
      let full: boolean | undefined
      await database
        .transaction(async (tx) => {
          await change(tx)
          const [row] = await tx
            .select({
              proved: sql<boolean>`${groupDispatchedTurnProof(tx, workspace.id, intentId, principal)}`,
            })
            .from(schema.leadTurnRuntime)
            .where(eq(schema.leadTurnRuntime.intentId, intentId))
          atOnce = row!.proved
          full = await withHistoricalLeadTurn(
            tx,
            workspace.id,
            intentId,
            principal,
            'bind',
            async () => true
          ).catch(() => false)
          throw rolledBack
        })
        .catch((error: unknown) => {
          if (error !== rolledBack) throw error
        })
      return { atOnce, full }
    }
    const { agents, channelParticipants, channels, messages, workspaceMemberships } = schema
    const { groupAdmissions, groupAudienceGrants, groupEnlistmentGrants } = schema
    const yes = { atOnce: true, full: true }
    const no = { atOnce: false, full: false }
    const past = new Date(Date.now() - 60_000).toISOString()
    const future = new Date(Date.now() + 600_000).toISOString()
    const ofUser = (table: typeof groupAudienceGrants | typeof groupAdmissions, id: string) =>
      and(eq(table.channelId, channelId), eq(table.userId, id))
    const audienceGrant =
      (set: Partial<typeof groupAudienceGrants.$inferInsert>) => (tx: AgentHqTransaction) =>
        tx.update(groupAudienceGrants).set(set).where(ofUser(groupAudienceGrants, member.userId))
    const enlistment =
      (set: Partial<typeof groupEnlistmentGrants.$inferInsert>) => (tx: AgentHqTransaction) =>
        tx
          .update(groupEnlistmentGrants)
          .set(set)
          .where(eq(groupEnlistmentGrants.channelId, channelId))
    const agent = (set: Partial<typeof agents.$inferInsert>) => (tx: AgentHqTransaction) =>
      tx.update(agents).set(set).where(eq(agents.id, lead.id))
    const channel = (set: Partial<typeof channels.$inferInsert>) => (tx: AgentHqTransaction) =>
      tx.update(channels).set(set).where(eq(channels.id, channelId))

    expect(await proofs(async () => undefined)).toEqual(yes)
    // A run keeps the profile it was admitted with, and a plain member's own group turn is theirs.
    expect(await proofs(agent({ profileVersion: '2' }))).toEqual(yes)
    expect(
      await proofs((tx) =>
        tx
          .update(workspaceMemberships)
          .set({ role: 'member' })
          .where(eq(workspaceMemberships.userId, member.userId))
      )
    ).toEqual(yes)
    expect(await proofs(audienceGrant({ expiresAt: future }))).toEqual(yes)
    // Only the turn's own actor records it, the workspace owner included.
    expect(await proofs(async () => undefined, owner)).toEqual(no)

    const refused: Record<string, (tx: AgentHqTransaction) => Promise<unknown>> = {
      'grant revoked': audienceGrant({ revokedAt: past }),
      'grant expired': audienceGrant({ expiresAt: past }),
      'grant not issued yet': audienceGrant({ issuedAt: future }),
      'grant unreadable': audienceGrant({ issuedAt: 'not a time' }),
      'grant replaced': audienceGrant({ revision: 2 }),
      'grant of another person': audienceGrant({ userId: owner.userId }),
      'admission gone': (tx) =>
        tx.delete(groupAdmissions).where(ofUser(groupAdmissions, member.userId)),
      'admission of another group': (tx) =>
        tx
          .update(groupAdmissions)
          .set({ authGroupId: crypto.randomUUID() })
          .where(ofUser(groupAdmissions, member.userId)),
      'lead revoked': enlistment({ revokedAt: past }),
      'lead expired': enlistment({ expiresAt: past }),
      'lead replaced': enlistment({ revision: 2 }),
      'no longer the lead': agent({ isWorkspaceLead: false }),
      'member left the workspace': (tx) =>
        tx
          .delete(workspaceMemberships)
          .where(
            and(
              eq(workspaceMemberships.workspaceId, workspace.id),
              eq(workspaceMemberships.userId, member.userId)
            )
          ),
      'another person in the group left the workspace': (tx) =>
        tx
          .delete(workspaceMemberships)
          .where(
            and(
              eq(workspaceMemberships.workspaceId, workspace.id),
              eq(workspaceMemberships.userId, owner.userId)
            )
          ),
      'another audience': (tx) =>
        tx
          .delete(channelParticipants)
          .where(
            and(
              eq(channelParticipants.channelId, channelId),
              eq(channelParticipants.userId, owner.userId)
            )
          ),
      'another version': channel({ version: 99 }),
      'message deleted': (tx) =>
        tx
          .update(messages)
          .set({ deletedAt: new Date() })
          .where(eq(messages.id, leadTurn.messageId)),
    }
    for (const [label, change] of Object.entries(refused))
      expect([label, await proofs(change)]).toEqual([label, no])
    const quarantined = async (tx) => {
      // Only a migration writes this table, as its owner; the rollback turns its guard on again.
      await tx.execute(
        sql`alter table app.legacy_audience_quarantine disable trigger legacy_audience_quarantine_guard`
      )
      await tx.insert(schema.legacyAudienceQuarantine).values({
        channelId,
        observedAt: past,
        principalId: member.userId,
        principalKind: 'user',
        profile: 'test',
        reason: 'user_not_workspace_member',
        sourceChannelCreatedAt: past,
        sourceJoinedAt: past,
        sourceParticipantId: crypto.randomUUID(),
        sourceRowDigest: 'a'.repeat(64),
        sourceWorkspaceId: workspace.id,
        workspaceId: workspace.id,
      })
    }
    const owned = createDatabase(migrationUrl!)
    try {
      expect(await proofs(quarantined, member, owned.db)).toEqual(no)
    } finally {
      await owned.close()
    }
    // A revocation still to come is left to the full proof, which knows it is not in force yet.
    expect(await proofs(audienceGrant({ revokedAt: future }))).toEqual({
      atOnce: false,
      full: true,
    })
  }, 120_000)

  test('a status read is one statement, and answers as the three single reads do', async () => {
    const owner = await user('status-owner')
    const outsider = await user('status-outsider')
    const { workspace } = await createWorkspaceWithOwner(db(), {
      idempotencyKey: crypto.randomUUID(),
      name: 'Lead status',
      owner,
    })
    const lead = await ensureWorkspaceLead(db(), workspace.id, owner)
    const topic = await createDirectAgentTopic(db(), workspace.id, lead.id, owner, {
      idempotencyKey: crypto.randomUUID(),
      title: 'Status',
    })
    const admitted = await createLeadTurn(db(), workspace.id, topic.id, owner, {
      ...sealedBody('status', 'prompt'),
      idempotencyKey: crypto.randomUUID(),
    })
    const intentId = admitted.leadTurn.intentId
    const { pin } = await leadTurnRuntimePin(db(), workspace.id, intentId)
    await prepareLeadTurnRuntime(db(), workspace.id, intentId, owner, pin)
    await markLeadTurnDispatchPending(db(), workspace.id, intentId, owner, pin)

    const single = {
      authority: await resolveLeadTurnAuthority(db(), workspace.id, intentId, owner, 'read'),
      runtime: await readLeadTurnRuntime(db(), workspace.id, intentId, owner, 'read'),
      refusals: await readLeadPublicationRefusals(db(), workspace.id, intentId, owner),
    }
    expect(single.runtime?.state).toBe('dispatch_pending')
    expect(await readLeadTurnStatusRecord(db(), workspace.id, intentId, owner)).toEqual(single)
    // A reader outside the workspace is refused as the single reads refuse it.
    await expect(readLeadTurnStatusRecord(db(), workspace.id, intentId, outsider)).rejects.toThrow(
      'Lead turn unavailable'
    )

    // The driver's own statements, BEGIN and COMMIT included, for one warm read.
    const counted = createDatabase(connectionUrl!)
    const statements: string[] = []
    ;(counted.client.options as unknown as { debug: unknown }).debug = (
      _connection: unknown,
      statement: string
    ) => statements.push(statement)
    try {
      await readLeadTurnStatusRecord(counted.db, workspace.id, intentId, owner)
      statements.length = 0
      await readLeadTurnStatusRecord(counted.db, workspace.id, intentId, owner)
      expect(statements).toHaveLength(1)
    } finally {
      await counted.close()
    }
  })
})
