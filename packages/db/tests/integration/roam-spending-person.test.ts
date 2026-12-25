import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { controlPlaneScopeIds } from '../../src/control-plane-identifiers'
import { holdsRuntimeInvokeByControlPlaneId } from '../../src/group-member-relay'
import { createTemporaryUserSession } from '../../src/identity'
import { users, workspaceMemberships, workspaces } from '../../src/schema'
import { createWorkspaceWithOwner } from '../../src/workspaces'

const connectionUrl = process.env.DATABASE_URL

describe.skipIf(!connectionUrl)('who may spend for a workspace in Roam', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => {
    await connection.close()
  })

  const person = async () =>
    (
      await createTemporaryUserSession(connection.db, {
        credentialDigest: `roam-spending-${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 60_000),
      })
    ).principal

  test('only an owner or admin of a live workspace, whose account is not disabled', async () => {
    const { db } = connection
    const [owner, stranger] = [await person(), await person()]
    const { workspace } = await createWorkspaceWithOwner(db, {
      idempotencyKey: 'roam-spending',
      name: 'Spending',
      owner,
    })
    const scope = await controlPlaneScopeIds(db, { workspaceId: workspace.id })
    const asks = (userId: string, id = scope!.workspaceId) =>
      holdsRuntimeInvokeByControlPlaneId(db, id, userId)

    expect(await asks(owner.userId)).toBe(true)
    expect(await asks(stranger.userId)).toBe(false)
    expect(await asks('not-a-user-id')).toBe(false)
    expect(await asks(owner.userId, `wsp_${'Z'.repeat(26)}`)).toBe(false)

    const setUser = (disabledAt: Date | null) =>
      db.update(users).set({ disabledAt }).where(eq(users.id, owner.userId))
    await setUser(new Date())
    expect(await asks(owner.userId)).toBe(false)
    await setUser(null)

    const setWorkspace = (deletionRequestedAt: Date | null) =>
      db.update(workspaces).set({ deletionRequestedAt }).where(eq(workspaces.id, workspace.id))
    await setWorkspace(new Date())
    expect(await asks(owner.userId)).toBe(false)
    await setWorkspace(null)

    expect(await asks(owner.userId)).toBe(true)
    await db
      .insert(workspaceMemberships)
      .values({ role: 'member', userId: stranger.userId, workspaceId: workspace.id })
    // A plain member may not run agents workspace-wide, so may not spend either; an admin may.
    expect(await asks(stranger.userId)).toBe(false)
    const theirs = eq(workspaceMemberships.userId, stranger.userId)
    await db.update(workspaceMemberships).set({ role: 'admin' }).where(theirs)
    expect(await asks(stranger.userId)).toBe(true)
    await db.delete(workspaceMemberships).where(theirs)
    expect(await asks(stranger.userId)).toBe(false)
  })
})
