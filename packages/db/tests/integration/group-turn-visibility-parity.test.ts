// listAddressedTurnsForUser used to prove each distinct trigger with getGroupMessageForUser, a full
// single-message read in its own snapshot. It now settles a window of triggers with
// readableChannelMessageIdsForUser. This file holds the set reader to the single read, kept as the
// oracle, over a group with every access case, and pins what one page now costs.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { UserPrincipalRef } from '@adea-ai/types'
import { eq } from 'drizzle-orm'

import { createAgent } from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { readableChannelMessageIdsForUser } from '../../src/conversations'
import {
  createGroupChannelWithGrants,
  getGroupMessageForUser,
  groupCreationCandidatesFromGrants,
  postGroupChannelMessage,
  revokeGroupGrant,
  setGroupChannelParticipantsWithGrants,
  shareGroupHistory,
} from '../../src/group-channels'
import { loadAddressedTurns } from '../../src/group-turn-coordinator'
import { listAddressedTurnsForUser } from '../../src/group-turn-product'
import { createTemporaryUserSession } from '../../src/identity'
import * as schema from '../../src/schema'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL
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

const enlistment = (channelId: string, agentId: string, workspaceId: string, grantId: string) => ({
  agent: { agentId, workspaceId },
  expiresAt: null,
  grantId,
  groupId: channelId,
  issuedAt: ISSUED,
  revision: 1,
  revokedAt: null,
})

const isUnavailable = (error: unknown) =>
  error instanceof Error && /^[A-Za-z ]+ unavailable$/.test(error.message)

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

describe.skipIf(!connectionUrl)('addressed turn trigger visibility: set reader parity', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  async function user(label: string): Promise<UserPrincipalRef> {
    return (
      await createTemporaryUserSession(connection.db, {
        credentialDigest: `turn-parity-${label}-${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 300_000),
      })
    ).principal
  }

  /**
   * One group holding every access case:
   * - owner and member: admitted at creation;
   * - outsider: joins after the early history, so it is hidden from them;
   * - sharee: joins late too, but holds an earlier-history sharing grant;
   * - leaver: admitted at creation, then removed from the group;
   * - revoked: admitted at creation, then their audience grant is revoked;
   * - bystander: a workspace member who was never admitted;
   * - foreigner: not a member of the workspace at all.
   * The messages are early and late, top level, thread replies under an early root and replies to an
   * early message, plus a message in a second group, one in another workspace and a missing id.
   */
  async function visibilityFixture() {
    const owner = await user('owner')
    const member = await user('member')
    const outsider = await user('outsider')
    const sharee = await user('sharee')
    const leaver = await user('leaver')
    const revoked = await user('revoked')
    const bystander = await user('bystander')
    const foreigner = await user('foreigner')
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Turn parity',
      owner,
    })
    for (const principal of [member, outsider, sharee, leaver, revoked, bystander])
      await addWorkspaceMembership(connection.db, workspace.id, principal, 'member')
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
    const agentGrants = (channelId: string) => [
      enlistment(channelId, lead.id, workspace.id, 'gra_lead'),
      enlistment(channelId, helper.id, workspace.id, 'gra_helper'),
    ]
    const channelId = crypto.randomUUID()
    await createGroupChannelWithGrants(connection.db, workspace.id, owner, {
      candidates: groupCreationCandidatesFromGrants(workspace.id, {
        audienceGrants: [
          audience(channelId, owner, 'gra_owner'),
          audience(channelId, member, 'gra_member'),
          audience(channelId, leaver, 'gra_leaver'),
          audience(channelId, revoked, 'gra_revoked'),
        ],
        enlistmentGrants: agentGrants(channelId),
      }),
      channelId,
      idempotencyKey: crypto.randomUUID(),
      now: NOW,
      title: 'Parity group',
    })
    const post = (
      sender: UserPrincipalRef,
      text: string,
      links: Readonly<{ replyToMessageId?: string; threadRootMessageId?: string }> = {},
      inChannel = channelId,
      inWorkspace = workspace.id
    ) =>
      postGroupChannelMessage(
        connection.db,
        inWorkspace,
        inChannel,
        sender,
        sender,
        {
          message: { ...sealedBody(text), idempotencyKey: crypto.randomUUID(), ...links },
          mode: 'direct',
        },
        { now: new Date().toISOString() }
      )

    const early = await post(owner, 'early')
    const root = await post(owner, 'early root')
    const earlyThreadReply = await post(member, 'early thread reply', {
      threadRootMessageId: root.id,
    })
    const earlyReply = await post(owner, 'early reply', { replyToMessageId: early.id })
    const byLeaver = await post(leaver, 'from the leaver')
    const byRevoked = await post(revoked, 'from the revoked member')

    const [channel] = await connection.db
      .select({ version: schema.channels.version })
      .from(schema.channels)
      .where(eq(schema.channels.id, channelId))
      .limit(1)
    await setGroupChannelParticipantsWithGrants(connection.db, workspace.id, channelId, owner, {
      candidates: groupCreationCandidatesFromGrants(workspace.id, {
        audienceGrants: [
          audience(channelId, owner, 'gra_owner'),
          audience(channelId, member, 'gra_member'),
          audience(channelId, revoked, 'gra_revoked'),
          audience(channelId, outsider, 'gra_outsider'),
          audience(channelId, sharee, 'gra_sharee'),
        ],
        enlistmentGrants: agentGrants(channelId),
      }),
      expectedVersion: channel!.version,
      now: new Date().toISOString(),
    })
    await revokeGroupGrant(connection.db, workspace.id, channelId, owner, {
      grantId: 'gra_revoked',
      kind: 'audience',
      revokedAt: new Date().toISOString(),
    })
    await shareGroupHistory(connection.db, workspace.id, channelId, owner, {
      expiresAt: null,
      grantId: 'gra_share_sharee',
      groupId: channelId,
      issuedAt: ISSUED,
      participant: sharee,
      revision: 1,
      revokedAt: null,
      scope: 'earlier_history',
    })

    const late = await post(owner, 'after the late joins')
    const lateThreadReply = await post(outsider, 'late reply in an early thread', {
      threadRootMessageId: root.id,
    })
    const lateReply = await post(member, 'late reply to early', { replyToMessageId: early.id })
    const lateRoot = await post(outsider, 'late root')
    const lateRootReply = await post(owner, 'reply in a late thread', {
      threadRootMessageId: lateRoot.id,
    })

    // A second group in the same workspace, and a group in another workspace.
    const otherChannelId = crypto.randomUUID()
    await createGroupChannelWithGrants(connection.db, workspace.id, owner, {
      candidates: groupCreationCandidatesFromGrants(workspace.id, {
        audienceGrants: [
          audience(otherChannelId, owner, 'gra_other_owner'),
          audience(otherChannelId, member, 'gra_other_member'),
        ],
        enlistmentGrants: [],
      }),
      channelId: otherChannelId,
      idempotencyKey: crypto.randomUUID(),
      now: NOW,
      title: 'Other group',
    })
    const otherChannel = await post(owner, 'other group', {}, otherChannelId)
    const foreignOwner = await user('foreign-owner')
    const { workspace: foreignWorkspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Foreign parity',
      owner: foreignOwner,
    })
    await addWorkspaceMembership(connection.db, foreignWorkspace.id, owner, 'member')
    const foreignChannelId = crypto.randomUUID()
    await createGroupChannelWithGrants(connection.db, foreignWorkspace.id, foreignOwner, {
      candidates: groupCreationCandidatesFromGrants(foreignWorkspace.id, {
        audienceGrants: [
          audience(foreignChannelId, foreignOwner, 'gra_foreign_owner'),
          audience(foreignChannelId, owner, 'gra_foreign_member'),
        ],
        enlistmentGrants: [],
      }),
      channelId: foreignChannelId,
      idempotencyKey: crypto.randomUUID(),
      now: NOW,
      title: 'Foreign group',
    })
    const foreign = await post(foreignOwner, 'foreign', {}, foreignChannelId, foreignWorkspace.id)

    const messages = {
      byLeaver,
      byRevoked,
      early,
      earlyReply,
      earlyThreadReply,
      foreign,
      late,
      lateReply,
      lateRoot,
      lateRootReply,
      lateThreadReply,
      otherChannel,
      root,
    }
    return {
      channelId,
      helper,
      messageIds: Object.fromEntries(
        Object.entries(messages).map(([name, message]) => [name, message.id])
      ) as Record<keyof typeof messages, string>,
      principals: { bystander, foreigner, leaver, member, outsider, owner, revoked, sharee },
      post,
      workspaceId: workspace.id,
    }
  }

  type Fixture = Awaited<ReturnType<typeof visibilityFixture>>

  /** The single-message read the list used per trigger, kept only as the oracle. */
  async function oracleReadable(f: Fixture, principal: UserPrincipalRef, ids: readonly string[]) {
    const readable = new Set<string>()
    for (const id of ids) {
      const allowed = await getGroupMessageForUser(
        connection.db,
        f.workspaceId,
        f.channelId,
        id,
        principal,
        { now: new Date().toISOString() }
      ).then(
        () => true,
        (error: unknown) => {
          if (isUnavailable(error)) return false
          throw error
        }
      )
      if (allowed) readable.add(id)
    }
    return readable
  }

  async function setReadable(f: Fixture, principal: UserPrincipalRef, ids: readonly string[]) {
    return readableChannelMessageIdsForUser(
      connection.db,
      f.workspaceId,
      f.channelId,
      principal,
      ids,
      { now: new Date().toISOString() }
    ).catch((error: unknown) => {
      if (isUnavailable(error)) return new Set<string>()
      throw error
    })
  }

  test('the set reader admits exactly the messages the single read admits, for every principal', async () => {
    const f = await visibilityFixture()
    const ids = [...Object.values(f.messageIds), crypto.randomUUID()]
    const matrix: Record<string, string[]> = {}
    const byId = Object.fromEntries(Object.entries(f.messageIds).map(([name, id]) => [id, name]))
    for (const [name, principal] of Object.entries(f.principals)) {
      const oracle = await oracleReadable(f, principal, ids)
      const set = await setReadable(f, principal, ids)
      expect([...set].toSorted()).toEqual([...oracle].toSorted())
      matrix[name] = [...oracle].map((id) => byId[id]!).toSorted()
    }
    // The fixture really exercises each case, so equality above is not two empty sets agreeing.
    const inChannel = [
      'byLeaver',
      'byRevoked',
      'early',
      'earlyReply',
      'earlyThreadReply',
      'late',
      'lateReply',
      'lateRoot',
      'lateRootReply',
      'lateThreadReply',
      'root',
    ].toSorted()
    expect(matrix.owner).toEqual(inChannel)
    expect(matrix.member).toEqual(inChannel)
    expect(matrix.sharee).toEqual(inChannel)
    // A late joiner sees only what follows their join point; the early thread stays hidden whole.
    expect(matrix.outsider).toEqual(['late', 'lateReply', 'lateRoot', 'lateRootReply'])
    for (const name of ['leaver', 'revoked', 'bystander', 'foreigner'])
      expect(matrix[name]).toEqual([])
  }, 120_000)

  test('a page of turns lists exactly the turns the per-trigger read listed, superseded ones included', async () => {
    const f = await visibilityFixture()
    const createdAt = new Date(NOW)
    const triggers = Object.values(f.messageIds)
    const rows = triggers.flatMap((triggerMessageId, index) =>
      [1, 2].map((revision) => ({
        addresserUserId: f.principals.owner.userId,
        addressedLabel: `${f.workspaceId}:${f.helper.id}`,
        agentId: f.helper.id,
        causalId: `turn:${triggerMessageId}:${f.helper.id}:${revision}`,
        channelId: f.channelId,
        createdAt: new Date(createdAt.getTime() + index * 10 + revision),
        depth: 0,
        dispatchRevision: revision,
        id: crypto.randomUUID(),
        intentId: null,
        maxDepth: 2,
        maxTurns: 8,
        parentTurnId: null,
        responseMessageId: null,
        state: revision === 1 ? ('superseded' as const) : ('claimed' as const),
        triggerMessageId,
        updatedAt: createdAt,
        workspaceId: f.workspaceId,
      }))
    )
    await connection.db.insert(schema.addressedAgentTurns).values(rows)
    const all = await loadAddressedTurns(connection.db, f.workspaceId, f.channelId)

    for (const [name, principal] of Object.entries(f.principals)) {
      const listed = await listAddressedTurnsForUser(
        connection.db,
        f.workspaceId,
        f.channelId,
        principal,
        { limit: 200 }
      ).then(
        (page) => ({ ids: page.turns.map((turn) => `${turn.id}:${turn.state}`) }),
        (error: unknown) => ({ error: (error as Error).message })
      )
      const paged: string[] = []
      let pagingError: string | undefined
      let after: string | undefined
      for (;;) {
        const page = await listAddressedTurnsForUser(
          connection.db,
          f.workspaceId,
          f.channelId,
          principal,
          { limit: 3, ...(after ? { after } : {}) }
        ).catch((error: unknown) => {
          pagingError = (error as Error).message
          return null
        })
        if (!page) break
        paged.push(...page.turns.map((turn) => `${turn.id}:${turn.state}`))
        if (!page.nextAfter) break
        after = page.nextAfter
      }
      const readable = await oracleReadable(
        f,
        principal,
        all.map((turn) => turn.triggerMessageId)
      )
      const oracle = all
        .filter((turn) => readable.has(turn.triggerMessageId))
        .map((turn) => `${turn.id}:${turn.state}`)
      if ('error' in listed) {
        // The group gate runs before any trigger is read: a reader without the group is refused.
        expect([name, listed.error]).toEqual([name, 'Channel unavailable'])
        expect(pagingError).toBe('Channel unavailable')
        expect(oracle).toEqual([])
        continue
      }
      expect([name, listed.ids]).toEqual([name, oracle])
      expect([name, paged]).toEqual([name, oracle])
    }
  }, 120_000)

  test('a page with a hundred distinct triggers costs a fixed few statements', async () => {
    const f = await visibilityFixture()
    const triggers: string[] = []
    for (let index = 0; index < 100; index += 1)
      triggers.push((await f.post(f.principals.owner, `trigger ${index}`)).id)
    const createdAt = new Date(NOW)
    await connection.db.insert(schema.addressedAgentTurns).values(
      triggers.map((triggerMessageId, index) => ({
        addresserUserId: f.principals.owner.userId,
        addressedLabel: `${f.workspaceId}:${f.helper.id}`,
        agentId: f.helper.id,
        causalId: `turn:${triggerMessageId}:${f.helper.id}:1`,
        channelId: f.channelId,
        createdAt: new Date(createdAt.getTime() + index),
        depth: 0,
        dispatchRevision: 1,
        id: crypto.randomUUID(),
        intentId: null,
        maxDepth: 2,
        maxTurns: 8,
        parentTurnId: null,
        responseMessageId: null,
        state: 'claimed' as const,
        triggerMessageId,
        updatedAt: createdAt,
        workspaceId: f.workspaceId,
      }))
    )
    const tally = { statements: 0 }
    const page = await listAddressedTurnsForUser(
      countingStatements(connection.db, tally),
      f.workspaceId,
      f.channelId,
      f.principals.owner,
      { limit: 100 }
    )
    expect(page.turns).toHaveLength(100)
    // One single-message read per trigger made this page 1,715 statements.
    expect(tally.statements).toBeLessThanOrEqual(30)
  }, 120_000)
})
