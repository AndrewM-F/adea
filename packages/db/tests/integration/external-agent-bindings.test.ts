// External agents in a signed-in workspace (#387): a workspace agent bound to one person's link,
// against a real PostgreSQL. Covers who can bind, mark set up and post replies, the projection on
// list and detail reads, and a repeated reply id answering the message written the first time.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'

import {
  DEVICE_LEAD_PROFILE_PIN,
  externalAgentConversationRef,
  type UserPrincipalRef,
} from '@adea-ai/types'
import { eq } from 'drizzle-orm'

import { getAgentForUser, listAgentsForUser } from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createDirectAgentChannel } from '../../src/conversations'
import {
  bindExternalAgent,
  ExternalAgentBindingError,
  externalAgentReplyIdempotencyKey,
  markExternalAgentSetUp,
  postExternalAgentReply,
} from '../../src/external-agent-bindings'
import {
  acknowledgeExternalAgentReplies,
  createExternalAgentConnection,
  endExternalAgentSharedFiles,
  externalAgentCallbackVerified,
  ExternalAgentDeliveryConflictError,
  externalAgentLinkForBearer,
  externalAgentReplyTarget,
  issueExternalAgentOAuthTokens,
  listExternalAgentReplies,
  readExternalAgentSharedFile,
  recordExternalAgentDelivery,
  registerExternalAgentOAuthClient,
  renewExternalAgentConnectionToken,
  revokeExternalAgentConnection,
  saveExternalAgentSubscription,
  settleExternalAgentDelivery,
  storeExternalAgentReply,
  storeExternalAgentSharedFile,
} from '../../src/external-agents'
import { createUserWithAuthIdentity } from '../../src/identity'
import { createProject } from '../../src/projects'
import { agents, channels, messages, workspaceEvents } from '../../src/schema'
import { externalAgentSubscriptions } from '../../src/schema/external-agents'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody, textOf } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL

const digest = () => randomBytes(32).toString('hex')

const refusal = async (work: Promise<unknown>) => {
  try {
    await work
  } catch (error) {
    if (error instanceof ExternalAgentBindingError) return error.code
    throw error
  }
  throw new Error('expected a refusal')
}

describe.skipIf(!connectionUrl)('external agent bindings (#387)', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  const person = (label: string): Promise<UserPrincipalRef> =>
    createUserWithAuthIdentity(connection.db, {
      identity: { provider: 'better-auth', subject: `xab-${label}-${crypto.randomUUID()}` },
      profile: { displayName: label },
    })

  const workspaceOf = async (owner: UserPrincipalRef) =>
    (
      await createWorkspaceWithOwner(connection.db, {
        idempotencyKey: `xab-${crypto.randomUUID()}`,
        name: `Bindings ${crypto.randomUUID().slice(0, 8)}`,
        owner,
      })
    ).workspace.id

  const link = (owner: UserPrincipalRef, provider: 'grok_bot' | 'openai_dot' = 'grok_bot') =>
    createExternalAgentConnection(connection.db, owner, {
      provider,
      tokenDigest: digest(),
      recipientKey: randomBytes(32).toString('base64url'),
      label: 'Grok',
    })

  test('a new connection key signs the agent out and leaves it waiting, with its agent', async () => {
    const owner = await person('owner')
    const workspaceId = await workspaceOf(owner)
    const linked = await link(owner)
    const agent = await bindExternalAgent(connection.db, workspaceId, owner, {
      connectionId: linked.id,
      name: 'Grok',
    })
    const { clientId } = await registerExternalAgentOAuthClient(connection.db, {
      clientId: `xcl_${randomBytes(20).toString('hex')}`,
      clientName: 'Grok',
      redirectUris: ['https://grok.test/callback'],
    })
    const [access, first, second] = [digest(), digest(), digest()]
    await issueExternalAgentOAuthTokens(connection.db, {
      connectionId: linked.id,
      clientId,
      accessDigest: access,
      accessExpiresAt: new Date(Date.now() + 60_000),
      refreshDigest: digest(),
      refreshExpiresAt: new Date(Date.now() + 60_000),
    })
    const signsIn = async (token: string) =>
      (await externalAgentLinkForBearer(connection.db, token, new Date())) !== undefined
    const renew = (by: UserPrincipalRef, token: string) =>
      renewExternalAgentConnectionToken(connection.db, by, linked.id, token)
    expect(await signsIn(access)).toBe(true)
    expect(await renew(await person('stranger'), first)).toBeUndefined()
    expect(await signsIn(access)).toBe(true)
    expect(await renew(owner, first)).toMatchObject({ id: linked.id, state: 'pending' })
    expect(await signsIn(access)).toBe(false)
    expect(await signsIn(first)).toBe(true)
    await renew(owner, second)
    expect(await signsIn(first)).toBe(false)
    expect(
      (await getAgentForUser(connection.db, workspaceId, agent.id, owner))?.external?.state
    ).toBe('pending')
    await revokeExternalAgentConnection(connection.db, owner, linked.id)
    expect(await renew(owner, first)).toBeUndefined()
  })

  test('ending shared files stops every link given out for one connection, for its owner only', async () => {
    const owner = await person('owner')
    const [first, second] = [await link(owner), await link(owner)]
    const now = new Date()
    const share = async (connectionId: string) => {
      const tokenDigest = digest()
      await storeExternalAgentSharedFile(connection.db, owner, connectionId, {
        tokenDigest,
        name: 'notes.txt',
        mimeType: 'text/plain',
        sizeBytes: 5,
        content: 'aGVsbG8=',
        now,
      })
      return async () =>
        (await readExternalAgentSharedFile(connection.db, tokenDigest, now)) !== undefined
    }
    const served = [await share(first.id), await share(first.id), await share(second.id)]
    const which = () => Promise.all(served.map((works) => works()))
    expect(await which()).toEqual([true, true, true])
    expect(
      await endExternalAgentSharedFiles(connection.db, await person('stranger'), first.id)
    ).toBeUndefined()
    expect(await which()).toEqual([true, true, true])
    expect(await endExternalAgentSharedFiles(connection.db, owner, first.id)).toBe(2)
    expect(await which()).toEqual([false, false, true])
    expect(await endExternalAgentSharedFiles(connection.db, owner, first.id)).toBe(0)
  })

  test('binds a link once, pinned to the device lead profile, and projects it', async () => {
    const owner = await person('owner')
    const workspaceId = await workspaceOf(owner)
    const linked = await link(owner, 'openai_dot')
    const agent = await bindExternalAgent(connection.db, workspaceId, owner, {
      connectionId: linked.id,
      name: '  Dot  ',
    })
    expect(agent.name).toBe('Dot')
    expect(agent.profile).toMatchObject({
      id: DEVICE_LEAD_PROFILE_PIN.profileId,
      version: DEVICE_LEAD_PROFILE_PIN.profileVersion,
    })
    expect(agent.isWorkspaceLead).toBe(false)
    expect(agent.external).toEqual({
      provider: 'openai_dot',
      state: 'pending',
      webhookSet: false,
      sharedContext: true,
      groups: true,
      ownerUserId: owner.userId,
    })
    const events = await connection.db
      .select({ eventType: workspaceEvents.eventType })
      .from(workspaceEvents)
      .where(eq(workspaceEvents.workspaceId, workspaceId))
    expect(events.map((event) => event.eventType)).toContain('agent.created')

    const agentCount = async () =>
      (
        await connection.db
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.workspaceId, workspaceId))
      ).length
    const before = await agentCount()
    expect(
      await refusal(
        bindExternalAgent(connection.db, workspaceId, owner, {
          connectionId: linked.id,
          name: 'Again',
        })
      )
    ).toBe('already_bound')
    // The refused second bind left no agent behind.
    expect(await agentCount()).toBe(before)

    const listed = await listAgentsForUser(connection.db, workspaceId, owner)
    expect(listed.find((entry) => entry.id === agent.id)?.external?.provider).toBe('openai_dot')
    const set = await markExternalAgentSetUp(connection.db, workspaceId, agent.id, owner)
    expect(set.external?.webhookSet).toBe(true)
    expect(
      (await getAgentForUser(connection.db, workspaceId, agent.id, owner))?.external?.webhookSet
    ).toBe(true)
  })

  test("refuses another person's link, a revoked link and a member who cannot manage agents", async () => {
    const owner = await person('owner')
    const other = await person('other')
    const workspaceId = await workspaceOf(owner)
    await addWorkspaceMembership(connection.db, workspaceId, other, 'member')
    const othersLink = await link(other)
    expect(
      await refusal(
        bindExternalAgent(connection.db, workspaceId, owner, {
          connectionId: othersLink.id,
          name: 'Theirs',
        })
      )
    ).toBe('not_found')
    // A plain member manages no agents, even with a link of their own.
    await expect(
      bindExternalAgent(connection.db, workspaceId, other, {
        connectionId: othersLink.id,
        name: 'Mine',
      })
    ).rejects.toThrow('Agent unavailable')
    const revoked = await link(owner)
    await revokeExternalAgentConnection(connection.db, owner, revoked.id)
    expect(
      await refusal(
        bindExternalAgent(connection.db, workspaceId, owner, {
          connectionId: revoked.id,
          name: 'Gone',
        })
      )
    ).toBe('not_found')
  })

  test('revocation and cancellation reject already-resolved reply claims, and retries preserve conversation custody', async () => {
    const owner = await person('owner')
    const linked = await link(owner)
    const now = new Date()
    const input = {
      deliveryKey: 'delivery-1',
      purpose: 'message' as const,
      conversationRef: `conv_${'a'.repeat(64)}`,
      claimDigest: randomBytes(32).toString('hex'),
      answerDueAt: new Date(now.getTime() + 60_000),
      claimExpiresAt: new Date(now.getTime() + 120_000),
    }
    const first = await recordExternalAgentDelivery(connection.db, owner, linked.id, input)
    expect(first).toBeDefined()
    expect(await recordExternalAgentDelivery(connection.db, owner, linked.id, input)).toEqual(first)
    await expect(
      recordExternalAgentDelivery(connection.db, owner, linked.id, {
        ...input,
        conversationRef: `conv_${'b'.repeat(64)}`,
      })
    ).rejects.toBeInstanceOf(ExternalAgentDeliveryConflictError)
    const target = await externalAgentReplyTarget(connection.db, {
      connectionId: linked.id,
      claimDigest: input.claimDigest,
      now,
    })
    if ('refused' in target) throw new Error(target.refused)
    await settleExternalAgentDelivery(connection.db, owner, linked.id, input.deliveryKey, {
      state: 'cancelled',
    })
    const sealed = { enc: 'sealed-key', ciphertext: 'sealed-body' }
    expect(
      await storeExternalAgentReply(connection.db, target, { replyId: 'reply-1', sealed })
    ).toEqual({ refused: 'delivery_cancelled' })

    const next = {
      ...input,
      deliveryKey: 'delivery-2',
      claimDigest: randomBytes(32).toString('hex'),
    }
    await recordExternalAgentDelivery(connection.db, owner, linked.id, next)
    const active = await externalAgentReplyTarget(connection.db, {
      connectionId: linked.id,
      claimDigest: next.claimDigest,
      now,
    })
    if ('refused' in active) throw new Error(active.refused)
    await revokeExternalAgentConnection(connection.db, owner, linked.id)
    expect(
      await storeExternalAgentReply(connection.db, active, { replyId: 'reply-2', sealed })
    ).toEqual({ refused: 'connection_revoked' })
    expect(await listExternalAgentReplies(connection.db, owner, linked.id)).toEqual([])
    expect(
      await recordExternalAgentDelivery(connection.db, owner, linked.id, {
        ...next,
        deliveryKey: 'delivery-3',
      })
    ).toBeUndefined()
  })

  test('subscribing drops the link’s expired subscriptions and refuses a new one past 100 live ones', async () => {
    const owner = await person('owner')
    const linked = await link(owner, 'openai_dot')
    const other = await link(owner, 'openai_dot')
    const now = new Date()
    const later = new Date(now.getTime() + 60_000)
    const earlier = new Date(now.getTime() - 60_000)
    const subscription = (refreshBefore: Date, connectionId = linked.id) => ({
      id: `sub_${randomBytes(20).toString('hex')}`,
      connectionId,
      eventName: 'message',
      callbackDigest: randomBytes(32).toString('hex'),
      sealed: { enc: 'sealed-key', ciphertext: 'sealed-body' },
      refreshBefore,
      verifiedAt: now,
    })
    const save = (input: ReturnType<typeof subscription>) =>
      saveExternalAgentSubscription(connection.db, { ...input, now })
    const idsOf = async (connectionId: string) =>
      (
        await connection.db
          .select({ id: externalAgentSubscriptions.id })
          .from(externalAgentSubscriptions)
          .where(eq(externalAgentSubscriptions.connectionId, connectionId))
      ).map((row) => row.id)

    const expired = subscription(earlier)
    const lapsed = subscription(earlier)
    const others = subscription(earlier, other.id)
    await connection.db.insert(externalAgentSubscriptions).values([expired, lapsed, others])
    // Renewing one that lapsed keeps when its callback was checked; the other expired one goes.
    await save({ ...lapsed, refreshBefore: later, verifiedAt: new Date(0) })
    expect(await idsOf(linked.id)).toEqual([lapsed.id])
    expect(
      await externalAgentCallbackVerified(connection.db, {
        connectionId: linked.id,
        callbackDigest: lapsed.callbackDigest,
        since: earlier,
      })
    ).toBe(true)
    expect(await idsOf(other.id)).toEqual([others.id])

    await connection.db
      .insert(externalAgentSubscriptions)
      .values(Array.from({ length: 98 }, () => subscription(later)))
    // Two at once, with room for one: the count and the write are one step.
    const raced = await Promise.allSettled([save(subscription(later)), save(subscription(later))])
    expect(raced.map((result) => result.status).toSorted()).toEqual(['fulfilled', 'rejected'])
    const reasons = raced.flatMap((result) =>
      result.status === 'rejected' ? [(result.reason as Error).name] : []
    )
    expect(reasons).toEqual(['ExternalAgentSubscriptionLimitError'])
    expect(await idsOf(linked.id)).toHaveLength(100)
    // Renewing still works at the limit, and another link has its own.
    expect((await save({ ...lapsed, refreshBefore: later })).id).toBe(lapsed.id)
    await save(subscription(later, other.id))
    expect(await idsOf(other.id)).toHaveLength(1)
  })

  test('one claim takes at most 50 reply ids, and a repeat of a known one stays the same reply', async () => {
    const owner = await person('owner')
    const linked = await link(owner)
    const now = new Date()
    const targetOf = async (deliveryKey: string) => {
      const claimDigest = randomBytes(32).toString('hex')
      await recordExternalAgentDelivery(connection.db, owner, linked.id, {
        deliveryKey,
        purpose: 'message',
        conversationRef: `conv_${'a'.repeat(64)}`,
        claimDigest,
        answerDueAt: new Date(now.getTime() + 60_000),
        claimExpiresAt: new Date(now.getTime() + 120_000),
      })
      const target = await externalAgentReplyTarget(connection.db, {
        connectionId: linked.id,
        claimDigest,
        now,
      })
      if ('refused' in target) throw new Error(target.refused)
      return target
    }
    const sealed = { enc: 'sealed-key', ciphertext: 'sealed-body' }
    const first = await targetOf('delivery-1')
    const second = await targetOf('delivery-2')
    const reply = (target: typeof first, replyId: string) =>
      storeExternalAgentReply(connection.db, target, { replyId, sealed })
    for (let index = 1; index <= 50; index += 1)
      expect(await reply(first, `reply-${index}`)).toBe('stored')
    // Replies the device took still count.
    const waiting = await listExternalAgentReplies(connection.db, owner, linked.id)
    await acknowledgeExternalAgentReplies(
      connection.db,
      owner,
      linked.id,
      waiting!.map((entry) => entry.id)
    )
    expect(await reply(first, 'reply-51')).toEqual({ refused: 'reply_limit' })
    expect(await reply(first, 'reply-1')).toBe('duplicate')
    expect(await reply(second, 'reply-1')).toEqual({ refused: 'reply_id_conflict' })
    expect(await reply(second, 'reply-51')).toBe('stored')
  })

  test('only the link owner marks it set up or posts its replies, in its own direct chat', async () => {
    const owner = await person('owner')
    const admin = await person('admin')
    const workspaceId = await workspaceOf(owner)
    await addWorkspaceMembership(connection.db, workspaceId, admin, 'admin')
    const linked = await link(owner)
    const agent = await bindExternalAgent(connection.db, workspaceId, owner, {
      connectionId: linked.id,
      name: 'Grok',
    })
    expect(await refusal(markExternalAgentSetUp(connection.db, workspaceId, agent.id, admin))).toBe(
      'not_found'
    )
    const channel = await createDirectAgentChannel(connection.db, workspaceId, agent.id, owner)

    const now = new Date()
    const conversationRef = await externalAgentConversationRef(workspaceId, channel.id)
    const createDelivery = async (deliveryKey: string, origin: string) => {
      const claimDigest = randomBytes(32).toString('hex')
      await recordExternalAgentDelivery(connection.db, owner, linked.id, {
        deliveryKey,
        conversationRef: origin,
        purpose: 'message',
        claimDigest,
        answerDueAt: new Date(now.getTime() + 60_000),
        claimExpiresAt: new Date(now.getTime() + 120_000),
      })
      const target = await externalAgentReplyTarget(connection.db, {
        connectionId: linked.id,
        claimDigest,
        now,
      })
      if ('refused' in target) throw new Error(target.refused)
      return target
    }
    const target = await createDelivery('delivery-1', conversationRef)
    const otherTarget = await createDelivery('delivery-2', `conv_${'b'.repeat(64)}`)
    const sealed = { enc: 'sealed-key', ciphertext: 'sealed-body' }
    expect(
      await storeExternalAgentReply(connection.db, target, { replyId: 'reply-1', sealed })
    ).toBe('stored')
    expect(
      await storeExternalAgentReply(connection.db, otherTarget, { replyId: 'wrong-origin', sealed })
    ).toBe('stored')
    expect(
      await refusal(
        postExternalAgentReply(connection.db, workspaceId, channel.id, owner, {
          agentId: agent.id,
          replyId: 'wrong-origin',
          ...sealedBody('wrong origin'),
        })
      )
    ).toBe('not_found')
    expect(
      await refusal(
        postExternalAgentReply(connection.db, workspaceId, channel.id, owner, {
          agentId: agent.id,
          replyId: 'no-receipt',
          ...sealedBody('unsolicited'),
        })
      )
    ).toBe('not_found')

    const first = sealedBody('hello from grok')
    const posted = await postExternalAgentReply(connection.db, workspaceId, channel.id, owner, {
      agentId: agent.id,
      replyId: 'reply-1',
      ...first,
    })
    expect(posted.created).toBe(true)
    expect(posted.message.id).toBe(first.id)
    expect(posted.message.sender).toEqual({ kind: 'agent', agentId: agent.id })
    expect(textOf(posted.message)).toBe('hello from grok')

    // The desktop restarted before acking: it re-seals the same reply under a new message id.
    const again = await postExternalAgentReply(connection.db, workspaceId, channel.id, owner, {
      agentId: agent.id,
      replyId: 'reply-1',
      ...sealedBody('hello from grok'),
    })
    expect(again).toEqual({ message: posted.message, created: false })
    const stored = await connection.db
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.idempotencyKey, externalAgentReplyIdempotencyKey(linked.id, 'reply-1')))
    expect(stored).toHaveLength(1)
    const pending = await listExternalAgentReplies(connection.db, owner, linked.id)
    const receipt = pending?.find((reply) => reply.replyId === 'reply-1')
    expect(receipt).toBeDefined()
    expect(
      await acknowledgeExternalAgentReplies(connection.db, owner, linked.id, [receipt!.id])
    ).toBe(1)
    expect(
      await acknowledgeExternalAgentReplies(connection.db, owner, linked.id, [receipt!.id])
    ).toBe(0)
    expect(
      (await listExternalAgentReplies(connection.db, owner, linked.id))?.map(
        (reply) => reply.replyId
      )
    ).toEqual(['wrong-origin'])
    expect(
      await storeExternalAgentReply(connection.db, target, { replyId: 'reply-1', sealed })
    ).toBe('duplicate')
    expect(
      await storeExternalAgentReply(connection.db, otherTarget, { replyId: 'reply-1', sealed })
    ).toEqual({ refused: 'reply_id_conflict' })
    expect(
      await postExternalAgentReply(connection.db, workspaceId, channel.id, owner, {
        agentId: agent.id,
        replyId: 'reply-1',
        ...sealedBody('hello from grok'),
      })
    ).toEqual({ message: posted.message, created: false })

    expect(
      await refusal(
        postExternalAgentReply(connection.db, workspaceId, channel.id, admin, {
          agentId: agent.id,
          replyId: 'reply-2',
          ...sealedBody('not yours'),
        })
      )
    ).toBe('not_found')
    const project = await createProject(connection.db, workspaceId, owner, {
      iconKey: 'folder',
      name: `Elsewhere ${crypto.randomUUID().slice(0, 8)}`,
    })
    const [projectChannel] = await connection.db
      .select({ id: channels.id })
      .from(channels)
      .where(eq(channels.projectId, project.id))
      .limit(1)
    expect(
      await refusal(
        postExternalAgentReply(connection.db, workspaceId, projectChannel!.id, owner, {
          agentId: agent.id,
          replyId: 'reply-3',
          ...sealedBody('wrong chat'),
        })
      )
    ).toBe('not_found')

    await revokeExternalAgentConnection(connection.db, owner, linked.id)
    expect(
      await refusal(
        postExternalAgentReply(connection.db, workspaceId, channel.id, owner, {
          agentId: agent.id,
          replyId: 'reply-4',
          ...sealedBody('after revoke'),
        })
      )
    ).toBe('not_found')
    expect(
      (await getAgentForUser(connection.db, workspaceId, agent.id, owner))?.external?.state
    ).toBe('revoked')
  })
})
