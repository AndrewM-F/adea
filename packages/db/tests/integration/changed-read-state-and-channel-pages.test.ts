import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { UserPrincipalRef } from '@adea-ai/types'
import { and, eq } from 'drizzle-orm'

import { createDatabase, type DatabaseConnection } from '../../src/connection'
import {
  createMessage,
  listChannelsForUser,
  listChannelsForUserPage,
} from '../../src/conversations'
import { createTemporaryUserSession } from '../../src/identity'
import { createProject } from '../../src/projects'
import { listReadStateForUser } from '../../src/read-state'
import { channels } from '../../src/schema'
import { createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody } from '../fixtures/sealed-body'

/**
 * The bounded reads clients use instead of the unbounded ones (#361): the channel list a page at a
 * time, and read state for the conversations that changed.
 */
const connectionUrl = process.env.DATABASE_URL

/** The unpaged list's order: `sortOrder`, then id. */
const byOrder = (left: { sortOrder: number; id: string }, right: typeof left) =>
  left.sortOrder - right.sortOrder || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)

describe.skipIf(!connectionUrl)('changed read state and channel pages', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  async function fixture(channelCount: number) {
    const session = await createTemporaryUserSession(connection.db, {
      credentialDigest: `changed-read-state-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const owner: UserPrincipalRef = session.principal
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Changed read state',
      owner,
    })
    const channelIds: string[] = []
    for (let index = 0; index < channelCount; index++) {
      const project = await createProject(connection.db, workspace.id, owner, {
        iconKey: 'research',
        name: `Project ${index}`,
      })
      const [channel] = await connection.db
        .select({ id: channels.id })
        .from(channels)
        .where(and(eq(channels.projectId, project.id), eq(channels.isPrimaryProjectChannel, true)))
      channelIds.push(channel!.id)
    }
    const post = (channelId: string, threadRootMessageId?: string) =>
      createMessage(connection.db, workspace.id, channelId, owner, {
        ...sealedBody('changed read state fixture'),
        idempotencyKey: crypto.randomUUID(),
        sender: owner,
        ...(threadRootMessageId ? { threadRootMessageId } : {}),
      })
    return { owner, workspaceId: workspace.id, channelIds, post }
  }

  test('read state for named conversations is exactly their entries in the whole answer', async () => {
    const f = await fixture(3)
    const root = await f.post(f.channelIds[0]!)
    await f.post(f.channelIds[0]!, root.id)
    await f.post(f.channelIds[1]!)
    const whole = await listReadStateForUser(connection.db, f.workspaceId, f.owner)
    const named = [f.channelIds[0]!, f.channelIds[2]!]
    const changed = await listReadStateForUser(connection.db, f.workspaceId, f.owner, {
      channelIds: named,
    })
    expect(changed).toEqual(whole.filter((entry) => named.includes(entry.channelId)))
    // The thread travels with its conversation, and only with it.
    expect(changed.find((entry) => entry.channelId === f.channelIds[0])!.threads).toHaveLength(1)
    // A conversation the reader cannot see, and none at all, answer nothing.
    expect(
      await listReadStateForUser(connection.db, f.workspaceId, f.owner, {
        channelIds: [crypto.randomUUID()],
      })
    ).toEqual([])
    expect(
      await listReadStateForUser(connection.db, f.workspaceId, f.owner, { channelIds: [] })
    ).toEqual([])
    expect(() =>
      listReadStateForUser(connection.db, f.workspaceId, f.owner, {
        channelIds: Array.from({ length: 257 }, () => crypto.randomUUID()),
      })
    ).toThrow(RangeError)
  })

  test('paging the channel list a page at a time gives the unpaged list', async () => {
    const f = await fixture(5)
    const whole = await listChannelsForUser(connection.db, f.workspaceId, f.owner)
    const paged = []
    let after: { id: string } | undefined
    for (;;) {
      const page = await listChannelsForUserPage(connection.db, f.workspaceId, f.owner, {
        limit: 2,
        ...(after ? { after } : {}),
      })
      paged.push(...page.channels)
      if (!page.nextAfter) break
      after = page.nextAfter
    }
    expect(paged.toSorted(byOrder)).toEqual([...whole].toSorted(byOrder))
    expect(paged.length).toBeGreaterThanOrEqual(5)
  })
})
