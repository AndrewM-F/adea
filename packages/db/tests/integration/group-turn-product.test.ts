import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { UserPrincipalRef } from '@adea-ai/types'
import { and, eq, sql } from 'drizzle-orm'

import { createAgent } from '../../src/agents'
import { createDatabase, type AgentHqDatabase, type DatabaseConnection } from '../../src/connection'
import {
  createGroupChannelWithGrants,
  groupCreationCandidatesFromGrants,
  listGroupChannelMessagesForUser,
  postGroupChannelMessage,
  postGroupChannelMessageInTransaction,
  revokeGroupGrant,
  setGroupChannelParticipantsWithGrants,
} from '../../src/group-channels'
import {
  claimAddressedTurn,
  loadAddressedTurns,
  supersedeAddressedTurns,
} from '../../src/group-turn-coordinator'
import {
  addressGroupTurn,
  cancelGroupTurn,
  listAddressedTurnsForUser,
  readGroupAddressRequest,
} from '../../src/group-turn-product'
import { createTemporaryUserSession } from '../../src/identity'
import { publishLeadChildTerminal } from '../../src/lead-child-publications'
import {
  markLeadTurnDispatchPending,
  observeLeadTurnRuntime,
  prepareLeadTurnRuntime,
  publishLeadTurnResult,
} from '../../src/lead-turn-runtime'
import * as schema from '../../src/schema'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'
import { waitsOnLock } from '../fixtures/database-waits'
import { sealedAnswer } from '../fixtures/sealed-answer'
import { sealedBody } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL
const ISSUED = '2026-10-01T00:00:00.000Z'
const NOW = '2026-10-08T12:00:00.000Z'

/** A query builder whose every call returns it again and whose await fails as a lost connection does. */
function lostWindowRead(): unknown {
  const lost: unknown = new Proxy(() => undefined, {
    get(_target, property) {
      if (property === 'then')
        return (_resolve: unknown, reject: (error: Error) => void) =>
          reject(new Error('connection terminated unexpectedly'))
      return () => lost
    },
  })
  return lost
}

/** The transaction with its turn reads failing as a lost connection does, after the group check. */
const failingWindow = (tx: object) =>
  new Proxy(tx, {
    get(target, property) {
      if (property === 'select')
        return (...args: unknown[]) => {
          const builder = Reflect.apply(Reflect.get(target, property), target, args) as object
          return new Proxy(builder, {
            get(query, method) {
              if (method !== 'from') return Reflect.get(query, method)
              return (table: unknown) =>
                table === schema.addressedAgentTurns
                  ? lostWindowRead()
                  : Reflect.apply(Reflect.get(query, method), query, [table])
            },
          })
        }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

function T(name: string, fn: () => Promise<void>) {
  test(name, fn, 60_000)
}

const audience = (channelId: string, participant: UserPrincipalRef, grantId: string) => ({
  expiresAt: null,
  grantId,
  groupId: channelId,
  issuedAt: ISSUED,
  participant,
  revision: 1,
  revokedAt: null,
})

const enlistment = (
  channelId: string,
  agentId: string,
  workspaceId: string,
  grantId: string,
  revision = 1
) => ({
  agent: { agentId, workspaceId },
  expiresAt: null,
  grantId,
  groupId: channelId,
  issuedAt: ISSUED,
  revision,
  revokedAt: null,
})

/**
 * The product surface over the durable coordinator: persisted-before-dispatch claims, duplicate and
 * reconnect convergence, current-authority rechecks, human priority, replay in committed order and the
 * single recorded response. Runs only with an isolated DATABASE_URL and the react-server condition.
 */
describe.skipIf(!connectionUrl)('addressed group turns through the product surface', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  async function user(label: string): Promise<UserPrincipalRef> {
    return (
      await createTemporaryUserSession(connection.db, {
        credentialDigest: `turn-product-${label}-${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 120_000),
      })
    ).principal
  }

  /** A group of the owner, a second human, a lead Agent and a non-lead Agent, with one human trigger. */
  async function fixture() {
    const owner = await user('owner')
    const member = await user('member')
    const outsider = await user('outsider')
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Turn product',
      owner,
    })
    await addWorkspaceMembership(connection.db, workspace.id, member, 'member')
    await addWorkspaceMembership(connection.db, workspace.id, outsider, 'member')
    const lead = await createAgent(connection.db, workspace.id, owner, {
      name: 'Lead',
      profileId: 'lead',
      profileVersion: '1',
    })
    await connection.db
      .update(schema.agents)
      .set({ isWorkspaceLead: true })
      .where(eq(schema.agents.id, lead.id))
    const helper = await createAgent(connection.db, workspace.id, owner, {
      name: 'Helper',
      profileId: 'lead',
      profileVersion: '1',
    })
    const channelId = crypto.randomUUID()
    await createGroupChannelWithGrants(connection.db, workspace.id, owner, {
      candidates: groupCreationCandidatesFromGrants(workspace.id, {
        audienceGrants: [
          audience(channelId, owner, 'gra_owner'),
          audience(channelId, member, 'gra_member'),
        ],
        enlistmentGrants: [
          enlistment(channelId, lead.id, workspace.id, 'gra_lead'),
          enlistment(channelId, helper.id, workspace.id, 'gra_helper'),
        ],
      }),
      channelId,
      idempotencyKey: crypto.randomUUID(),
      now: NOW,
      title: 'Group',
    })
    const post = (sender: UserPrincipalRef, text: string) =>
      postGroupChannelMessage(
        connection.db,
        workspace.id,
        channelId,
        sender,
        sender,
        { message: { ...sealedBody(text), idempotencyKey: crypto.randomUUID() }, mode: 'direct' },
        { now: NOW }
      )
    const trigger = await post(owner, 'please answer')
    return { channelId, helper, lead, member, outsider, owner, post, trigger, workspace }
  }

  type Fixture = Awaited<ReturnType<typeof fixture>>
  const input = (f: Fixture, agentId: string, dispatchRevision = 1) => ({
    agentId,
    dispatchRevision,
    triggerMessageId: f.trigger.id,
  })
  const address = (f: Fixture, agentId: string, dispatchRevision = 1, principal = f.owner) =>
    addressGroupTurn(
      connection.db,
      f.workspace.id,
      f.channelId,
      principal,
      input(f, agentId, dispatchRevision)
    )
  const setRole = (f: Fixture, role: 'admin' | 'member') =>
    connection.db
      .update(schema.workspaceMemberships)
      .set({ role })
      .where(
        and(
          eq(schema.workspaceMemberships.workspaceId, f.workspace.id),
          eq(schema.workspaceMemberships.userId, f.member.userId)
        )
      )
  /** A plain member's turn: they asked as an admin and were made a member since. */
  const askedBeforeDemotion = async (
    f: Fixture,
    requestedPayer?: Parameters<typeof addressGroupTurn>[4]['requestedPayer']
  ) => {
    const own = await f.post(f.member, 'lead, please answer')
    await setRole(f, 'admin')
    const asked = await addressGroupTurn(connection.db, f.workspace.id, f.channelId, f.member, {
      agentId: f.lead.id,
      dispatchRevision: 1,
      ...(requestedPayer ? { requestedPayer } : {}),
      triggerMessageId: own.id,
    })
    await setRole(f, 'member')
    return { asked, own }
  }
  const intentCount = async (f: Fixture) =>
    (
      await connection.db
        .select({ id: schema.leadTurnIntents.id })
        .from(schema.leadTurnIntents)
        .where(eq(schema.leadTurnIntents.workspaceId, f.workspace.id))
    ).length
  const claimCount = async (f: Fixture) =>
    (await loadAddressedTurns(connection.db, f.workspace.id, f.channelId)).length

  T('a claim inside a caller transaction rolls back with the enclosing write', async () => {
    const f = await fixture()
    const abort = new Error('abort enclosing transaction')
    await expect(
      connection.db.transaction(async (tx) => {
        await claimAddressedTurn(tx, f.workspace.id, f.owner, {
          ...input(f, f.lead.id),
          channelId: f.channelId,
          addressedBy: { kind: 'user', userId: f.owner.userId },
        })
        throw abort
      })
    ).rejects.toBe(abort)
    expect(await claimCount(f)).toBe(0)
  })

  T(
    'an explicit group request commits the message and retains each admission outcome',
    async () => {
      const f = await fixture()
      const missingAgent = crypto.randomUUID()
      const request = {
        message: {
          ...sealedBody('Please review'),
          idempotencyKey: crypto.randomUUID(),
          groupAddressRequest: {
            schemaVersion: 'group-address/v1' as const,
            agentIds: [f.lead.id, missingAgent],
          },
        },
        mode: 'direct' as const,
      }
      const posted = await postGroupChannelMessage(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.owner,
        f.owner,
        request
      )
      const repeated = await postGroupChannelMessage(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.owner,
        f.owner,
        request
      )
      expect(repeated.id).toBe(posted.id)
      const ownHistory = await listGroupChannelMessagesForUser(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.owner,
        {}
      )
      const otherHistory = await listGroupChannelMessagesForUser(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.member,
        {}
      )
      expect(
        ownHistory.messages.find((item) => item.id === posted.id)?.hasGroupAddressRequest
      ).toBe(true)
      expect(
        otherHistory.messages.find((item) => item.id === posted.id)?.hasGroupAddressRequest
      ).toBeUndefined()
      expect(
        ownHistory.messages.find((item) => item.id === f.trigger.id)?.hasGroupAddressRequest
      ).toBeUndefined()
      const records = await connection.db
        .select()
        .from(schema.groupAddressRequests)
        .where(eq(schema.groupAddressRequests.messageId, posted.id))
      expect(records).toHaveLength(1)
      expect(records[0]!.outcomes).toEqual([
        { agentId: f.lead.id, status: 'pending', turnId: expect.any(String) },
        { agentId: missingAgent, status: 'unavailable' },
      ])
      expect(
        (
          await readGroupAddressRequest(
            connection.db,
            f.workspace.id,
            f.channelId,
            posted.id,
            f.owner
          )
        )?.outcomes
      ).toEqual(records[0]!.outcomes)
      expect(
        await readGroupAddressRequest(
          connection.db,
          f.workspace.id,
          f.channelId,
          posted.id,
          f.member
        )
      ).toBeNull()
      expect(await claimCount(f)).toBe(1)
      const admitted = await addressGroupTurn(connection.db, f.workspace.id, f.channelId, f.owner, {
        agentId: f.lead.id,
        dispatchRevision: 1,
        triggerMessageId: posted.id,
      })
      expect(admitted.dispatch).toBe('admitted')
      expect(
        (
          await readGroupAddressRequest(
            connection.db,
            f.workspace.id,
            f.channelId,
            posted.id,
            f.owner
          )
        )?.outcomes[0]
      ).toMatchObject({ status: 'admitted', turnId: admitted.turn.id })
      await expect(
        addressGroupTurn(connection.db, f.workspace.id, f.channelId, f.owner, {
          agentId: missingAgent,
          dispatchRevision: 1,
          triggerMessageId: posted.id,
        })
      ).rejects.toMatchObject({ reason: 'turn_agent_not_enlisted' })
      await expect(
        postGroupChannelMessage(connection.db, f.workspace.id, f.channelId, f.owner, f.owner, {
          ...request,
          message: {
            ...request.message,
            groupAddressRequest: { ...request.message.groupAddressRequest, agentIds: [f.lead.id] },
          },
        })
      ).rejects.toThrow('Message idempotency conflict')
    }
  )

  T(
    'aborting the enclosing post leaves neither the message nor its request and claim',
    async () => {
      const f = await fixture()
      let messageId = ''
      const abort = new Error('abort post')
      await expect(
        connection.db.transaction(async (tx) => {
          const result = await postGroupChannelMessageInTransaction(
            tx,
            f.workspace.id,
            f.channelId,
            f.owner,
            f.owner,
            {
              mode: 'direct',
              message: {
                ...sealedBody('atomic'),
                idempotencyKey: crypto.randomUUID(),
                groupAddressRequest: { schemaVersion: 'group-address/v1', agentIds: [f.lead.id] },
              },
            }
          )
          messageId = result.id
          throw abort
        })
      ).rejects.toBe(abort)
      expect(
        await connection.db.select().from(schema.messages).where(eq(schema.messages.id, messageId))
      ).toHaveLength(0)
      expect(
        await connection.db
          .select()
          .from(schema.groupAddressRequests)
          .where(eq(schema.groupAddressRequests.messageId, messageId))
      ).toHaveLength(0)
      expect(await claimCount(f)).toBe(0)
    }
  )

  async function addOutsiderAfterTrigger(f: Fixture) {
    const [channel] = await connection.db
      .select({ version: schema.channels.version })
      .from(schema.channels)
      .where(eq(schema.channels.id, f.channelId))
      .limit(1)
    if (!channel) throw new Error('Test channel missing')
    await setGroupChannelParticipantsWithGrants(
      connection.db,
      f.workspace.id,
      f.channelId,
      f.owner,
      {
        candidates: groupCreationCandidatesFromGrants(f.workspace.id, {
          audienceGrants: [
            audience(f.channelId, f.owner, 'gra_owner'),
            audience(f.channelId, f.member, 'gra_member'),
            audience(f.channelId, f.outsider, 'gra_outsider'),
          ],
          enlistmentGrants: [
            enlistment(f.channelId, f.lead.id, f.workspace.id, 'gra_lead'),
            enlistment(f.channelId, f.helper.id, f.workspace.id, 'gra_helper'),
          ],
        }),
        expectedVersion: channel.version,
        now: new Date().toISOString(),
      }
    )
  }

  async function insertReplayTurns(
    f: Fixture,
    count: number,
    triggerMessageIdAt: (index: number) => string,
    { idPrefix = crypto.randomUUID().slice(0, 24), startIndex = 0 } = {}
  ) {
    const createdAt = new Date(NOW)
    const rows = Array.from({ length: count }, (_, index) => {
      const sequence = startIndex + index
      const revision = sequence + 1
      const triggerMessageId = triggerMessageIdAt(sequence)
      return {
        addresserUserId: f.owner.userId,
        addressedLabel: `${f.workspace.id}:${f.helper.id}`,
        agentId: f.helper.id,
        causalId: `turn:${triggerMessageId}:${f.helper.id}:${revision}`,
        channelId: f.channelId,
        createdAt,
        depth: 0,
        dispatchRevision: revision,
        id: `${idPrefix}${sequence.toString(16).padStart(12, '0')}`,
        intentId: null,
        maxDepth: 2,
        maxTurns: 8,
        parentTurnId: null,
        responseMessageId: null,
        state: 'claimed',
        triggerMessageId,
        updatedAt: createdAt,
        workspaceId: f.workspace.id,
      }
    })
    await connection.db.insert(schema.addressedAgentTurns).values(rows)
    return rows
  }

  /** Drives a dispatched lead intent through the runtime path to `state` and returns its binding. */
  async function drive(
    f: Fixture,
    intentId: string,
    state: 'running' | 'completed',
    actor: UserPrincipalRef = f.owner
  ) {
    const [canonicalWorkspace] = await connection.db
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, f.workspace.id))
    const execution = crypto
      .randomUUID()
      .replaceAll('-', '')
      .slice(0, 26)
      .toUpperCase()
      .replace(/[ILOU]/g, '0')
    const pin = {
      attemptId: `att_${execution}`,
      executionId: `exe_${execution}`,
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      intentId,
      preparationRef: `prep_${crypto.randomUUID().replaceAll('-', '')}`,
      selectionRef: `msel_${crypto.randomUUID().replaceAll('-', '')}`,
      selectionRevision: 1,
      workspaceId: canonicalWorkspace!.controlPlaneWorkspaceId,
    }
    const binding = {
      attemptId: pin.attemptId,
      dispatchId: `dispatch_${crypto.randomUUID().replaceAll('-', '')}`,
      executionId: pin.executionId,
      intentId,
      runtimeSessionId: `ses_${execution}`,
    }
    await prepareLeadTurnRuntime(connection.db, f.workspace.id, intentId, actor, pin)
    await markLeadTurnDispatchPending(connection.db, f.workspace.id, intentId, actor, pin)
    await observeLeadTurnRuntime(connection.db, f.workspace.id, intentId, actor, {
      ...binding,
      observedAt: new Date().toISOString(),
      state,
    })
    return binding
  }

  /** Drives a dispatched lead intent through the existing runtime path to a publishable result. */
  async function complete(
    f: Fixture,
    intentId: string,
    database: AgentHqDatabase = connection.db,
    actor: UserPrincipalRef = f.owner
  ) {
    const binding = await drive(f, intentId, 'completed', actor)
    return () =>
      publishLeadTurnResult(
        database,
        f.workspace.id,
        intentId,
        actor,
        binding,
        sealedAnswer('The answer'),
        async () => {}
      )
  }

  T(
    'persists causal ID, recipient, revision and budget, admits the lead, and converges on replay',
    async () => {
      const f = await fixture()
      const first = await address(f, f.lead.id)
      expect(first.created).toBe(true)
      expect(first.dispatch).toBe('admitted')
      expect(first.turn).toMatchObject({
        addressedLabel: `${f.workspace.id}:${f.lead.id}`,
        addresserUserId: f.owner.userId,
        agentId: f.lead.id,
        budget: { maxDepth: 2, maxTurns: 8 },
        causalId: `turn:${f.trigger.id}:${f.lead.id}:1`,
        channelId: f.channelId,
        depth: 0,
        dispatchRevision: 1,
        dispatched: true,
        parentTurnId: null,
        responseMessageId: null,
        state: 'dispatching',
        triggerMessageId: f.trigger.id,
      })
      expect(first.turn.leadTurnIntentId).not.toBeNull()
      // A reconnect re-submitting the same request converges on the same turn and the same intent.
      const second = await address(f, f.lead.id)
      expect(second.created).toBe(false)
      expect(second.turn.id).toBe(first.turn.id)
      expect(second.turn.leadTurnIntentId).toBe(first.turn.leadTurnIntentId)
      expect(await claimCount(f)).toBe(1)
      expect(await intentCount(f)).toBe(1)
      // A new revision is a new slot; it never reuses or forks the first.
      const revised = await address(f, f.lead.id, 2)
      expect(revised.created).toBe(true)
      expect(revised.turn.id).not.toBe(first.turn.id)
      expect(await claimCount(f)).toBe(2)
    }
  )

  T('concurrent duplicate submissions create one claim and one intent', async () => {
    const f = await fixture()
    const results = await Promise.all(Array.from({ length: 6 }, () => address(f, f.lead.id)))
    expect(results.filter((result) => result.created)).toHaveLength(1)
    expect(new Set(results.map((result) => result.turn.id)).size).toBe(1)
    expect(await claimCount(f)).toBe(1)
    expect(await intentCount(f)).toBe(1)
  })

  T('a revoked recipient is retained as unavailable and a non-lead retry is recorded', async () => {
    const f = await fixture()
    await revokeGroupGrant(connection.db, f.workspace.id, f.channelId, f.owner, {
      grantId: 'gra_lead',
      kind: 'enlistment',
      revokedAt: new Date().toISOString(),
    })
    const posted = await postGroupChannelMessage(
      connection.db,
      f.workspace.id,
      f.channelId,
      f.owner,
      f.owner,
      {
        mode: 'direct',
        message: {
          ...sealedBody('review'),
          idempotencyKey: crypto.randomUUID(),
          groupAddressRequest: {
            schemaVersion: 'group-address/v1',
            agentIds: [f.lead.id, f.helper.id],
          },
        },
      }
    )
    const prior = await readGroupAddressRequest(
      connection.db,
      f.workspace.id,
      f.channelId,
      posted.id,
      f.owner
    )
    expect(prior?.outcomes).toMatchObject([{ status: 'unavailable' }, { status: 'pending' }])
    const result = await addressGroupTurn(connection.db, f.workspace.id, f.channelId, f.owner, {
      agentId: f.helper.id,
      dispatchRevision: 1,
      triggerMessageId: posted.id,
    })
    expect(result.dispatch).toBe('not_lead')
    expect(
      (
        await readGroupAddressRequest(
          connection.db,
          f.workspace.id,
          f.channelId,
          posted.id,
          f.owner
        )
      )?.outcomes
    ).toMatchObject([{ status: 'unavailable' }, { status: 'not_lead' }])
    await revokeGroupGrant(connection.db, f.workspace.id, f.channelId, f.owner, {
      grantId: 'gra_owner',
      kind: 'audience',
      revokedAt: new Date().toISOString(),
    })
    await expect(
      readGroupAddressRequest(connection.db, f.workspace.id, f.channelId, posted.id, f.owner)
    ).rejects.toThrow()
  })

  T('request disclosure holds the audience grant until the read completes', async () => {
    const f = await fixture()
    const posted = await postGroupChannelMessage(
      connection.db,
      f.workspace.id,
      f.channelId,
      f.owner,
      f.owner,
      {
        mode: 'direct',
        message: {
          ...sealedBody('review'),
          idempotencyKey: crypto.randomUUID(),
          groupAddressRequest: { schemaVersion: 'group-address/v1', agentIds: [f.lead.id] },
        },
      }
    )
    const locked = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const read = readGroupAddressRequest(
      connection.db,
      f.workspace.id,
      f.channelId,
      posted.id,
      f.owner,
      {
        afterAuthorityLocks: async () => {
          locked.resolve()
          await release.promise
        },
      }
    )
    await locked.promise
    const revoke = revokeGroupGrant(connection.db, f.workspace.id, f.channelId, f.owner, {
      grantId: 'gra_owner',
      kind: 'audience',
      revokedAt: new Date().toISOString(),
    })
    try {
      expect(await waitsOnLock(connection.db, revoke, 'the revocation behind the read')).toBe(true)
    } finally {
      release.resolve()
    }
    expect((await read)?.outcomes).toMatchObject([{ status: 'pending' }])
    expect((await revoke).revoked).toBe(true)
    await expect(
      readGroupAddressRequest(connection.db, f.workspace.id, f.channelId, posted.id, f.owner)
    ).rejects.toThrow('Message unavailable')
  })

  T('request disclosure fails when the sender grant expires during the read', async () => {
    const f = await fixture()
    const posted = await postGroupChannelMessage(
      connection.db,
      f.workspace.id,
      f.channelId,
      f.owner,
      f.owner,
      {
        mode: 'direct',
        message: {
          ...sealedBody('review'),
          idempotencyKey: crypto.randomUUID(),
          groupAddressRequest: { schemaVersion: 'group-address/v1', agentIds: [f.lead.id] },
        },
      }
    )
    const now = Date.now()
    await connection.db
      .update(schema.groupAudienceGrants)
      .set({ expiresAt: new Date(now + 60_000).toISOString() })
      .where(
        and(
          eq(schema.groupAudienceGrants.channelId, f.channelId),
          eq(schema.groupAudienceGrants.grantId, 'gra_owner')
        )
      )
    let expired = false
    await expect(
      readGroupAddressRequest(connection.db, f.workspace.id, f.channelId, posted.id, f.owner, {
        clock: () => new Date(now + (expired ? 120_000 : 0)).toISOString(),
        afterAuthorityLocks: async () => {
          expired = true
        },
      })
    ).rejects.toThrow('Message unavailable')
  })

  T(
    'sender expiry before the final post check rolls back the message, request and claims',
    async () => {
      const f = await fixture()
      const now = Date.now()
      const expiresAt = new Date(now + 60_000).toISOString()
      await connection.db
        .update(schema.groupAudienceGrants)
        .set({ expiresAt })
        .where(
          and(
            eq(schema.groupAudienceGrants.channelId, f.channelId),
            eq(schema.groupAudienceGrants.grantId, 'gra_owner')
          )
        )
      let clockReads = 0
      const idempotencyKey = crypto.randomUUID()
      await expect(
        postGroupChannelMessage(
          connection.db,
          f.workspace.id,
          f.channelId,
          f.owner,
          f.owner,
          {
            mode: 'direct',
            message: {
              ...sealedBody('expiry'),
              idempotencyKey,
              groupAddressRequest: { schemaVersion: 'group-address/v1', agentIds: [f.lead.id] },
            },
          },
          { clock: () => new Date(now + (++clockReads >= 4 ? 120_000 : 0)).toISOString() }
        )
      ).rejects.toThrow('Channel unavailable')
      expect(
        await connection.db
          .select()
          .from(schema.messages)
          .where(
            and(
              eq(schema.messages.channelId, f.channelId),
              eq(schema.messages.idempotencyKey, idempotencyKey)
            )
          )
      ).toHaveLength(0)
      expect(await claimCount(f)).toBe(0)
    }
  )

  T('recipient expiry before commit preserves the message and records a refusal', async () => {
    const f = await fixture()
    const now = Date.now()
    await connection.db
      .update(schema.groupEnlistmentGrants)
      .set({ expiresAt: new Date(now + 60_000).toISOString() })
      .where(
        and(
          eq(schema.groupEnlistmentGrants.channelId, f.channelId),
          eq(schema.groupEnlistmentGrants.grantId, 'gra_lead')
        )
      )
    let reads = 0
    const posted = await postGroupChannelMessage(
      connection.db,
      f.workspace.id,
      f.channelId,
      f.owner,
      f.owner,
      {
        mode: 'direct',
        message: {
          ...sealedBody('expiry'),
          idempotencyKey: crypto.randomUUID(),
          groupAddressRequest: { schemaVersion: 'group-address/v1', agentIds: [f.lead.id] },
        },
      },
      { clock: () => new Date(now + (++reads >= 5 ? 120_000 : 0)).toISOString() }
    )
    expect(
      (
        await readGroupAddressRequest(
          connection.db,
          f.workspace.id,
          f.channelId,
          posted.id,
          f.owner
        )
      )?.outcomes
    ).toEqual([{ agentId: f.lead.id, status: 'unavailable' }])
    expect(await claimCount(f)).toBe(0)
  })

  T('a malformed retained request cannot disclose extra stored fields', async () => {
    const f = await fixture()
    const posted = await postGroupChannelMessage(
      connection.db,
      f.workspace.id,
      f.channelId,
      f.owner,
      f.owner,
      {
        mode: 'direct',
        message: {
          ...sealedBody('review'),
          idempotencyKey: crypto.randomUUID(),
          groupAddressRequest: { schemaVersion: 'group-address/v1', agentIds: [f.lead.id] },
        },
      }
    )
    await connection.db
      .update(schema.groupAddressRequests)
      .set({
        outcomes: [
          { agentId: f.lead.id, status: 'unavailable', privateDetail: 'do not disclose' },
        ] as never,
      })
      .where(eq(schema.groupAddressRequests.messageId, posted.id))
    await expect(
      readGroupAddressRequest(connection.db, f.workspace.id, f.channelId, posted.id, f.owner)
    ).rejects.toThrow('Message unavailable')
  })

  T('a non-lead Agent keeps its claim but nothing is dispatched', async () => {
    const f = await fixture()
    const result = await address(f, f.helper.id)
    expect(result).toMatchObject({
      created: true,
      dispatch: 'not_lead',
      turn: { dispatched: false, leadTurnIntentId: null, state: 'claimed' },
    })
    expect((await address(f, f.helper.id)).created).toBe(false)
    expect(await claimCount(f)).toBe(1)
    expect(await intentCount(f)).toBe(0)
  })

  T('revoked or stale authority produces no claim and no dispatch', async () => {
    const f = await fixture()
    // The Agent's enlistment is revoked: the request is refused before any write.
    await revokeGroupGrant(connection.db, f.workspace.id, f.channelId, f.owner, {
      grantId: 'gra_lead',
      kind: 'enlistment',
      revokedAt: new Date().toISOString(),
    })
    await expect(address(f, f.lead.id)).rejects.toMatchObject({
      name: 'AddressedTurnError',
      reason: 'turn_agent_revoked',
    })
    expect(await claimCount(f)).toBe(0)
    expect(await intentCount(f)).toBe(0)
    // The addresser's own audience grant is revoked: the group reads as unavailable to them.
    await revokeGroupGrant(connection.db, f.workspace.id, f.channelId, f.owner, {
      grantId: 'gra_member',
      kind: 'audience',
      revokedAt: new Date().toISOString(),
    })
    await expect(address(f, f.helper.id, 1, f.member)).rejects.toThrow('Channel unavailable')
    // A workspace member who was never admitted gets the same answer.
    await expect(address(f, f.helper.id, 1, f.outsider)).rejects.toThrow('Channel unavailable')
    expect(await claimCount(f)).toBe(0)
    expect(await intentCount(f)).toBe(0)
    // Replay is gated the same way.
    await expect(
      listAddressedTurnsForUser(connection.db, f.workspace.id, f.channelId, f.member)
    ).rejects.toThrow('Channel unavailable')
  })

  T('a duplicate after the addresser lost authority returns nothing retained', async () => {
    const f = await fixture()
    const first = await address(f, f.lead.id, 1, f.owner)
    expect(first.created).toBe(true)
    await revokeGroupGrant(connection.db, f.workspace.id, f.channelId, f.owner, {
      grantId: 'gra_owner',
      kind: 'audience',
      revokedAt: new Date().toISOString(),
    })
    await expect(address(f, f.lead.id, 1, f.owner)).rejects.toThrow('Channel unavailable')
    expect(await claimCount(f)).toBe(1)
    expect(await intentCount(f)).toBe(1)
  })

  T(
    'a plain member in the group is refused by name before anything is recorded; an admin is not',
    async () => {
      const f = await fixture()
      const own = await f.post(f.member, 'lead, please answer')
      const ask = () =>
        addressGroupTurn(connection.db, f.workspace.id, f.channelId, f.member, {
          agentId: f.lead.id,
          dispatchRevision: 1,
          triggerMessageId: own.id,
        })
      await expect(ask()).rejects.toMatchObject({
        name: 'AddressedTurnError',
        reason: 'turn_runtime_not_permitted',
      })
      expect(await claimCount(f)).toBe(0)
      expect(await intentCount(f)).toBe(0)
      await setRole(f, 'admin')
      expect((await ask()).dispatch).toBe('admitted')
    }
  )

  T(
    'a turn runs as the person who asked, who may finish it after becoming a plain member',
    async () => {
      const f = await fixture()
      const { asked, own } = await askedBeforeDemotion(f, { fundingSource: 'byo_api' })
      expect(asked.dispatch).toBe('admitted')
      expect(asked.turn.addresserUserId).toBe(f.member.userId)
      const [intent] = await connection.db
        .select()
        .from(schema.leadTurnIntents)
        .where(eq(schema.leadTurnIntents.id, asked.turn.leadTurnIntentId!))
      // The asker is the turn's actor and payer chooser: nothing runs as the Agent's owner.
      expect(intent).toMatchObject({
        actorUserId: f.member.userId,
        requestedFundingSource: 'byo_api',
      })
      // The owner cannot drive the asker's turn; the asker can, end to end.
      await expect(drive(f, intent!.id, 'running')).rejects.toThrow()
      const messageId = await (await complete(f, intent!.id, connection.db, f.member))()
      const [published] = await connection.db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, messageId))
      expect(published).toMatchObject({
        replyToMessageId: own.id,
        senderAgentId: f.lead.id,
        senderKind: 'agent',
      })
      // The group admission grants nothing workspace-wide: no lead turn outside this group.
      const membership = await connection.db
        .select({ role: schema.workspaceMemberships.role })
        .from(schema.workspaceMemberships)
        .where(
          and(
            eq(schema.workspaceMemberships.workspaceId, f.workspace.id),
            eq(schema.workspaceMemberships.userId, f.member.userId)
          )
        )
      expect(membership).toEqual([{ role: 'member' }])
    }
  )

  T('a member removed from the group can no longer ask, and is refused typed', async () => {
    const f = await fixture()
    const own = await f.post(f.member, 'lead, please answer')
    await revokeGroupGrant(connection.db, f.workspace.id, f.channelId, f.owner, {
      grantId: 'gra_member',
      kind: 'audience',
      revokedAt: new Date().toISOString(),
    })
    await expect(
      addressGroupTurn(connection.db, f.workspace.id, f.channelId, f.member, {
        agentId: f.lead.id,
        dispatchRevision: 1,
        triggerMessageId: own.id,
      })
    ).rejects.toThrow('Channel unavailable')
    // A workspace member never admitted to the group cannot ask either.
    await expect(
      addressGroupTurn(connection.db, f.workspace.id, f.channelId, f.outsider, {
        agentId: f.lead.id,
        dispatchRevision: 1,
        triggerMessageId: own.id,
      })
    ).rejects.toThrow('Channel unavailable')
    expect(await claimCount(f)).toBe(0)
    expect(await intentCount(f)).toBe(0)
  })

  T('taking a person out of the group ends their live turns, and nobody else’s', async () => {
    for (const remove of ['revoke', 'roster'] as const) {
      const f = await fixture()
      const { asked: theirs } = await askedBeforeDemotion(f)
      const ours = await address(f, f.lead.id)
      if (remove === 'revoke')
        await revokeGroupGrant(connection.db, f.workspace.id, f.channelId, f.owner, {
          grantId: 'gra_member',
          kind: 'audience',
          revokedAt: new Date().toISOString(),
        })
      else {
        const [channel] = await connection.db
          .select({ version: schema.channels.version })
          .from(schema.channels)
          .where(eq(schema.channels.id, f.channelId))
        await setGroupChannelParticipantsWithGrants(
          connection.db,
          f.workspace.id,
          f.channelId,
          f.owner,
          {
            candidates: groupCreationCandidatesFromGrants(f.workspace.id, {
              audienceGrants: [
                audience(f.channelId, f.owner, 'gra_owner'),
                audience(f.channelId, f.outsider, 'gra_outsider'),
              ],
              enlistmentGrants: [
                enlistment(f.channelId, f.lead.id, f.workspace.id, 'gra_lead'),
                enlistment(f.channelId, f.helper.id, f.workspace.id, 'gra_helper'),
              ],
            }),
            expectedVersion: channel!.version,
            now: new Date().toISOString(),
          }
        )
      }
      const states = new Map(
        (await loadAddressedTurns(connection.db, f.workspace.id, f.channelId)).map((turn) => [
          turn.id,
          turn.state,
        ])
      )
      expect(states.get(theirs.turn.id)).toBe('cancelled')
      expect(['claimed', 'dispatching']).toContain(states.get(ours.turn.id)!)
    }
  })

  T(
    'a connection lost right after a revocation leaves no turn of that person waiting',
    async () => {
      const f = await fixture()
      const { asked } = await askedBeforeDemotion(f)
      // The statement after the commit never arrives.
      const lost = new Proxy(connection.db, {
        get: (target, property, receiver) =>
          property === 'update' ? lostWindowRead : Reflect.get(target, property, receiver),
      })
      await expect(
        revokeGroupGrant(lost, f.workspace.id, f.channelId, f.owner, {
          grantId: 'gra_member',
          kind: 'audience',
          revokedAt: new Date().toISOString(),
        })
      ).rejects.toThrow('connection terminated unexpectedly')
      const [turn] = await connection.db
        .select({ state: schema.addressedAgentTurns.state })
        .from(schema.addressedAgentTurns)
        .where(eq(schema.addressedAgentTurns.id, asked.turn.id))
      expect(turn!.state).toBe('cancelled')
    }
  )

  T("a member's late result after their removal is held, never published", async () => {
    const f = await fixture()
    const { asked } = await askedBeforeDemotion(f)
    const publish = await complete(f, asked.turn.leadTurnIntentId!, connection.db, f.member)
    await revokeGroupGrant(connection.db, f.workspace.id, f.channelId, f.owner, {
      grantId: 'gra_member',
      kind: 'audience',
      revokedAt: new Date().toISOString(),
    })
    await expect(publish()).rejects.toThrow()
    const answers = await connection.db
      .select({ id: schema.messages.id })
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.channelId, f.channelId),
          eq(schema.messages.senderAgentId, f.lead.id)
        )
      )
    expect(answers).toHaveLength(0)
  })

  T('a participant who is not the trigger author cannot address from it', async () => {
    const f = await fixture()
    await expect(address(f, f.helper.id, 1, f.member)).rejects.toMatchObject({
      name: 'AddressedTurnError',
      reason: 'turn_trigger_forged',
    })
    expect(await claimCount(f)).toBe(0)
  })

  T(
    'only the sender can recover and retry an explicit request, including against managers',
    async () => {
      const f = await fixture()
      const posted = await postGroupChannelMessage(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.member,
        f.member,
        {
          mode: 'direct',
          message: {
            ...sealedBody('please review'),
            idempotencyKey: crypto.randomUUID(),
            groupAddressRequest: { schemaVersion: 'group-address/v1', agentIds: [f.lead.id] },
          },
        }
      )
      expect(
        await readGroupAddressRequest(
          connection.db,
          f.workspace.id,
          f.channelId,
          posted.id,
          f.owner
        )
      ).toBeNull()
      const retry = { agentId: f.lead.id, dispatchRevision: 1, triggerMessageId: posted.id }
      await expect(
        addressGroupTurn(connection.db, f.workspace.id, f.channelId, f.owner, retry)
      ).rejects.toMatchObject({ reason: 'turn_trigger_forged' })
      await expect(
        readGroupAddressRequest(connection.db, f.workspace.id, f.channelId, posted.id, f.outsider)
      ).rejects.toThrow()
      await expect(
        addressGroupTurn(connection.db, f.workspace.id, f.channelId, f.outsider, retry)
      ).rejects.toThrow()
      expect(await intentCount(f)).toBe(0)
      expect(
        (
          await readGroupAddressRequest(
            connection.db,
            f.workspace.id,
            f.channelId,
            posted.id,
            f.member
          )
        )?.outcomes
      ).toMatchObject([{ status: 'pending' }])
      await revokeGroupGrant(connection.db, f.workspace.id, f.channelId, f.owner, {
        grantId: 'gra_member',
        kind: 'audience',
        revokedAt: new Date().toISOString(),
      })
      await expect(
        readGroupAddressRequest(connection.db, f.workspace.id, f.channelId, posted.id, f.member)
      ).rejects.toThrow()
      await expect(
        addressGroupTurn(connection.db, f.workspace.id, f.channelId, f.member, retry)
      ).rejects.toThrow()
      expect(await intentCount(f)).toBe(0)
    }
  )

  T(
    "newer input from the same addresser supersedes their live work; a coworker's post never does",
    async () => {
      const f = await fixture()
      const live = await address(f, f.lead.id)
      expect(live.turn.state).toBe('dispatching')
      // A coworker posting in the same group leaves the owner's turn running.
      await f.post(f.member, 'a coworker chimes in')
      const untouched = await listAddressedTurnsForUser(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.owner
      )
      expect(untouched.turns.map((turn) => [turn.id, turn.state])).toEqual([
        [live.turn.id, 'dispatching'],
      ])
      // The addresser steering again retires their own stale work.
      await f.post(f.owner, 'actually, a different question')
      const listed = await listAddressedTurnsForUser(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.owner
      )
      expect(listed.turns.map((turn) => [turn.id, turn.state])).toEqual([
        [live.turn.id, 'superseded'],
      ])
      const intents = await intentCount(f)
      await expect(address(f, f.lead.id)).rejects.toMatchObject({
        name: 'AddressedTurnError',
        reason: 'turn_superseded',
      })
      expect(await intentCount(f)).toBe(intents)
    }
  )

  T(
    'Agent messages never address: no automatic follow-up turns, and an Agent-authored trigger is refused',
    async () => {
      const f = await fixture()
      const chatter = await postGroupChannelMessage(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.owner,
        { agentId: f.helper.id, kind: 'agent' },
        {
          message: { ...sealedBody('helper muses'), idempotencyKey: crypto.randomUUID() },
          mode: 'direct',
        },
        { now: NOW }
      )
      expect(await claimCount(f)).toBe(0)
      await expect(
        addressGroupTurn(connection.db, f.workspace.id, f.channelId, f.owner, {
          agentId: f.lead.id,
          dispatchRevision: 1,
          triggerMessageId: chatter.id,
        })
      ).rejects.toMatchObject({ name: 'AddressedTurnError', reason: 'turn_trigger_forged' })
      expect(await claimCount(f)).toBe(0)
    }
  )

  T(
    'the turn budget bounds a trigger tree, and a retained claim still converges when full',
    async () => {
      const f = await fixture()
      for (let revision = 1; revision <= 8; revision += 1)
        expect((await address(f, f.helper.id, revision)).created).toBe(true)
      await expect(address(f, f.helper.id, 9)).rejects.toMatchObject({
        name: 'AddressedTurnError',
        reason: 'turn_budget_exhausted',
      })
      expect((await address(f, f.helper.id, 1)).created).toBe(false)
      expect(await claimCount(f)).toBe(8)
    }
  )

  T(
    'replay reads turns in committed order with attribution, pages by cursor, and rejects a bad cursor',
    async () => {
      const f = await fixture()
      const turns = []
      for (const revision of [1, 2, 3]) turns.push((await address(f, f.helper.id, revision)).turn)
      const everyone = await listAddressedTurnsForUser(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.member
      )
      expect(everyone.turns.map((turn) => turn.id)).toEqual(turns.map((turn) => turn.id))
      expect(everyone.turns.every((turn) => turn.addresserUserId === f.owner.userId)).toBe(true)
      expect(everyone.nextAfter).toBeNull()
      const firstPage = await listAddressedTurnsForUser(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.owner,
        { limit: 2 }
      )
      expect(firstPage.turns.map((turn) => turn.id)).toEqual([turns[0]!.id, turns[1]!.id])
      expect(firstPage.nextAfter).toBe(turns[1]!.id)
      const secondPage = await listAddressedTurnsForUser(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.owner,
        { after: firstPage.nextAfter!, limit: 2 }
      )
      expect(secondPage.turns.map((turn) => turn.id)).toEqual([turns[2]!.id])
      expect(secondPage.nextAfter).toBeNull()
      await expect(
        listAddressedTurnsForUser(connection.db, f.workspace.id, f.channelId, f.owner, {
          after: crypto.randomUUID(),
        })
      ).rejects.toMatchObject({ name: 'AddressedTurnError', reason: 'turn_cursor_invalid' })
    }
  )

  T(
    'replay cursors preserve PostgreSQL microseconds and exact timestamp/id tie order',
    async () => {
      const f = await fixture()
      const first = await address(f, f.helper.id, 1)
      const second = await address(f, f.helper.id, 2)
      const third = await address(f, f.helper.id, 3)
      // The three rewritten primary keys are run-unique, so the case is
      // repeatable in a database that still holds the rows an earlier
      // execution left behind. Their relative order is unchanged: the first row
      // sorts after the tied pair by id, and the tied pair sorts by id.
      const unique = crypto.randomUUID().replaceAll('-', '').slice(0, 11)
      const tiedFirstId = `ffffffff-ffff-4fff-8fff-${unique}3`
      const tiedSecondId = `00000000-0000-4000-8000-${unique}1`
      const tiedThirdId = `00000000-0000-4000-8000-${unique}2`

      // All three JS Dates round to the same millisecond. PostgreSQL still orders the first row before
      // the tied pair by its microseconds, then orders the tied pair by UUID.
      await connection.db.execute(sql`
      UPDATE app.addressed_agent_turns
      SET id = ${tiedFirstId}::uuid, created_at = '2026-10-08 12:00:00.000100+00'::timestamptz
      WHERE id = ${first.turn.id}::uuid
    `)
      await connection.db.execute(sql`
      UPDATE app.addressed_agent_turns
      SET id = ${tiedSecondId}::uuid, created_at = '2026-10-08 12:00:00.000900+00'::timestamptz
      WHERE id = ${second.turn.id}::uuid
    `)
      await connection.db.execute(sql`
      UPDATE app.addressed_agent_turns
      SET id = ${tiedThirdId}::uuid, created_at = '2026-10-08 12:00:00.000900+00'::timestamptz
      WHERE id = ${third.turn.id}::uuid
    `)

      const page1 = await listAddressedTurnsForUser(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.owner,
        { limit: 1 }
      )
      expect(page1.turns.map((turn) => turn.id)).toEqual([tiedFirstId])
      expect(page1.nextAfter).toBe(tiedFirstId)

      const page2 = await listAddressedTurnsForUser(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.owner,
        { after: page1.nextAfter!, limit: 1 }
      )
      expect(page2.turns.map((turn) => turn.id)).toEqual([tiedSecondId])
      expect(page2.nextAfter).toBe(tiedSecondId)

      const page3 = await listAddressedTurnsForUser(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.owner,
        { after: page2.nextAfter!, limit: 1 }
      )
      expect(page3.turns.map((turn) => turn.id)).toEqual([tiedThirdId])
      expect(page3.nextAfter).toBeNull()
    }
  )

  T('replay omits turns whose trigger the reader joined too late to see', async () => {
    const f = await fixture()
    await address(f, f.helper.id)
    const latecomer = f.outsider
    const channel = await connection.db
      .select({ version: schema.channels.version })
      .from(schema.channels)
      .where(eq(schema.channels.id, f.channelId))
      .limit(1)
    await setGroupChannelParticipantsWithGrants(
      connection.db,
      f.workspace.id,
      f.channelId,
      f.owner,
      {
        candidates: groupCreationCandidatesFromGrants(f.workspace.id, {
          audienceGrants: [
            audience(f.channelId, f.owner, 'gra_owner'),
            audience(f.channelId, f.member, 'gra_member'),
            audience(f.channelId, latecomer, 'gra_late'),
          ],
          enlistmentGrants: [
            enlistment(f.channelId, f.lead.id, f.workspace.id, 'gra_lead'),
            enlistment(f.channelId, f.helper.id, f.workspace.id, 'gra_helper'),
          ],
        }),
        expectedVersion: channel[0]!.version,
        now: new Date().toISOString(),
      }
    )
    const late = await listAddressedTurnsForUser(
      connection.db,
      f.workspace.id,
      f.channelId,
      latecomer
    )
    expect(late.turns).toEqual([])
    const original = await listAddressedTurnsForUser(
      connection.db,
      f.workspace.id,
      f.channelId,
      f.owner
    )
    expect(original.turns).toHaveLength(1)
    // The held turn id is not usable as a cursor either: it reads like any unknown id.
    await expect(
      listAddressedTurnsForUser(connection.db, f.workspace.id, f.channelId, latecomer, {
        after: original.turns[0]!.id,
      })
    ).rejects.toMatchObject({ reason: 'turn_cursor_invalid' })
  })

  T(
    'replay pages interleaved hidden turns across scan windows without skips or duplicate visible turns',
    async () => {
      const f = await fixture()
      await addOutsiderAfterTrigger(f)
      const visibleTrigger = await f.post(f.owner, 'visible after join')
      const rows = await insertReplayTurns(f, 500, (index) =>
        index % 2 === 0 ? visibleTrigger.id : f.trigger.id
      )
      const expected = rows.filter((_, index) => index % 2 === 0).map((turn) => turn.id)

      const page1 = await listAddressedTurnsForUser(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.outsider,
        { limit: 90 }
      )
      expect(page1.turns.map((turn) => turn.id)).toEqual(expected.slice(0, 90))
      expect(page1.nextAfter).toBe(expected[89])

      const page2 = await listAddressedTurnsForUser(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.outsider,
        { after: page1.nextAfter!, limit: 90 }
      )
      expect(page2.turns.map((turn) => turn.id)).toEqual(expected.slice(90, 180))
      expect(page2.nextAfter).toBe(expected[179])

      const page3 = await listAddressedTurnsForUser(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.outsider,
        { after: page2.nextAfter!, limit: 90 }
      )
      expect(page3.turns.map((turn) => turn.id)).toEqual(expected.slice(180))
      expect(page3.nextAfter).toBeNull()

      const allReturned = [...page1.turns, ...page2.turns, ...page3.turns].map((turn) => turn.id)
      expect(allReturned).toEqual(expected)
      expect(new Set(allReturned).size).toBe(expected.length)
    }
  )

  T(
    'an exactly exhausted 1,000-row hidden scan ends cleanly, while one more hidden row fails closed',
    async () => {
      const f = await fixture()
      await addOutsiderAfterTrigger(f)
      const idPrefix = crypto.randomUUID().slice(0, 24)
      await insertReplayTurns(f, 1_000, () => f.trigger.id, { idPrefix })

      const exhausted = await listAddressedTurnsForUser(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.outsider,
        { limit: 1 }
      )
      expect(exhausted.turns).toEqual([])
      expect(exhausted.nextAfter).toBeNull()

      await insertReplayTurns(f, 1, () => f.trigger.id, { idPrefix, startIndex: 1_000 })
      await expect(
        listAddressedTurnsForUser(connection.db, f.workspace.id, f.channelId, f.outsider, {
          limit: 1,
        })
      ).rejects.toThrow('Addressed turn history scan exhausted')
    }
  )

  T('cancellation belongs to the addresser or a manager and is scoped to the channel', async () => {
    const f = await fixture()
    const { turn } = await address(f, f.helper.id)
    await expect(
      cancelGroupTurn(connection.db, f.workspace.id, f.channelId, f.member, turn.id)
    ).rejects.toMatchObject({ reason: 'turn_cancel_unauthorized' })
    await expect(
      cancelGroupTurn(connection.db, f.workspace.id, f.channelId, f.owner, crypto.randomUUID())
    ).rejects.toMatchObject({ reason: 'turn_claim_unresolved' })
    const cancelled = await cancelGroupTurn(
      connection.db,
      f.workspace.id,
      f.channelId,
      f.owner,
      turn.id
    )
    expect(cancelled.turn.state).toBe('cancelled')
    // Re-cancelling converges, and a cancelled turn never dispatches again.
    expect(
      (await cancelGroupTurn(connection.db, f.workspace.id, f.channelId, f.owner, turn.id)).turn
        .state
    ).toBe('cancelled')
    const lead = await address(f, f.lead.id, 5)
    await cancelGroupTurn(connection.db, f.workspace.id, f.channelId, f.owner, lead.turn.id)
    await expect(address(f, f.lead.id, 5)).rejects.toMatchObject({ reason: 'turn_cancelled' })
    // A turn of another channel is not cancellable through this channel.
    const otherChannel = crypto.randomUUID()
    await createGroupChannelWithGrants(connection.db, f.workspace.id, f.owner, {
      candidates: groupCreationCandidatesFromGrants(f.workspace.id, {
        audienceGrants: [audience(otherChannel, f.owner, 'gra_owner_2')],
        enlistmentGrants: [],
      }),
      channelId: otherChannel,
      idempotencyKey: crypto.randomUUID(),
      now: NOW,
      title: 'Other',
    })
    await expect(
      cancelGroupTurn(connection.db, f.workspace.id, otherChannel, f.owner, lead.turn.id)
    ).rejects.toMatchObject({ reason: 'turn_claim_unresolved' })
  })

  T(
    "the published answer replies to its trigger, and a reader who can't read the trigger never sees the link",
    async () => {
      const f = await fixture()
      const { turn } = await address(f, f.lead.id)
      const messageId = await (await complete(f, turn.leadTurnIntentId!))()
      // The outsider's join point falls between the trigger and the answer, with no shared earlier
      // history: the answer is theirs to read, the trigger it replies to is not.
      await addOutsiderAfterTrigger(f)
      await connection.db
        .update(schema.groupAdmissions)
        .set({ joinedSequence: f.trigger.sequence + 1 })
        .where(
          and(
            eq(schema.groupAdmissions.channelId, f.channelId),
            eq(schema.groupAdmissions.userId, f.outsider.userId)
          )
        )
      const historyOf = async (reader: UserPrincipalRef) =>
        (
          await listGroupChannelMessagesForUser(
            connection.db,
            f.workspace.id,
            f.channelId,
            reader,
            {}
          )
        ).messages
      const ownerView = await historyOf(f.owner)
      expect(ownerView.find((item) => item.id === messageId)?.replyToMessageId).toBe(f.trigger.id)
      const outsiderView = await historyOf(f.outsider)
      expect(outsiderView.some((item) => item.id === f.trigger.id)).toBe(false)
      const answer = outsiderView.find((item) => item.id === messageId)
      expect(answer).toBeDefined()
      expect(answer?.replyToMessageId).toBeUndefined()
    }
  )

  T(
    'the published answer binds as the single response, replays converge, and a new revision is a new slot',
    async () => {
      const f = await fixture()
      const { turn } = await address(f, f.lead.id)
      const intentId = turn.leadTurnIntentId!
      const publish = await complete(f, intentId)
      const messageId = await publish()
      expect(await publish()).toBe(messageId)
      const listed = await listAddressedTurnsForUser(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.member
      )
      expect(listed.turns).toHaveLength(1)
      expect(listed.turns[0]).toMatchObject({
        id: turn.id,
        responseMessageId: messageId,
        state: 'responded',
      })
      // A responded turn is terminal for dispatch, cancellation and supersede alike.
      await expect(address(f, f.lead.id)).rejects.toMatchObject({
        reason: 'turn_already_responded',
      })
      await expect(
        cancelGroupTurn(connection.db, f.workspace.id, f.channelId, f.owner, turn.id)
      ).rejects.toMatchObject({ reason: 'turn_already_responded' })
      // One response per (message, Agent, revision): revision 2 is a separate, unanswered slot.
      const revised = await address(f, f.helper.id, 2)
      expect(revised.turn.responseMessageId).toBeNull()
      const rows = await connection.db
        .select()
        .from(schema.addressedAgentTurns)
        .where(
          and(
            eq(schema.addressedAgentTurns.workspaceId, f.workspace.id),
            eq(schema.addressedAgentTurns.responseMessageId, messageId)
          )
        )
      expect(rows).toHaveLength(1)
    }
  )

  T('a cancelled turn keeps its state and its late answer stays out of the group', async () => {
    const f = await fixture()
    const answers = () =>
      connection.db
        .select({ id: schema.messages.id })
        .from(schema.messages)
        .where(
          and(eq(schema.messages.channelId, f.channelId), eq(schema.messages.senderKind, 'agent'))
        )
    const { turn } = await address(f, f.lead.id)
    const publish = await complete(f, turn.leadTurnIntentId!)
    await cancelGroupTurn(connection.db, f.workspace.id, f.channelId, f.owner, turn.id)
    // Nothing more comes of a turn the group was told is cancelled, however often it is retried.
    await expect(publish()).rejects.toThrow('PUBLICATION_WITHHELD')
    await expect(publish()).rejects.toThrow('PUBLICATION_WITHHELD')
    const [row] = await connection.db
      .select()
      .from(schema.addressedAgentTurns)
      .where(eq(schema.addressedAgentTurns.id, turn.id))
    expect(row).toMatchObject({ responseMessageId: null, state: 'cancelled' })
    expect(await answers()).toHaveLength(0)
  })

  T('a cancel that meets the publication waits for it and finds the answer posted', async () => {
    const f = await fixture()
    const { turn } = await address(f, f.lead.id)
    const publish = await complete(f, turn.leadTurnIntentId!)
    let publishing: Promise<string> | undefined
    let cancelling: Promise<unknown> | undefined
    // The held table stops the publication after it read the turn and before it posts the answer.
    await connection.db.transaction(async (holder) => {
      await holder.execute(sql`lock table messages in share row exclusive mode`)
      publishing = publish()
      expect(await waitsOnLock(connection.db, publishing, 'the held publication')).toBe(true)
      cancelling = cancelGroupTurn(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.owner,
        turn.id
      ).catch((error: Error) => error)
      expect(await waitsOnLock(connection.db, cancelling, 'the cancel', 2)).toBe(true)
    })
    const messageId = await publishing
    expect(await cancelling).toBeInstanceOf(Error)
    const [row] = await connection.db
      .select()
      .from(schema.addressedAgentTurns)
      .where(eq(schema.addressedAgentTurns.id, turn.id))
    expect(row).toMatchObject({ responseMessageId: messageId, state: 'responded' })
  })

  T('an answer finished before a newer message is still posted, once, as a reply', async () => {
    const f = await fixture()
    const { turn } = await address(f, f.lead.id)
    const publish = await complete(f, turn.leadTurnIntentId!)
    await supersedeAddressedTurns(connection.db, f.workspace.id, f.channelId, f.owner)
    const messageId = await publish()
    expect(await publish()).toBe(messageId)
    const [row] = await connection.db
      .select()
      .from(schema.addressedAgentTurns)
      .where(eq(schema.addressedAgentTurns.id, turn.id))
    expect(row).toMatchObject({ responseMessageId: messageId, state: 'responded' })
    const posted = await connection.db
      .select({ replyTo: schema.messages.replyToMessageId })
      .from(schema.messages)
      .where(
        and(eq(schema.messages.channelId, f.channelId), eq(schema.messages.senderKind, 'agent'))
      )
    expect(posted).toEqual([{ replyTo: turn.triggerMessageId }])
  })

  T('an answer is posted while another request for the same message is still live', async () => {
    const f = await fixture()
    const first = await address(f, f.lead.id)
    const publish = await complete(f, first.turn.leadTurnIntentId!)
    const second = await address(f, f.lead.id, 2)
    expect(second.turn.leadTurnIntentId).toBe(first.turn.leadTurnIntentId)
    await cancelGroupTurn(connection.db, f.workspace.id, f.channelId, f.owner, first.turn.id)
    const messageId = await publish()
    const rows = await connection.db
      .select()
      .from(schema.addressedAgentTurns)
      .where(eq(schema.addressedAgentTurns.intentId, first.turn.leadTurnIntentId!))
    expect(new Map(rows.map((row) => [row.id, [row.state, row.responseMessageId]]))).toEqual(
      new Map([
        [first.turn.id, ['cancelled', null]],
        [second.turn.id, ['responded', messageId]],
      ])
    )
    // Withdrawing after the answer was posted changes nothing.
    await supersedeAddressedTurns(connection.db, f.workspace.id, f.channelId, f.owner)
    expect(await publish()).toBe(messageId)
  })

  T(
    'a database error during replay surfaces as an error and never drops a turn from a page',
    async () => {
      const f = await fixture()
      const first = await address(f, f.lead.id)
      const second = await address(f, f.helper.id)
      // The group check passes; the first read of the turns then fails, as a lost connection would in
      // the middle of a replay. Every other statement runs, and the read is one snapshot.
      const flaky = () =>
        new Proxy(connection.db, {
          get(target, property) {
            if (property === 'transaction')
              return (run: (tx: object) => Promise<unknown>, options?: unknown) =>
                target.transaction((tx) => run(failingWindow(tx)), options as never)
            const value = Reflect.get(target, property, target)
            return typeof value === 'function' ? value.bind(target) : value
          },
        }) as typeof connection.db
      await expect(
        listAddressedTurnsForUser(flaky(), f.workspace.id, f.channelId, f.owner, { limit: 1 })
      ).rejects.toThrow('connection terminated unexpectedly')
      // Deliberate unavailability is still the only thing that omits a turn.
      const healthy = await listAddressedTurnsForUser(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.owner,
        { limit: 1 }
      )
      expect(healthy.turns.map((turn) => turn.id)).toEqual([first.turn.id])
      const rest = await listAddressedTurnsForUser(
        connection.db,
        f.workspace.id,
        f.channelId,
        f.owner,
        { after: healthy.nextAfter! }
      )
      expect(rest.turns.map((turn) => turn.id)).toEqual([second.turn.id])
    }
  )

  T(
    'a page of turns opens one read snapshot for the group check, every window and every settle',
    async () => {
      const f = await fixture()
      await address(f, f.lead.id)
      await address(f, f.helper.id)
      let snapshots = 0
      const counting = new Proxy(connection.db, {
        get(target, property) {
          if (property === 'transaction')
            return (...args: Parameters<typeof target.transaction>) => {
              snapshots += 1
              return target.transaction(...args)
            }
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      }) as typeof connection.db
      // Two pages of two turns: the second page reads a window after the first settled.
      const first = await listAddressedTurnsForUser(
        counting,
        f.workspace.id,
        f.channelId,
        f.owner,
        {
          limit: 1,
        }
      )
      const second = await listAddressedTurnsForUser(
        counting,
        f.workspace.id,
        f.channelId,
        f.owner,
        {
          after: first.nextAfter!,
          limit: 1,
        }
      )
      expect(first.turns).toHaveLength(1)
      expect(second.turns).toHaveLength(1)
      expect(snapshots).toBe(2)
    }
  )

  /**
   * The roster rewrite removes the addressed Agent and adds it again: the
   * grant id is the same, the revision is new. The work admitted under the
   * old revision must not be authorized by the new one.
   */
  async function removeThenReaddLead(f: Fixture) {
    const version = async () => {
      const [channel] = await connection.db
        .select({ version: schema.channels.version })
        .from(schema.channels)
        .where(eq(schema.channels.id, f.channelId))
        .limit(1)
      if (!channel) throw new Error('Test channel missing')
      return channel.version
    }
    await setGroupChannelParticipantsWithGrants(
      connection.db,
      f.workspace.id,
      f.channelId,
      f.owner,
      {
        candidates: groupCreationCandidatesFromGrants(f.workspace.id, {
          audienceGrants: [
            audience(f.channelId, f.owner, 'gra_owner'),
            audience(f.channelId, f.member, 'gra_member'),
          ],
          enlistmentGrants: [enlistment(f.channelId, f.helper.id, f.workspace.id, 'gra_helper')],
        }),
        expectedVersion: await version(),
        now: new Date().toISOString(),
      }
    )
    await setGroupChannelParticipantsWithGrants(
      connection.db,
      f.workspace.id,
      f.channelId,
      f.owner,
      {
        candidates: groupCreationCandidatesFromGrants(f.workspace.id, {
          audienceGrants: [
            audience(f.channelId, f.owner, 'gra_owner'),
            audience(f.channelId, f.member, 'gra_member'),
          ],
          enlistmentGrants: [
            enlistment(f.channelId, f.helper.id, f.workspace.id, 'gra_helper'),
            enlistment(f.channelId, f.lead.id, f.workspace.id, 'gra_lead', 2),
          ],
        }),
        expectedVersion: await version(),
        now: new Date().toISOString(),
      }
    )
  }

  /** The claim's retained grant binding, the durable authorization of the work. */
  async function retainedBinding(f: Fixture, turnId: string) {
    const [row] = await connection.db
      .select({
        authGrantId: schema.addressedAgentTurns.authGrantId,
        authRevision: schema.addressedAgentTurns.authRevision,
      })
      .from(schema.addressedAgentTurns)
      .where(eq(schema.addressedAgentTurns.id, turnId))
    if (!row) throw new Error('Test turn missing')
    return row
  }

  /** The publication's own state: the message it wrote and the runtime row it left behind. */
  async function publicationState(f: Fixture, intentId: string) {
    const [runtime] = await connection.db
      .select({
        publishedMessageId: schema.leadTurnRuntime.publishedMessageId,
        state: schema.leadTurnRuntime.state,
      })
      .from(schema.leadTurnRuntime)
      .where(eq(schema.leadTurnRuntime.intentId, intentId))
    const messages = await connection.db
      .select({
        id: schema.messages.id,
        senderKind: schema.messages.senderKind,
        senderAgentId: schema.messages.senderAgentId,
      })
      .from(schema.messages)
      .where(eq(schema.messages.channelId, f.channelId))
    return { messages, runtime }
  }

  T('the claim retains the exact participation grant that admitted the work', async () => {
    const f = await fixture()
    const { turn } = await address(f, f.lead.id)
    expect(await retainedBinding(f, turn.id)).toEqual({
      authGrantId: 'gra_lead',
      authRevision: 1,
    })
  })

  T(
    'a removed and re-added Agent does not authorize the old work: the late result is held',
    async () => {
      const f = await fixture()
      const { turn } = await address(f, f.lead.id)
      const intentId = turn.leadTurnIntentId!
      const publish = await complete(f, intentId)
      await removeThenReaddLead(f)
      // The new grant revision is live for the Agent, and the work admitted
      // under the old one is still held.
      await expect(publish()).rejects.toMatchObject({
        name: 'GroupPublicationHoldError',
        reason: 'publication_binding_mismatch',
      })
      const state = await publicationState(f, intentId)
      // The hold keeps the result out of the group and says nothing about the
      // independently owned job.
      expect(state.runtime?.state).toBe('completed')
      expect(state.runtime?.publishedMessageId).toBeNull()
      expect(state.messages).toHaveLength(1)
      const [row] = await connection.db
        .select()
        .from(schema.addressedAgentTurns)
        .where(eq(schema.addressedAgentTurns.id, turn.id))
      expect(row).toMatchObject({ responseMessageId: null, state: 'dispatching' })
    }
  )

  T('a revoked enlistment holds the late result with the typed revocation reason', async () => {
    const f = await fixture()
    const { turn } = await address(f, f.lead.id)
    const intentId = turn.leadTurnIntentId!
    const publish = await complete(f, intentId)
    await revokeGroupGrant(connection.db, f.workspace.id, f.channelId, f.owner, {
      grantId: 'gra_lead',
      kind: 'enlistment',
      revokedAt: new Date().toISOString(),
    })
    await expect(publish()).rejects.toMatchObject({
      name: 'GroupPublicationHoldError',
      reason: 'publication_participation_revoked',
    })
    expect((await publicationState(f, intentId)).messages).toHaveLength(1)
  })

  T('an expired enlistment holds the late result with the typed stale reason', async () => {
    const f = await fixture()
    const { turn } = await address(f, f.lead.id)
    const intentId = turn.leadTurnIntentId!
    const publish = await complete(f, intentId)
    await connection.db
      .update(schema.groupEnlistmentGrants)
      .set({ expiresAt: new Date(Date.now() - 1000).toISOString() })
      .where(
        and(
          eq(schema.groupEnlistmentGrants.channelId, f.channelId),
          eq(schema.groupEnlistmentGrants.grantId, 'gra_lead')
        )
      )
    await expect(publish()).rejects.toMatchObject({
      name: 'GroupPublicationHoldError',
      reason: 'publication_participation_stale',
    })
    expect((await publicationState(f, intentId)).messages).toHaveLength(1)
  })

  T('a claim without a retained binding proves nothing and fails closed', async () => {
    const f = await fixture()
    const { turn } = await address(f, f.lead.id)
    const intentId = turn.leadTurnIntentId!
    const publish = await complete(f, intentId)
    // A claim persisted before the binding existed carries no provable
    // authorization, so it authorizes nothing.
    await connection.db
      .update(schema.addressedAgentTurns)
      .set({ authGrantId: null, authRevision: null })
      .where(eq(schema.addressedAgentTurns.id, turn.id))
    await expect(publish()).rejects.toMatchObject({
      name: 'GroupPublicationHoldError',
      reason: 'publication_binding_mismatch',
    })
    expect((await publicationState(f, intentId)).messages).toHaveLength(1)
  })

  /**
   * Two claims can carry one intent: the first dispatch mints it, a later
   * dispatch for the same trigger message and Agent reuses it and binds
   * itself to it as well. The claim table has no unique key or index over
   * `intent_id`, so a lookup of one claim can never prove which one admitted
   * the work.
   */
  async function claimsSharingOneIntent(f: Fixture, revisions: readonly number[]) {
    const turns = []
    for (const revision of revisions) {
      const addressed = await address(f, f.lead.id, revision)
      turns.push(addressed.turn)
    }
    const intentIds = new Set(turns.map((turn) => turn.leadTurnIntentId))
    // Both dispatches landed on ONE intent: that is the ambiguity.
    expect(intentIds.size).toBe(1)
    return { intentId: [...intentIds][0]!, turns }
  }

  T(
    'claims that share one intent must agree on the binding, in either creation order',
    async () => {
      // The first claim created keeps its binding; the second is legacy and
      // carries none. Which of the two a lookup reads must not change the
      // outcome: the authorizing grant is unproven either way, so the late
      // result is held instead of published under a binding that may never
      // have admitted the work.
      for (const revisions of [
        [1, 2],
        [2, 1],
      ]) {
        const f = await fixture()
        const { intentId, turns } = await claimsSharingOneIntent(f, revisions)
        await connection.db
          .update(schema.addressedAgentTurns)
          .set({ authGrantId: null, authRevision: null })
          .where(eq(schema.addressedAgentTurns.id, turns[1]!.id))
        const rows = await connection.db
          .select({
            authGrantId: schema.addressedAgentTurns.authGrantId,
            intentId: schema.addressedAgentTurns.intentId,
          })
          .from(schema.addressedAgentTurns)
          .where(eq(schema.addressedAgentTurns.channelId, f.channelId))
        // The mixed state is real: two claims, one intent, one binding.
        expect(rows).toHaveLength(2)
        expect(new Set(rows.map((row) => row.intentId)).size).toBe(1)
        expect(rows.filter((row) => row.authGrantId === null)).toHaveLength(1)
        const publish = await complete(f, intentId)
        await expect(publish()).rejects.toMatchObject({
          name: 'GroupPublicationHoldError',
          reason: 'publication_binding_mismatch',
        })
        // Nothing entered the group, and the job survived the hold.
        const state = await publicationState(f, intentId)
        expect(state.messages).toHaveLength(1)
        // The hold keeps the result out of the group and says nothing about
        // the independently owned job: it is neither cancelled nor reassigned.
        expect(state.runtime?.state).toBe('completed')
        expect(state.runtime?.publishedMessageId).toBeNull()
      }
    }
  )

  /**
   * The publication preflight reads the claims BEFORE it takes the channel
   * lock, so a dispatch can bind a legacy (null-bound) claim to the same intent
   * in that gap. The publication transaction must reload every claim under its
   * own channel lock: deciding against the preflight's snapshot would publish
   * for a bound claim while a legacy claim now carries the same intent.
   *
   * The interleaving is forced, not raced: the database handle given to the
   * publisher runs the legacy redispatch the first time the publisher opens a
   * transaction, which is exactly after its unlocked claim read and before any
   * lock is taken.
   */
  T(
    'a legacy claim redispatched after the preflight read still holds the late result',
    async () => {
      const f = await fixture()
      const { turn } = await address(f, f.lead.id, 1)
      const intentId = turn.leadTurnIntentId!
      // A claim persisted before the binding existed, not yet dispatched.
      const legacyInput = {
        addressedBy: { kind: 'user', userId: f.owner.userId },
        agentId: f.lead.id,
        channelId: f.channelId,
        dispatchRevision: 2,
        parentTurnId: null,
        triggerMessageId: f.trigger.id,
      } as const
      const legacy = await claimAddressedTurn(connection.db, f.workspace.id, f.owner, legacyInput)
      await connection.db
        .update(schema.addressedAgentTurns)
        .set({ authGrantId: null, authRevision: null })
        .where(eq(schema.addressedAgentTurns.id, legacy.turn.id))
      let redispatched = false
      const interleaved = new Proxy(connection.db, {
        get(target, property) {
          const value = Reflect.get(target, property, target)
          if (property !== 'transaction')
            return typeof value === 'function' ? value.bind(target) : value
          return async (...args: unknown[]) => {
            if (!redispatched) {
              redispatched = true
              // Admission takes the channel lock first, then binds the legacy
              // claim to the existing intent, exactly as a recovery dispatch does.
              await address(f, f.lead.id, 2)
            }
            return (value as (...transactionArgs: unknown[]) => unknown).apply(target, args)
          }
        },
      })
      const publish = await complete(f, intentId, interleaved)
      await expect(publish()).rejects.toMatchObject({
        name: 'GroupPublicationHoldError',
        reason: 'publication_binding_mismatch',
      })
      // The interleaving really happened: two claims now carry one intent, one unbound.
      expect(redispatched).toBe(true)
      const rows = await connection.db
        .select({
          authGrantId: schema.addressedAgentTurns.authGrantId,
          intentId: schema.addressedAgentTurns.intentId,
        })
        .from(schema.addressedAgentTurns)
        .where(eq(schema.addressedAgentTurns.channelId, f.channelId))
      expect(rows).toHaveLength(2)
      expect(new Set(rows.map((row) => row.intentId))).toEqual(new Set([intentId]))
      expect(rows.filter((row) => row.authGrantId === null)).toHaveLength(1)
      // Nothing entered the group, and the job survived the hold.
      const state = await publicationState(f, intentId)
      expect(state.messages).toHaveLength(1)
      expect(state.runtime?.state).toBe('completed')
      expect(state.runtime?.publishedMessageId).toBeNull()
    }
  )

  /**
   * The second disagreement the reader names: two claims on one intent that
   * retained DIFFERENT revisions of the same grant id.
   *
   * A roster rewrite that re-issues a grant also bumps the channel version,
   * and the intent reuse path refuses a dispatch whose channel version moved
   * (`assertPinned`), so the product does not mint this state on its own. It
   * is still a state a claim table can hold — one claim written under a
   * revision beside another written under a newer one — and the reader must
   * not resolve the late result under either of them: the authorizing grant is
   * unproven, so the result is held exactly as a missing binding is.
   *
   * The case pins the reader's contract — every claim is read, and a
   * disagreement holds — rather than the order an unordered lookup happens to
   * return: a disagreement means at most one of the two claims could
   * authorize the result on its own, so which claim a single-row reader picked
   * decides whether it published. The outcome under this reader does not
   * depend on that order.
   */
  T('claims that share one intent and disagree on the grant revision are held', async () => {
    const f = await fixture()
    const { intentId, turns } = await claimsSharingOneIntent(f, [1, 2])
    // The later claim was admitted under a newer revision of the same grant.
    await connection.db
      .update(schema.addressedAgentTurns)
      .set({ authRevision: 2 })
      .where(eq(schema.addressedAgentTurns.id, turns[1]!.id))
    const rows = await connection.db
      .select({
        authGrantId: schema.addressedAgentTurns.authGrantId,
        authRevision: schema.addressedAgentTurns.authRevision,
        intentId: schema.addressedAgentTurns.intentId,
      })
      .from(schema.addressedAgentTurns)
      .where(eq(schema.addressedAgentTurns.channelId, f.channelId))
    // Two claims, one intent, one grant id, two revisions: the disagreement.
    expect(rows).toHaveLength(2)
    expect(new Set(rows.map((row) => row.intentId)).size).toBe(1)
    expect(new Set(rows.map((row) => row.authGrantId)).size).toBe(1)
    expect(new Set(rows.map((row) => row.authRevision)).size).toBe(2)
    const publish = await complete(f, intentId)
    await expect(publish()).rejects.toMatchObject({
      name: 'GroupPublicationHoldError',
      reason: 'publication_binding_mismatch',
    })
    const state = await publicationState(f, intentId)
    // Nothing entered the group, and the job survived the hold.
    expect(state.messages).toHaveLength(1)
    expect(state.runtime?.state).toBe('completed')
    expect(state.runtime?.publishedMessageId).toBeNull()
  })

  T('claims that share one intent and agree on the binding publish normally', async () => {
    const f = await fixture()
    const { intentId, turns } = await claimsSharingOneIntent(f, [1, 2])
    // Both claims agree, so the binding is canonical and the work publishes.
    for (const turn of turns)
      expect(await retainedBinding(f, turn.id)).toEqual({
        authGrantId: 'gra_lead',
        authRevision: 1,
      })
    const publish = await complete(f, intentId)
    const messageId = await publish()
    expect(messageId).toBeString()
    const state = await publicationState(f, intentId)
    expect(state.messages).toHaveLength(2)
    // The publisher is the Agent the intent pins, never whichever claim a
    // lookup happened to read.
    const published = state.messages.find((message) => message.id === messageId)
    expect(published).toMatchObject({ senderKind: 'agent', senderAgentId: f.lead.id })
  })

  /**
   * A retry must not re-bind the work to a newer grant revision.
   *
   * The claim is the record of what admitted the work. When the Agent is
   * removed and added again, its grant id is the same and its revision is
   * new, so a retry that re-read the roster would re-bind the old work to
   * the new revision and quietly authorize it under authority it never had.
   * The duplicate claim converges on the retained row instead, and the
   * retained binding stays the one the work was admitted under — which is
   * what keeps the late result held.
   */
  T('a retry keeps the grant revision the work was admitted under', async () => {
    const f = await fixture()
    const { turn } = await address(f, f.lead.id)
    const intentId = turn.leadTurnIntentId!
    // The runtime is prepared while the admission still holds; the roster
    // moves underneath it afterwards.
    const publish = await complete(f, intentId)
    // The Agent is removed and added again: same grant id, new revision.
    await removeThenReaddLead(f)
    // A retry of the SAME dispatch revision converges on the retained claim.
    const retry = await claimAddressedTurn(
      connection.db,
      f.workspace.id,
      f.owner,
      {
        addressedBy: f.owner,
        agentId: f.lead.id,
        channelId: f.channelId,
        dispatchRevision: 1,
        triggerMessageId: f.trigger.id,
      },
      { now: NOW }
    )
    expect(retry.status).toBe('duplicate')
    expect(retry.turn.id).toBe(turn.id)
    // The regrant really moved the revision: the Agent's current admission
    // is revision 2 now, so the retained revision 1 is the only thing that
    // keeps the late result held. The grant is read for THIS fixture's
    // channel and workspace: other fixtures own grants with the same id.
    const [current] = await connection.db
      .select({ revision: schema.groupEnlistmentGrants.revision })
      .from(schema.groupEnlistmentGrants)
      .where(
        and(
          eq(schema.groupEnlistmentGrants.workspaceId, f.workspace.id),
          eq(schema.groupEnlistmentGrants.channelId, f.channelId),
          eq(schema.groupEnlistmentGrants.grantId, 'gra_lead')
        )
      )
    expect(current?.revision).toBe(2)
    // The retained binding is still the revision the work was admitted
    // under, never the new one.
    expect(await retainedBinding(f, turn.id)).toEqual({
      authGrantId: 'gra_lead',
      authRevision: 1,
    })
    // And the late result stays held: the retained binding no longer names
    // the Agent's current admission.
    await expect(publish()).rejects.toMatchObject({
      name: 'GroupPublicationHoldError',
      reason: 'publication_binding_mismatch',
    })
    expect((await publicationState(f, intentId)).messages).toHaveLength(1)
  })

  T(
    'a replay converges on the same message while the binding holds, and is held once it does not',
    async () => {
      const f = await fixture()
      const { turn } = await address(f, f.lead.id)
      const intentId = turn.leadTurnIntentId!
      const publish = await complete(f, intentId)
      const messageId = await publish()
      expect(await publish()).toBe(messageId)
      expect((await publicationState(f, intentId)).messages).toHaveLength(2)
      await removeThenReaddLead(f)
      // A replay after the binding changed writes nothing new.
      await expect(publish()).rejects.toMatchObject({
        name: 'GroupPublicationHoldError',
        reason: 'publication_binding_mismatch',
      })
      expect((await publicationState(f, intentId)).messages).toHaveLength(2)
    }
  )

  T('concurrent publications of one addressed turn write exactly one message', async () => {
    const f = await fixture()
    const { turn } = await address(f, f.lead.id)
    const intentId = turn.leadTurnIntentId!
    const publish = await complete(f, intentId)
    const [first, second] = await Promise.all([publish(), publish()])
    expect(first).toBe(second)
    expect((await publicationState(f, intentId)).messages).toHaveLength(2)
    const [row] = await connection.db
      .select()
      .from(schema.addressedAgentTurns)
      .where(eq(schema.addressedAgentTurns.id, turn.id))
    expect(row).toMatchObject({ responseMessageId: first, state: 'responded' })
  })

  /** A retained child outcome for the lead intent; the child path carries no Agent authority of its own. */
  const childOutcome = {
    childAttemptId: `att_${'2'.repeat(26)}`,
    childExecutionId: `exe_${'2'.repeat(26)}`,
    delegationId: `dlg_${'1'.repeat(26)}`,
    publication: 'published' as const,
    resultRef: `art_${'3'.repeat(26)}`,
    role: 'researcher',
    state: 'completed' as const,
  }

  /** The child-outcome publisher for a lead intent that is still running, with its runtime binding. */
  async function childPublisher(f: Fixture, intentId: string) {
    const binding = await drive(f, intentId, 'running')
    return () =>
      publishLeadChildTerminal(
        connection.db,
        f.workspace.id,
        intentId,
        f.owner,
        binding,
        childOutcome,
        async () => {}
      )
  }

  const childReceipts = async (intentId: string) =>
    connection.db
      .select({ messageId: schema.leadChildPublications.messageId })
      .from(schema.leadChildPublications)
      .where(eq(schema.leadChildPublications.intentId, intentId))

  T(
    'a child outcome publishes once under a matching binding and replays the same message',
    async () => {
      const f = await fixture()
      const { turn } = await address(f, f.lead.id)
      const intentId = turn.leadTurnIntentId!
      const publish = await childPublisher(f, intentId)
      const first = await publish()
      expect(await publish()).toBe(first)
      expect(await childReceipts(intentId)).toEqual([{ messageId: first }])
      expect((await publicationState(f, intentId)).messages).toHaveLength(2)
    }
  )

  T(
    'a child outcome is held for a legacy claim with no retained binding and writes nothing',
    async () => {
      const f = await fixture()
      const { turn } = await address(f, f.lead.id)
      const intentId = turn.leadTurnIntentId!
      const publish = await childPublisher(f, intentId)
      await connection.db
        .update(schema.addressedAgentTurns)
        .set({ authGrantId: null, authRevision: null })
        .where(eq(schema.addressedAgentTurns.id, turn.id))
      await expect(publish()).rejects.toMatchObject({
        name: 'GroupPublicationHoldError',
        reason: 'publication_binding_mismatch',
      })
      expect(await childReceipts(intentId)).toHaveLength(0)
      expect((await publicationState(f, intentId)).messages).toHaveLength(1)
    }
  )

  T(
    'a child outcome is held when one intent has a legacy claim beside a bound one, in either order',
    async () => {
      for (const revisions of [
        [1, 2],
        [2, 1],
      ]) {
        const f = await fixture()
        const { intentId, turns } = await claimsSharingOneIntent(f, revisions)
        await connection.db
          .update(schema.addressedAgentTurns)
          .set({ authGrantId: null, authRevision: null })
          .where(eq(schema.addressedAgentTurns.id, turns[1]!.id))
        const publish = await childPublisher(f, intentId)
        await expect(publish()).rejects.toMatchObject({
          name: 'GroupPublicationHoldError',
          reason: 'publication_binding_mismatch',
        })
        expect(await childReceipts(intentId)).toHaveLength(0)
        expect((await publicationState(f, intentId)).messages).toHaveLength(1)
      }
    }
  )

  T(
    'a child outcome is held when claims on one intent carry conflicting grant revisions',
    async () => {
      const f = await fixture()
      const { intentId, turns } = await claimsSharingOneIntent(f, [1, 2])
      await connection.db
        .update(schema.addressedAgentTurns)
        .set({ authRevision: 2 })
        .where(eq(schema.addressedAgentTurns.id, turns[1]!.id))
      const publish = await childPublisher(f, intentId)
      await expect(publish()).rejects.toMatchObject({
        name: 'GroupPublicationHoldError',
        reason: 'publication_binding_mismatch',
      })
      expect(await childReceipts(intentId)).toHaveLength(0)
    }
  )

  T('claims on one intent that agree on the binding publish the child outcome once', async () => {
    const f = await fixture()
    const { intentId } = await claimsSharingOneIntent(f, [1, 2])
    const publish = await childPublisher(f, intentId)
    const first = await publish()
    expect(await publish()).toBe(first)
    expect(await childReceipts(intentId)).toEqual([{ messageId: first }])
    expect((await publicationState(f, intentId)).messages).toHaveLength(2)
  })

  T('a replay of a published child outcome is held once its claim turns legacy', async () => {
    const f = await fixture()
    const { turn } = await address(f, f.lead.id)
    const intentId = turn.leadTurnIntentId!
    const publish = await childPublisher(f, intentId)
    const first = await publish()
    await connection.db
      .update(schema.addressedAgentTurns)
      .set({ authGrantId: null, authRevision: null })
      .where(eq(schema.addressedAgentTurns.id, turn.id))
    // The guard runs before the receipt replay, so the replay writes nothing and returns nothing.
    await expect(publish()).rejects.toMatchObject({
      name: 'GroupPublicationHoldError',
      reason: 'publication_binding_mismatch',
    })
    expect(await childReceipts(intentId)).toEqual([{ messageId: first }])
    expect((await publicationState(f, intentId)).messages).toHaveLength(2)
  })
})
