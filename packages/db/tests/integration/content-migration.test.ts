import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import { createDatabase, type DatabaseConnection } from '../../src/connection'
import {
  completeContentMigration,
  CONTENT_MIGRATION_PAGE_BYTES,
  ContentMigrationSealError,
  countUnsealedMessageBodies,
  listUnsealedMessageBodies,
  readContentMigrationState,
  sealUnsealedMessageBodies,
} from '../../src/content-migration'
import {
  createGroupChannel,
  createMessage,
  deleteMessage,
  editMessage,
} from '../../src/conversations'
import { createTemporaryUserSession } from '../../src/identity'
import { messages } from '../../src/schema'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'

const connectionUrl = process.env.DATABASE_URL

const seal = (workspaceId: string, messageId: string, field: 'body' | 'prompt' = 'body') => ({
  workspaceId,
  messageId,
  field,
  ckv: 1,
  nonce: 'AAAAAAAAAAAAAAAA',
  ciphertext: 'c2VhbGVk',
})

describe.skipIf(!connectionUrl)('content migration', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  async function user(name: string) {
    return createTemporaryUserSession(connection.db, {
      credentialDigest: `${name}-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
  }

  async function fixture(name: string) {
    const owner = await user(name)
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `${name}-${crypto.randomUUID()}`,
      name,
      owner: owner.principal,
    })
    const channel = await createGroupChannel(connection.db, workspace.id, owner.principal, {
      idempotencyKey: 'owner-group',
      title: 'Owner',
    })
    const post = (channelId: string, principal: typeof owner.principal, bodyText: string) =>
      createMessage(connection.db, workspace.id, channelId, principal, {
        bodyText,
        idempotencyKey: crypto.randomUUID(),
        sender: principal,
      })
    return { owner, workspace, channel, post }
  }

  const rows = (workspaceId: string) =>
    connection.db
      .select({ id: messages.id, bodyText: messages.bodyText, bodySealed: messages.bodySealed })
      .from(messages)
      .where(eq(messages.workspaceId, workspaceId))

  test('pages every text body in the workspace in order, private channels included', async () => {
    const { owner, workspace, channel, post } = await fixture('Content migration pages')
    const member = await user('Content migration member')
    await addWorkspaceMembership(connection.db, workspace.id, member.principal, 'member')
    const first = await post(channel.id, owner.principal, 'first')
    const group = await createGroupChannel(connection.db, workspace.id, member.principal, {
      idempotencyKey: 'private-group',
      title: 'Private',
    })
    const hidden = await post(group.id, member.principal, 'not for the owner')
    const second = await post(channel.id, owner.principal, 'second')
    const deleted = await post(channel.id, owner.principal, 'deleted')
    await deleteMessage(connection.db, workspace.id, deleted.id, owner.principal, deleted.version)
    const sealedId = crypto.randomUUID()
    await createMessage(connection.db, workspace.id, channel.id, owner.principal, {
      id: sealedId,
      bodySealed: seal('wsp', sealedId),
      idempotencyKey: crypto.randomUUID(),
      sender: owner.principal,
    })

    const page = await listUnsealedMessageBodies(connection.db, workspace.id, { limit: 2 })
    // A group the owner is not in is paged too: no text may stay readable on the server.
    expect(page.bodies.map((body) => [body.id, body.bodyText, body.version])).toEqual([
      [first.id, 'first', 1],
      [hidden.id, 'not for the owner', 1],
    ])
    expect(page.nextAfterSequence).toBe(hidden.sequence)
    const next = await listUnsealedMessageBodies(connection.db, workspace.id, {
      afterSequence: page.nextAfterSequence!,
      limit: 2,
    })
    expect(next).toEqual({
      bodies: [
        {
          id: second.id,
          channelId: channel.id,
          sequence: second.sequence,
          version: 1,
          bodyText: 'second',
          createdAt: expect.any(Date),
        },
      ],
      nextAfterSequence: null,
    })
    expect(await countUnsealedMessageBodies(connection.db, workspace.id)).toBe(3)
  })

  test('replaces text with a bound seal once, keeps edits, refuses foreign seals and marks completion', async () => {
    const { owner, workspace, channel, post } = await fixture('Content migration seals')
    const state = await readContentMigrationState(connection.db, workspace.id)
    expect(state).toEqual({ controlPlaneWorkspaceId: expect.any(String), migratedAt: null })
    const cp = state!.controlPlaneWorkspaceId
    const one = await post(channel.id, owner.principal, 'one')
    const two = await post(channel.id, owner.principal, 'two')
    const before = await rows(workspace.id)
    const seal1 = { version: 1, sealed: seal(cp, one.id) }

    // A seal for another workspace, another field, a repeated message or a bad version refuses
    // the whole batch and writes nothing.
    for (const batch of [
      [seal1, { version: 1, sealed: seal('wsp_01JABCDEF0123456789ABCDEFG', two.id) }],
      [seal1, { version: 1, sealed: seal(cp, two.id, 'prompt') }],
      [seal1, seal1],
      [{ version: 0, sealed: seal(cp, one.id) }],
      [],
    ])
      await expect(
        sealUnsealedMessageBodies(connection.db, workspace.id, batch)
      ).rejects.toBeInstanceOf(ContentMigrationSealError)
    expect(await rows(workspace.id)).toEqual(before)

    // An edit made after the device read the text stands; the stale seal is passed over.
    const edited = await editMessage(
      connection.db,
      workspace.id,
      two.id,
      owner.principal,
      { bodyText: 'two, edited' },
      two.version
    )
    const stale = await sealUnsealedMessageBodies(connection.db, workspace.id, [
      seal1,
      { version: 1, sealed: seal(cp, two.id) },
    ])
    expect(stale).toEqual({ sealed: 1, migratedAt: null })
    const retried = await sealUnsealedMessageBodies(connection.db, workspace.id, [seal1])
    expect(retried).toEqual({ sealed: 0, migratedAt: null })
    expect(await countUnsealedMessageBodies(connection.db, workspace.id)).toBe(1)

    const done = await sealUnsealedMessageBodies(connection.db, workspace.id, [
      { version: edited.version, sealed: seal(cp, two.id) },
    ])
    expect(done.sealed).toBe(1)
    expect(done.migratedAt).toBeInstanceOf(Date)
    // Nothing was deleted: every row is still there, sealed, with no text left.
    const after = await rows(workspace.id)
    expect(after.map((row) => row.id).toSorted()).toEqual(before.map((row) => row.id).toSorted())
    expect(after.find((row) => row.id === one.id)).toEqual({
      id: one.id,
      bodyText: null,
      bodySealed: seal(cp, one.id),
    })
    expect(after.every((row) => row.bodyText === null)).toBe(true)
    // The first mark stands.
    expect(await completeContentMigration(connection.db, workspace.id)).toEqual(done.migratedAt)
    expect((await readContentMigrationState(connection.db, workspace.id))!.migratedAt).toEqual(
      done.migratedAt
    )
  })

  test('a page stops at its byte budget but always carries one body', async () => {
    const { owner, workspace, channel, post } = await fixture('Content migration budget')
    const posted = []
    for (const index of [1, 2, 3]) posted.push(await post(channel.id, owner.principal, `${index}`))
    // Bodies this large predate the current limits; the budget still bounds the page.
    await connection.db
      .update(messages)
      .set({ bodyText: 'x'.repeat(CONTENT_MIGRATION_PAGE_BYTES) })
      .where(eq(messages.workspaceId, workspace.id))
    const pages = []
    let after = 0
    for (;;) {
      const page = await listUnsealedMessageBodies(connection.db, workspace.id, {
        afterSequence: after,
      })
      pages.push(page.bodies.map((body) => body.id))
      if (page.nextAfterSequence === null) break
      after = page.nextAfterSequence
    }
    expect(pages).toEqual(posted.map((message) => [message.id]))
  })

  test('marks a workspace with no text bodies, and holds the mark while text remains', async () => {
    const { owner, workspace, channel, post } = await fixture('Content migration empty')
    await post(channel.id, owner.principal, 'still text')
    expect(await completeContentMigration(connection.db, workspace.id)).toBeNull()
    const empty = await fixture('Content migration nothing')
    expect(await completeContentMigration(connection.db, empty.workspace.id)).toBeInstanceOf(Date)
  })

  test('seals a private channel the primary device member is not in, and then marks completion', async () => {
    const { owner, workspace } = await fixture('Content migration hidden')
    const member = await user('Content migration hidden member')
    await addWorkspaceMembership(connection.db, workspace.id, member.principal, 'member')
    const group = await createGroupChannel(connection.db, workspace.id, member.principal, {
      idempotencyKey: 'hidden-group',
      title: 'Hidden',
    })
    const hidden = await createMessage(connection.db, workspace.id, group.id, member.principal, {
      bodyText: 'private',
      idempotencyKey: crypto.randomUUID(),
      sender: member.principal,
    })
    const cp = (await readContentMigrationState(connection.db, workspace.id))!
      .controlPlaneWorkspaceId
    const done = await sealUnsealedMessageBodies(connection.db, workspace.id, [
      { version: 1, sealed: seal(cp, hidden.id) },
    ])
    expect(done.sealed).toBe(1)
    expect(done.migratedAt).toBeInstanceOf(Date)
    const [row] = await connection.db.select().from(messages).where(eq(messages.id, hidden.id))
    expect(row).toMatchObject({ bodyText: null, bodySealed: seal(cp, hidden.id) })
    expect(owner.principal.userId).not.toBe(member.principal.userId)
  })
})
