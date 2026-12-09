// Paging the artifact list: it is the only read of a workspace's fastest-growing table, and it
// had no bound. A page is keyset-paged on `(created_at, id)` so it costs the same whatever the
// history is, and the id batch lets a message resolve an attachment that fell off the last page.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq, sql } from 'drizzle-orm'

import {
  ARTIFACT_PAGE_SIZE,
  createArtifact,
  decodeArtifactCursor,
  encodeArtifactCursor,
  listArtifactsForUser,
  listArtifactsForUserIds,
  listArtifactsForUserPage,
  type ArtifactSummary,
} from '../../src/artifacts'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createTemporaryUserSession } from '../../src/identity'
import {
  artifacts,
  temporaryUserSessions,
  users,
  workspaceMemberships,
  workspaces,
} from '../../src/schema'
import { createWorkspaceWithOwner } from '../../src/workspaces'

const connectionUrl = process.env.DATABASE_URL

describe.skipIf(!connectionUrl)('Artifact paging', () => {
  let connection: DatabaseConnection

  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  async function fixture(name: string) {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `${name}-owner-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `${name}-${crypto.randomUUID()}`,
      name,
      owner: owner.principal,
    })
    const create = (index: number) =>
      createArtifact(connection.db, workspace.id, owner.principal, {
        availability: 'available',
        checksumSha256: `${index}`.padStart(64, 'a'),
        filename: `output-${index}.txt`,
        location: { reference: `outputs/${index}`, type: 'object_store' as const },
        mediaType: 'text/plain',
        provenance: {},
        retentionPolicy: 'standard',
        sensitivity: 'workspace',
        sizeBytes: 10,
        sourceArtifactRef: `runtime-output:${index}`,
        sourcePrincipal: owner.principal,
      })
    const cleanup = async () => {
      await connection.db.delete(artifacts).where(eq(artifacts.workspaceId, workspace.id))
      await connection.db
        .delete(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, workspace.id))
      await connection.db.delete(workspaces).where(eq(workspaces.id, workspace.id))
      await connection.db
        .delete(temporaryUserSessions)
        .where(eq(temporaryUserSessions.userId, owner.principal.userId))
      await connection.db.delete(users).where(eq(users.id, owner.principal.userId))
    }
    return { cleanup, create, owner, workspace }
  }

  /** Every page followed to the end, in the order the read reported them. */
  async function readAll(
    setup: Awaited<ReturnType<typeof fixture>>,
    limit: number
  ): Promise<ArtifactSummary[]> {
    const seen: ArtifactSummary[] = []
    let before: string | undefined
    for (let page = 0; page < 20; page += 1) {
      const result = await listArtifactsForUserPage(
        connection.db,
        setup.workspace.id,
        setup.owner.principal,
        {
          limit,
          ...(before ? { before } : {}),
        }
      )
      seen.push(...result.artifacts)
      if (result.next === undefined) return seen
      before = result.next
    }
    throw new Error('paging did not terminate')
  }

  test('pages cover every artifact once, newest first, and the last page has no cursor', async () => {
    const setup = await fixture('Artifact paging')
    try {
      const created: ArtifactSummary[] = []
      for (let index = 0; index < 5; index += 1) created.push(await setup.create(index))

      const first = await listArtifactsForUserPage(
        connection.db,
        setup.workspace.id,
        setup.owner.principal,
        { limit: 2 }
      )
      expect(first.artifacts).toHaveLength(2)
      expect(first.next).toBeDefined()

      const all = await readAll(setup, 2)
      expect(all).toHaveLength(5)
      // No duplicates and no gaps: the pages are exactly the five rows that were created.
      expect(new Set(all.map(({ id }) => id)).size).toBe(5)
      expect(all.map(({ id }) => id).toSorted()).toEqual(created.map(({ id }) => id).toSorted())
      // Newest first, across page boundaries.
      for (let index = 1; index < all.length; index += 1) {
        const previous = Date.parse(all[index - 1]!.createdAt)
        const current = Date.parse(all[index]!.createdAt)
        expect(previous >= current || previous === current).toBe(true)
      }

      const last = await listArtifactsForUserPage(
        connection.db,
        setup.workspace.id,
        setup.owner.principal,
        { limit: 10 }
      )
      expect(last.artifacts).toHaveLength(5)
      expect(last.next).toBeUndefined()
      // The paged read reports the same artifacts as the unpaged one.
      expect(last.artifacts.map(({ id }) => id).toSorted()).toEqual(
        (await listArtifactsForUser(connection.db, setup.workspace.id, setup.owner.principal))
          .map(({ id }) => id)
          .toSorted()
      )
    } finally {
      await setup.cleanup()
    }
  })

  test('a cursor is opaque, decodes to the position it names, and anything else is refused', async () => {
    const instant = '2026-12-09T10:00:00.123456Z'
    const cursor = encodeArtifactCursor({ createdAt: instant, id: 'a1b2' })
    expect(cursor).not.toContain('|')
    expect(decodeArtifactCursor(cursor)).toEqual({ createdAt: instant, id: 'a1b2' })
    expect(decodeArtifactCursor('not-a-cursor')).toBeUndefined()
    // Milliseconds are not enough: a cursor rounded there skips rows in the same millisecond.
    expect(
      decodeArtifactCursor(Buffer.from('2026-12-09T10:00:00.123Z|a1b2').toString('base64url'))
    ).toBeUndefined()
    expect(decodeArtifactCursor(Buffer.from(`${instant}|`).toString('base64url'))).toBeUndefined()
    expect(
      decodeArtifactCursor(Buffer.from('not-a-date|a1b2').toString('base64url'))
    ).toBeUndefined()

    const setup = await fixture('Artifact cursor')
    try {
      await setup.create(0)
      await expect(
        listArtifactsForUserPage(connection.db, setup.workspace.id, setup.owner.principal, {
          before: 'not-a-cursor',
        })
      ).rejects.toThrow('Artifact cursor is not one this read issued')
    } finally {
      await setup.cleanup()
    }
  })

  test('a page boundary inside one millisecond keeps the rows the next page owes', async () => {
    const setup = await fixture('Artifact microseconds')
    try {
      const older = await setup.create(0)
      const newer = await setup.create(1)
      // Two artifacts in the same millisecond with distinct microseconds, which `defaultNow()`
      // produces routinely. A cursor keeping only milliseconds loses `older` at this boundary.
      await connection.db.execute(
        sql`update app.artifacts set created_at = '2026-12-09T10:00:00.123456Z'::timestamptz where id = ${older.id}`
      )
      await connection.db.execute(
        sql`update app.artifacts set created_at = '2026-12-09T10:00:00.123999Z'::timestamptz where id = ${newer.id}`
      )
      const first = await listArtifactsForUserPage(
        connection.db,
        setup.workspace.id,
        setup.owner.principal,
        { limit: 1 }
      )
      expect(first.artifacts.map(({ id }) => id)).toEqual([newer.id])
      expect(first.next).toBeDefined()
      const second = await listArtifactsForUserPage(
        connection.db,
        setup.workspace.id,
        setup.owner.principal,
        { limit: 1, before: first.next! }
      )
      expect(second.artifacts.map(({ id }) => id)).toEqual([older.id])
    } finally {
      await setup.cleanup()
    }
  })

  test('the id batch resolves exactly the named artifacts and refuses more than a page', async () => {
    const setup = await fixture('Artifact ids')
    try {
      const created: ArtifactSummary[] = []
      for (let index = 0; index < 3; index += 1) created.push(await setup.create(index))

      const found = await listArtifactsForUserIds(
        connection.db,
        setup.workspace.id,
        setup.owner.principal,
        [created[0]!.id, created[2]!.id, '00000000-0000-4000-8000-000000000000']
      )
      expect(found.map(({ id }) => id)).toEqual([created[0]!.id, created[2]!.id])
      expect(
        await listArtifactsForUserIds(connection.db, setup.workspace.id, setup.owner.principal, [])
      ).toEqual([])
      await expect(
        listArtifactsForUserIds(
          connection.db,
          setup.workspace.id,
          setup.owner.principal,
          Array.from({ length: ARTIFACT_PAGE_SIZE + 1 }, () => created[0]!.id)
        )
      ).rejects.toThrow(`At most ${ARTIFACT_PAGE_SIZE} artifact ids may be read at once`)
    } finally {
      await setup.cleanup()
    }
  })
})
