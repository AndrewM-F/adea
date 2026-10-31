import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'

import { accountConversationInbox } from '../../src/account-inbox'
import { accountWorkspaceSummaries } from '../../src/account-summary'
import { createDatabase, type AgentHqDatabase, type DatabaseConnection } from '../../src/connection'
import { createContentRef, getContentRefForUser } from '../../src/content-refs'
import { listContentReplicasForUser, upsertContentReplica } from '../../src/content-replicas'
import { classifyWorkspaceEventsForUser } from '../../src/event-visibility'
import {
  createGroupChannel,
  createMessage,
  getMessageForUser,
  listMessagesForUser,
  setChannelParticipants,
} from '../../src/conversations'
import { createTemporaryUserSession } from '../../src/identity'
import { filterVisibleMessageRows } from '../../src/message-visibility'
import { createProject } from '../../src/projects'
import { setProjectVisibility } from '../../src/project-sharing'
import { listReadStateForUser, markChannelReadState } from '../../src/read-state'
import { channels, messages, workspaceMemberships } from '../../src/schema'
import { searchWorkspaceForUser } from '../../src/search'
import { createWorkspaceWithOwner } from '../../src/workspaces'

/**
 * Reply and thread-ancestry visibility on real data. A message is shown only while its whole
 * reference chain resolves inside its own channel. A broken chain hides the message and every
 * descendant from history, reads, writes, search, events, encrypted content, unread counts and
 * the exposed frontier.
 */

const url = process.env.DATABASE_URL
const CHECKSUM = 'c'.repeat(64)

function eventFor(messageId: string, workspaceSequence: number) {
  return {
    aggregateId: messageId,
    aggregateType: 'message',
    actor: null,
    correlationId: null,
    eventId: crypto.randomUUID(),
    eventType: 'message.updated',
    occurredAt: new Date(),
    payload: { messageId },
    schemaVersion: 1,
    workspaceSequence,
  }
}

function contentRefEventFor(contentRefId: string, workspaceSequence: number) {
  return {
    ...eventFor(contentRefId, workspaceSequence),
    aggregateId: contentRefId,
    aggregateType: 'content_ref',
    eventType: 'content.availability_changed',
    payload: { contentRefId },
  }
}

describe.skipIf(!url)('message reference ancestry visibility', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(url!)
  })
  afterAll(() => connection.close())

  /** A workspace whose owner and member both take part in one group channel, plus a second channel. */
  async function fixture() {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    })
    const recipient = await createTemporaryUserSession(connection.db, {
      credentialDigest: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Visibility workspace',
      owner: owner.principal,
    })
    await connection.db.insert(workspaceMemberships).values({
      role: 'member',
      userId: recipient.principal.userId,
      workspaceId: workspace.id,
    })
    const channel = await createGroupChannel(connection.db, workspace.id, owner.principal, {
      idempotencyKey: crypto.randomUUID(),
      title: 'Audience group',
    })
    await setChannelParticipants(
      connection.db,
      workspace.id,
      channel.id,
      owner.principal,
      [owner.principal, { kind: 'user', userId: recipient.principal.userId }],
      channel.version
    )
    const other = await createGroupChannel(connection.db, workspace.id, owner.principal, {
      idempotencyKey: crypto.randomUUID(),
      title: 'Other group',
    })
    return { channel, other, owner, recipient, workspace }
  }

  type Fixture = Awaited<ReturnType<typeof fixture>>

  function post(f: Fixture, input: Record<string, unknown>, channelId = f.channel.id) {
    return createMessage(connection.db, f.workspace.id, channelId, f.owner.principal, {
      idempotencyKey: crypto.randomUUID(),
      sender: { kind: 'user', userId: f.owner.principal.userId },
      ...input,
    })
  }

  test('a missing reference ancestor fails closed', async () => {
    const candidateId = crypto.randomUUID()
    const missingAncestorId = crypto.randomUUID()
    const channelId = crypto.randomUUID()
    const workspaceId = crypto.randomUUID()
    let referenceReads = 0
    const database = {
      select: () => ({
        from: () => ({
          where: async () => {
            referenceReads += 1
            return referenceReads === 1
              ? [
                  {
                    channelId,
                    id: candidateId,
                    replyToMessageId: missingAncestorId,
                    threadRootMessageId: null,
                    workspaceId,
                  },
                ]
              : []
          },
        }),
      }),
    } as unknown as AgentHqDatabase
    const visible = await filterVisibleMessageRows(database, [{ id: candidateId }])
    expect(visible).toEqual([])
    expect(referenceReads).toBe(2)
  })

  test('reference chains allow 64 links and fail closed at 65', async () => {
    const f = await fixture()
    const root = await post(f, { bodyText: 'Reference boundary root' })
    const ids = Array.from({ length: 65 }, () => crypto.randomUUID())
    const chain = await connection.db
      .insert(messages)
      .values(
        ids.map((id, index) => ({
          bodyText: `Reference boundary ${index + 1}`,
          channelId: f.channel.id,
          createPayloadHash: CHECKSUM,
          id,
          idempotencyKey: `reference-boundary-${crypto.randomUUID()}`,
          replyToMessageId: index === 0 ? root.id : ids[index - 1]!,
          senderKind: 'user' as const,
          senderUserId: f.owner.principal.userId,
          workspaceId: f.workspace.id,
        }))
      )
      .returning()
    const byId = new Map(chain.map((row) => [row.id, row]))
    const visible = await filterVisibleMessageRows(connection.db, [
      byId.get(ids[63])!,
      byId.get(ids[64])!,
    ])
    expect(visible.map(({ id }) => id)).toEqual([ids[63]])
  }, 30_000)

  test('reply references cannot cross project and channel ownership', async () => {
    const f = await fixture()
    const privateProject = await createProject(connection.db, f.workspace.id, f.owner.principal, {
      iconKey: 'private',
      name: `Private ${crypto.randomUUID()}`,
    })
    await setProjectVisibility(
      connection.db,
      f.workspace.id,
      privateProject.id,
      f.owner.principal,
      'members'
    )
    const [privateChannel] = await connection.db
      .select()
      .from(channels)
      .where(eq(channels.projectId, privateProject.id))
    const privateParent = await post(f, { bodyText: 'Private project parent' }, privateChannel!.id)
    const contentRefId = crypto.randomUUID()
    await createContentRef(connection.db, f.workspace.id, f.owner.principal, {
      availability: 'available',
      contentType: 'message_body',
      digestSha256: '1'.repeat(64),
      id: contentRefId,
      keyVersion: 1,
      schemaVersion: 1,
      sensitivity: 'restricted',
      storagePolicy: 'local_authority',
      synchronizationPolicy: 'agent_hq_e2ee_sync',
    })
    const publicChild = await post(f, { bodyContentRefId: contentRefId })
    // Model a legacy/corrupt cross-channel reference that the public write path rejects.
    await connection.db
      .update(messages)
      .set({ replyToMessageId: privateParent.id })
      .where(eq(messages.id, publicChild.id))

    expect(
      await getContentRefForUser(connection.db, f.workspace.id, contentRefId, f.recipient.principal)
    ).toBeNull()
    await expect(
      getMessageForUser(connection.db, f.workspace.id, publicChild.id, f.recipient.principal)
    ).rejects.toThrow('Message unavailable')
  }, 30_000)

  test('ordinary message ContentRefs follow current channel participation for reads, writes and events', async () => {
    const f = await fixture()
    const contentRefId = crypto.randomUUID()
    await createContentRef(connection.db, f.workspace.id, f.owner.principal, {
      availability: 'available',
      contentType: 'message_body',
      digestSha256: 'e'.repeat(64),
      id: contentRefId,
      keyVersion: 1,
      schemaVersion: 1,
      sensitivity: 'restricted',
      storagePolicy: 'local_authority',
      synchronizationPolicy: 'agent_hq_e2ee_sync',
    })
    await post(f, { bodyContentRefId: contentRefId })
    const replicaInput = {
      availability: 'available' as const,
      ciphertext: 'AAAAAAAAAAAAAAAAAAAAAA',
      digestSha256: 'e'.repeat(64),
      keyEpochId: crypto.randomUUID(),
      nonce: 'AAAAAAAAAAAAAAAA',
      replicaKind: 'agent_hq_e2ee_sync' as const,
      revision: 1,
      schemaVersion: 1,
    }
    await upsertContentReplica(
      connection.db,
      f.workspace.id,
      contentRefId,
      f.recipient.principal,
      replicaInput
    )
    expect(
      await getContentRefForUser(connection.db, f.workspace.id, contentRefId, f.recipient.principal)
    ).not.toBeNull()
    expect(
      await listContentReplicasForUser(
        connection.db,
        f.workspace.id,
        contentRefId,
        f.recipient.principal
      )
    ).toHaveLength(1)
    expect(
      (
        await classifyWorkspaceEventsForUser(
          connection.db,
          f.workspace.id,
          f.recipient.principal.userId,
          [contentRefEventFor(contentRefId, 1)]
        )
      )?.map(({ kind }) => kind)
    ).toEqual(['deliver'])

    const [channelBeforeRemoval] = await connection.db
      .select({ version: channels.version })
      .from(channels)
      .where(eq(channels.id, f.channel.id))
      .limit(1)
    await setChannelParticipants(
      connection.db,
      f.workspace.id,
      f.channel.id,
      f.owner.principal,
      [f.owner.principal],
      channelBeforeRemoval!.version
    )
    expect(
      await getContentRefForUser(connection.db, f.workspace.id, contentRefId, f.recipient.principal)
    ).toBeNull()
    await expect(
      listContentReplicasForUser(connection.db, f.workspace.id, contentRefId, f.recipient.principal)
    ).rejects.toThrow('Content replica unavailable')
    await expect(
      upsertContentReplica(connection.db, f.workspace.id, contentRefId, f.recipient.principal, {
        ...replicaInput,
        revision: 2,
      })
    ).rejects.toThrow('Content replica unavailable')
    expect(
      (
        await classifyWorkspaceEventsForUser(
          connection.db,
          f.workspace.id,
          f.recipient.principal.userId,
          [contentRefEventFor(contentRefId, 2)]
        )
      )?.map(({ kind }) => kind)
    ).toEqual(['withheld'])
  }, 30_000)

  /**
   * A read channel, then an anchor message with a chain of bare replies, a thread rooted at a
   * bare reply, and an encrypted bare reply. `breakAncestry` repoints the anchor at a message in
   * another channel, which hides the anchor and everything that descends from it.
   */
  async function bareReplyAncestryFixture() {
    const f = await fixture()
    const visibleRoot = await post(f, { bodyText: 'Visible root' })
    await markChannelReadState(
      connection.db,
      f.workspace.id,
      f.channel.id,
      f.recipient.principal,
      'read'
    )
    const elsewhere = await post(f, { bodyText: 'Message in another channel' }, f.other.id)
    const anchor = await post(f, { bodyText: 'Anchor of the reply chain' })
    const token = `barechain-${crypto.randomUUID()}`
    const bareB = await post(f, {
      bodyText: `SEARCH-${token}-B`,
      mentions: [{ kind: 'user', userId: f.recipient.principal.userId }],
      replyToMessageId: anchor.id,
    })
    const bareC = await post(f, { bodyText: `SEARCH-${token}-C`, replyToMessageId: bareB.id })
    const rootedAtBareB = await post(f, {
      bodyText: 'Thread rooted at a reply whose parent is hidden',
      replyToMessageId: bareB.id,
      threadRootMessageId: bareB.id,
    })
    const encryptedRefId = crypto.randomUUID()
    await createContentRef(connection.db, f.workspace.id, f.owner.principal, {
      availability: 'available',
      contentType: 'message_body',
      digestSha256: 'f'.repeat(64),
      id: encryptedRefId,
      keyVersion: 1,
      schemaVersion: 1,
      sensitivity: 'restricted',
      storagePolicy: 'local_authority',
      synchronizationPolicy: 'agent_hq_e2ee_sync',
    })
    const encryptedBareReply = await post(f, {
      bodyContentRefId: encryptedRefId,
      replyToMessageId: anchor.id,
    })
    const replica = await upsertContentReplica(
      connection.db,
      f.workspace.id,
      encryptedRefId,
      f.recipient.principal,
      {
        availability: 'available',
        ciphertext: 'AAAAAAAAAAAAAAAAAAAAAA',
        digestSha256: 'f'.repeat(64),
        keyEpochId: crypto.randomUUID(),
        nonce: 'AAAAAAAAAAAAAAAA',
        replicaKind: 'agent_hq_e2ee_sync',
        revision: 1,
        schemaVersion: 1,
      }
    )
    async function breakAncestry() {
      await connection.db
        .update(messages)
        .set({ replyToMessageId: elsewhere.id })
        .where(eq(messages.id, anchor.id))
    }
    return {
      anchor,
      bareB,
      bareC,
      breakAncestry,
      encryptedBareReply,
      encryptedRefId,
      f,
      replica,
      rootedAtBareB,
      token,
      visibleRoot,
    }
  }

  test('a thread-root-only write requires the root reply ancestry to be visible', async () => {
    const { f, bareB, breakAncestry } = await bareReplyAncestryFixture()
    await breakAncestry()
    const idempotencyKey = crypto.randomUUID()
    await expect(
      createMessage(connection.db, f.workspace.id, f.channel.id, f.owner.principal, {
        bodyText: 'Cannot join a hidden reply-root thread',
        idempotencyKey,
        sender: { kind: 'user', userId: f.owner.principal.userId },
        threadRootMessageId: bareB.id,
      })
    ).rejects.toThrow('Message unavailable')
    expect(
      await connection.db
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(eq(messages.workspaceId, f.workspace.id), eq(messages.idempotencyKey, idempotencyKey))
        )
    ).toEqual([])
  }, 30_000)

  test('broken ancestry hides bare replies from encrypted refs, replicas, message reads and history', async () => {
    const {
      anchor,
      bareB,
      bareC,
      breakAncestry,
      encryptedBareReply,
      encryptedRefId,
      f,
      replica,
      rootedAtBareB,
    } = await bareReplyAncestryFixture()
    expect(
      await getContentRefForUser(
        connection.db,
        f.workspace.id,
        encryptedRefId,
        f.recipient.principal
      )
    ).not.toBeNull()
    expect(
      await listContentReplicasForUser(
        connection.db,
        f.workspace.id,
        encryptedRefId,
        f.recipient.principal
      )
    ).toHaveLength(1)

    await breakAncestry()
    expect(
      await getContentRefForUser(
        connection.db,
        f.workspace.id,
        encryptedRefId,
        f.recipient.principal
      )
    ).toBeNull()
    await expect(
      listContentReplicasForUser(
        connection.db,
        f.workspace.id,
        encryptedRefId,
        f.recipient.principal
      )
    ).rejects.toThrow('Content replica unavailable')
    const hidden = [anchor.id, bareB.id, bareC.id, rootedAtBareB.id, encryptedBareReply.id]
    for (const messageId of hidden)
      await expect(
        getMessageForUser(connection.db, f.workspace.id, messageId, f.recipient.principal)
      ).rejects.toThrow('Message unavailable')
    const history = await listMessagesForUser(
      connection.db,
      f.workspace.id,
      f.channel.id,
      f.recipient.principal
    )
    for (const messageId of hidden)
      expect(history.messages.map(({ id }) => id)).not.toContain(messageId)
    await connection.db
      .update(messages)
      .set({ replyToMessageId: bareC.id })
      .where(eq(messages.id, bareB.id))
    await expect(
      getMessageForUser(connection.db, f.workspace.id, bareB.id, f.recipient.principal)
    ).rejects.toThrow('Message unavailable')
    await expect(
      getMessageForUser(connection.db, f.workspace.id, bareC.id, f.recipient.principal)
    ).rejects.toThrow('Message unavailable')
    expect(replica.outcome).toBe('created')
  }, 30_000)

  test('search hides bare replies once their ancestry breaks', async () => {
    const { bareB, bareC, breakAncestry, f, token } = await bareReplyAncestryFixture()
    expect(
      (
        await searchWorkspaceForUser(connection.db, f.workspace.id, f.recipient.principal, token)
      ).results.map((result) => result.messageId)
    ).toEqual(expect.arrayContaining([bareB.id, bareC.id]))

    await breakAncestry()
    const searched = await searchWorkspaceForUser(
      connection.db,
      f.workspace.id,
      f.recipient.principal,
      token
    )
    const found = searched.results.map((result) => result.messageId)
    expect(found).not.toContain(bareB.id)
    expect(found).not.toContain(bareC.id)
    expect(searched.privateResultsUnavailable).toBe(false)
  }, 30_000)

  test('events withhold bare replies once their ancestry breaks', async () => {
    const { bareB, bareC, breakAncestry, encryptedRefId, f } = await bareReplyAncestryFixture()
    expect(
      (
        await classifyWorkspaceEventsForUser(
          connection.db,
          f.workspace.id,
          f.recipient.principal.userId,
          [eventFor(bareB.id, 1), eventFor(bareC.id, 2), contentRefEventFor(encryptedRefId, 3)]
        )
      )?.map(({ kind }) => kind)
    ).toEqual(['deliver', 'deliver', 'deliver'])

    await breakAncestry()
    expect(
      (
        await classifyWorkspaceEventsForUser(
          connection.db,
          f.workspace.id,
          f.recipient.principal.userId,
          [eventFor(bareB.id, 4), eventFor(bareC.id, 5), contentRefEventFor(encryptedRefId, 6)]
        )
      )?.map(({ kind }) => kind)
    ).toEqual(['withheld', 'withheld', 'withheld'])
  }, 30_000)

  test('read-state unread counts include visible replies and exclude broken ancestry', async () => {
    const { breakAncestry, f } = await bareReplyAncestryFixture()
    const readState = async () =>
      (await listReadStateForUser(connection.db, f.workspace.id, f.recipient.principal)).find(
        ({ channelId }) => channelId === f.channel.id
      )
    // The anchor, the two bare replies and the encrypted bare reply are unread top-level messages;
    // the thread reply is unread in its thread.
    expect(await readState()).toMatchObject({
      threadUnreadCount: 1,
      topLevelUnreadCount: 4,
      unread: true,
    })

    await breakAncestry()
    expect(await readState()).toMatchObject({
      threadUnreadCount: 0,
      topLevelUnreadCount: 0,
      unread: false,
    })
  }, 30_000)

  test('account workspace summaries exclude broken-ancestry mentions and unread channels', async () => {
    const { breakAncestry, f } = await bareReplyAncestryFixture()
    const summary = async () =>
      (await accountWorkspaceSummaries(connection.db, f.recipient.principal)).find(
        ({ workspaceId }) => workspaceId === f.workspace.id
      )
    expect(await summary()).toMatchObject({ mentions: 1, unreadChannels: 1 })

    await breakAncestry()
    expect(await summary()).toMatchObject({ mentions: 0, unreadChannels: 0 })
  }, 30_000)

  test('account inbox unread counts and mentions exclude broken ancestry', async () => {
    const { breakAncestry, f } = await bareReplyAncestryFixture()
    const entry = async () =>
      (await accountConversationInbox(connection.db, f.recipient.principal)).conversations.find(
        ({ id }) => id === f.channel.id
      )
    expect(await entry()).toMatchObject({
      topLevelUnreadCount: 4,
      unread: true,
      unreadMentions: 1,
    })

    await breakAncestry()
    expect(await entry()).toMatchObject({
      topLevelUnreadCount: 0,
      unread: false,
      unreadMentions: 0,
    })
  }, 30_000)

  test('read-state frontier stops at the newest visible message once ancestry breaks', async () => {
    const { breakAncestry, encryptedBareReply, f, visibleRoot } = await bareReplyAncestryFixture()
    const frontier = async () =>
      (await listReadStateForUser(connection.db, f.workspace.id, f.recipient.principal)).find(
        ({ channelId }) => channelId === f.channel.id
      )?.latestTopLevelSequence
    expect(await frontier()).toBe(encryptedBareReply.sequence)

    await breakAncestry()
    expect(await frontier()).toBe(visibleRoot.sequence)
  }, 30_000)

  test('account inbox frontier stops at the newest visible message once ancestry breaks', async () => {
    const { breakAncestry, encryptedBareReply, f, visibleRoot } = await bareReplyAncestryFixture()
    const frontier = async () =>
      (await accountConversationInbox(connection.db, f.recipient.principal)).conversations.find(
        ({ id }) => id === f.channel.id
      )?.latestTopLevelSequence
    expect(await frontier()).toBe(encryptedBareReply.sequence)

    await breakAncestry()
    expect(await frontier()).toBe(visibleRoot.sequence)
  }, 30_000)
})
