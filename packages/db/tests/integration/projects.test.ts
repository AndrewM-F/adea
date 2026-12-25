import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { and, asc, eq } from 'drizzle-orm'

import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createTemporaryUserSession } from '../../src/identity'
import {
  archiveProject,
  createProject,
  getProjectForUser,
  listProjectsForUser,
  reorderProjects,
  softDeleteProject,
  updateProject,
} from '../../src/projects'
import {
  channels,
  projects,
  workspaceEvents,
  temporaryUserSessions,
  users,
  workspaceMemberships,
  workspaces,
} from '../../src/schema'
import { setProjectVisibility } from '../../src/project-sharing'
import { archiveProjectChannels, restoreProjectChannels } from '../../src/project-state-policy'
import { createWorkspaceWithOwner } from '../../src/workspaces'
import { overlappingWrites, waitsOnLock } from '../fixtures/database-waits'

const connectionUrl = process.env.DATABASE_URL

// Count the statements a writer builds on its transaction.
function counted<T extends object>(target: T, tally: { statements: number }): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver)
      // A nested transaction (a savepoint) counts toward the same tally.
      if (property === 'transaction')
        return (operation: (inner: T) => unknown, ...rest: unknown[]) =>
          (value as (...args: unknown[]) => unknown).call(
            object,
            (inner: T) => operation(counted(inner, tally)),
            ...rest
          )
      if (['select', 'insert', 'update', 'delete', 'execute'].includes(String(property)))
        tally.statements += 1
      return typeof value === 'function' ? value.bind(object) : value
    },
  })
}

describe.skipIf(!connectionUrl)('project persistence and isolation', () => {
  let connection: DatabaseConnection

  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })

  afterAll(async () => {
    await connection.close()
  })

  test('a create repeated while the first is still saving answers the same project', async () => {
    const { principal: owner } = await createTemporaryUserSession(connection.db, {
      credentialDigest: `project-repeat-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: 'repeat',
      name: 'Repeat',
      owner,
    })
    const input = { iconKey: 'box', id: crypto.randomUUID(), name: 'Once' }
    const create = (database: DatabaseConnection['db']) =>
      createProject(database, workspace.id, owner, input)
    const [first, second] = await overlappingWrites(connection.db, create, create)
    expect(first.id).toBe(input.id)
    expect(second).toEqual({ status: 'fulfilled', value: first })
    const events = await connection.db
      .select()
      .from(workspaceEvents)
      .where(
        and(
          eq(workspaceEvents.workspaceId, workspace.id),
          eq(workspaceEvents.eventType, 'project.created')
        )
      )
    expect(events).toHaveLength(1)
  })

  test('persists, reorders, updates, archives, and isolates projects', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `project-owner-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const outsider = await createTemporaryUserSession(connection.db, {
      credentialDigest: `project-outsider-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: 'projects',
      name: 'Project HQ',
      owner: owner.principal,
      scene: 'work',
    })

    const engineering = await createProject(connection.db, workspace.id, owner.principal, {
      iconKey: 'engineering',
      name: 'Engineering',
      sourceKind: 'repository',
    })
    expect(engineering.sourceKind).toBe('repository')
    expect(Object.keys(engineering).toSorted()).toEqual([
      'accent',
      'createdAt',
      'iconKey',
      'id',
      'lifecycleState',
      'name',
      'sortOrder',
      'sourceKind',
      'updatedAt',
      'version',
      'visibility',
      'workspaceId',
    ])
    const operations = await createProject(connection.db, workspace.id, owner.principal, {
      iconKey: 'operations',
      name: 'Operations',
    })

    expect(await listProjectsForUser(connection.db, workspace.id, owner.principal)).toEqual([
      engineering,
      operations,
    ])
    expect(
      await getProjectForUser(connection.db, workspace.id, engineering.id, outsider.principal)
    ).toBeNull()
    await expect(
      updateProject(connection.db, workspace.id, engineering.id, outsider.principal, {
        name: 'Leaked',
      })
    ).rejects.toThrow('Project unavailable')

    const reordered = await reorderProjects(connection.db, workspace.id, owner.principal, [
      operations.id,
      engineering.id,
    ])
    expect(reordered.map(({ id, sortOrder }) => [id, sortOrder])).toEqual([
      [operations.id, 0],
      [engineering.id, 1],
    ])

    const updated = await updateProject(
      connection.db,
      workspace.id,
      engineering.id,
      owner.principal,
      {
        iconKey: 'build',
        name: 'Product Engineering',
        sourceKind: 'none',
      }
    )
    expect(updated).toMatchObject({
      iconKey: 'build',
      name: 'Product Engineering',
      sourceKind: 'none',
    })

    await archiveProject(connection.db, workspace.id, operations.id, owner.principal)
    expect(await listProjectsForUser(connection.db, workspace.id, owner.principal)).toEqual([
      expect.objectContaining({ id: engineering.id, lifecycleState: 'active' }),
    ])

    await connection.db.delete(channels).where(eq(channels.workspaceId, workspace.id))
    await connection.db.delete(projects).where(eq(projects.workspaceId, workspace.id))
    await connection.db
      .delete(workspaceMemberships)
      .where(eq(workspaceMemberships.workspaceId, workspace.id))
    await connection.db.delete(workspaces).where(eq(workspaces.id, workspace.id))
    for (const principal of [owner.principal, outsider.principal]) {
      await connection.db
        .delete(temporaryUserSessions)
        .where(eq(temporaryUserSessions.userId, principal.userId))
      await connection.db.delete(users).where(eq(users.id, principal.userId))
    }
  })

  test('every project-row mutation increments the revision atomically', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `project-revision-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `project-revision-${crypto.randomUUID()}`,
      name: 'Revision HQ',
      owner: owner.principal,
      scene: 'work',
    })
    try {
      const created = await createProject(connection.db, workspace.id, owner.principal, {
        iconKey: 'revision',
        name: 'Revision project',
      })
      expect(created.version).toBe(1)
      const updated = await updateProject(
        connection.db,
        workspace.id,
        created.id,
        owner.principal,
        { name: 'Revision project renamed' }
      )
      expect(updated.version).toBe(2)
      const visible = await setProjectVisibility(
        connection.db,
        workspace.id,
        created.id,
        owner.principal,
        'members'
      )
      expect(visible.version).toBe(3)
      const [reordered] = await reorderProjects(connection.db, workspace.id, owner.principal, [
        created.id,
      ])
      expect(reordered?.version).toBe(4)
      await archiveProject(connection.db, workspace.id, created.id, owner.principal)
      const archived = await getProjectForUser(
        connection.db,
        workspace.id,
        created.id,
        owner.principal,
        { includeArchived: true }
      )
      expect(archived?.version).toBe(5)
      await softDeleteProject(connection.db, workspace.id, created.id, owner.principal)
      const [deleted] = await connection.db
        .select({ version: projects.version })
        .from(projects)
        .where(eq(projects.id, created.id))
      expect(deleted?.version).toBe(6)
    } finally {
      await connection.db.delete(channels).where(eq(channels.workspaceId, workspace.id))
      await connection.db.delete(projects).where(eq(projects.workspaceId, workspace.id))
      await connection.db
        .delete(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, workspace.id))
      await connection.db.delete(workspaces).where(eq(workspaces.id, workspace.id))
      await connection.db
        .delete(temporaryUserSessions)
        .where(eq(temporaryUserSessions.userId, owner.principal.userId))
      await connection.db.delete(users).where(eq(users.id, owner.principal.userId))
    }
  })

  test('rejects incomplete, duplicate, and cross-workspace reorder requests', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `project-order-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const firstWorkspace = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: 'project-order-a',
      name: 'First HQ',
      owner: owner.principal,
    })
    const secondWorkspace = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: 'project-order-b',
      name: 'Second HQ',
      owner: owner.principal,
    })
    const first = await createProject(connection.db, firstWorkspace.workspace.id, owner.principal, {
      iconKey: 'general',
      name: 'First',
    })
    const second = await createProject(
      connection.db,
      firstWorkspace.workspace.id,
      owner.principal,
      {
        iconKey: 'general',
        name: 'Second',
      }
    )
    const other = await createProject(
      connection.db,
      secondWorkspace.workspace.id,
      owner.principal,
      {
        iconKey: 'general',
        name: 'Other',
      }
    )

    await expect(
      reorderProjects(connection.db, firstWorkspace.workspace.id, owner.principal, [first.id])
    ).rejects.toThrow('Project order conflict')
    await expect(
      reorderProjects(connection.db, firstWorkspace.workspace.id, owner.principal, [
        first.id,
        first.id,
      ])
    ).rejects.toThrow('Project order conflict')
    await expect(
      reorderProjects(connection.db, firstWorkspace.workspace.id, owner.principal, [
        first.id,
        other.id,
      ])
    ).rejects.toThrow('Project order conflict')

    for (const workspaceId of [firstWorkspace.workspace.id, secondWorkspace.workspace.id]) {
      await connection.db.delete(channels).where(eq(channels.workspaceId, workspaceId))
      await connection.db.delete(projects).where(eq(projects.workspaceId, workspaceId))
      await connection.db
        .delete(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, workspaceId))
      await connection.db.delete(workspaces).where(eq(workspaces.id, workspaceId))
    }
    await connection.db
      .delete(temporaryUserSessions)
      .where(eq(temporaryUserSessions.userId, owner.principal.userId))
    await connection.db.delete(users).where(eq(users.id, owner.principal.userId))
    expect(second.id).not.toBe(first.id)
  })
  test('honours client-supplied ids idempotently and never across workspaces', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `project-id-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const outsider = await createTemporaryUserSession(connection.db, {
      credentialDigest: `project-id-outsider-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: 'project-ids',
      name: 'Id HQ',
      owner: owner.principal,
    })
    const foreign = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: 'project-ids-foreign',
      name: 'Foreign HQ',
      owner: outsider.principal,
    })
    const id = crypto.randomUUID()
    const input = { iconKey: 'study', id, name: 'Thesis' } as const

    const created = await createProject(connection.db, workspace.id, owner.principal, input)
    const replayed = await createProject(connection.db, workspace.id, owner.principal, input)
    expect(created.id).toBe(id)
    expect(replayed).toEqual(created)
    const primaryChannels = await connection.db
      .select({ idempotencyKey: channels.idempotencyKey, kind: channels.kind })
      .from(channels)
      .where(and(eq(channels.workspaceId, workspace.id), eq(channels.projectId, id)))
    expect(primaryChannels).toEqual([{ idempotencyKey: `primary-project:${id}`, kind: 'project' }])
    const createdEvents = await connection.db
      .select({ aggregateType: workspaceEvents.aggregateType })
      .from(workspaceEvents)
      .where(
        and(
          eq(workspaceEvents.workspaceId, workspace.id),
          eq(workspaceEvents.eventType, 'project.created')
        )
      )
    expect(createdEvents).toEqual([{ aggregateType: 'project' }])

    await expect(
      createProject(connection.db, workspace.id, owner.principal, { ...input, name: 'Other' })
    ).rejects.toThrow('Project id conflict')
    await expect(
      createProject(connection.db, foreign.workspace.id, outsider.principal, input)
    ).rejects.toThrow('Project unavailable')
    await expect(
      createProject(connection.db, workspace.id, owner.principal, { ...input, id: 'not-a-uuid' })
    ).rejects.toThrow('Project id invalid')
    expect(
      await getProjectForUser(connection.db, workspace.id, 'not-a-uuid', owner.principal)
    ).toBe(null)

    for (const workspaceId of [workspace.id, foreign.workspace.id]) {
      await connection.db.delete(channels).where(eq(channels.workspaceId, workspaceId))
      await connection.db.delete(projects).where(eq(projects.workspaceId, workspaceId))
      await connection.db
        .delete(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, workspaceId))
      await connection.db.delete(workspaces).where(eq(workspaces.id, workspaceId))
    }
    for (const principal of [owner.principal, outsider.principal]) {
      await connection.db
        .delete(temporaryUserSessions)
        .where(eq(temporaryUserSessions.userId, principal.userId))
      await connection.db.delete(users).where(eq(users.id, principal.userId))
    }
  })

  test('soft-deletes projects and denies every write to non-members', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `project-delete-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const outsider = await createTemporaryUserSession(connection.db, {
      credentialDigest: `project-delete-outsider-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: 'project-delete',
      name: 'Delete HQ',
      owner: owner.principal,
    })
    const kept = await createProject(connection.db, workspace.id, owner.principal, {
      iconKey: 'garden',
      name: 'Kept',
    })
    const doomed = await createProject(connection.db, workspace.id, owner.principal, {
      iconKey: 'gym',
      name: 'Doomed',
    })

    await expect(
      createProject(connection.db, workspace.id, outsider.principal, { iconKey: 'x', name: 'X' })
    ).rejects.toThrow('Project unavailable')
    await expect(
      archiveProject(connection.db, workspace.id, kept.id, outsider.principal)
    ).rejects.toThrow('Project unavailable')
    await expect(
      softDeleteProject(connection.db, workspace.id, kept.id, outsider.principal)
    ).rejects.toThrow('Project unavailable')
    await expect(
      reorderProjects(connection.db, workspace.id, outsider.principal, [doomed.id, kept.id])
    ).rejects.toThrow('Project unavailable')
    await expect(
      listProjectsForUser(connection.db, workspace.id, outsider.principal)
    ).rejects.toThrow('Project unavailable')

    await softDeleteProject(connection.db, workspace.id, doomed.id, owner.principal)
    expect(
      await listProjectsForUser(connection.db, workspace.id, owner.principal, {
        includeArchived: true,
      })
    ).toEqual([expect.objectContaining({ id: kept.id })])
    expect(
      await getProjectForUser(connection.db, workspace.id, doomed.id, owner.principal, {
        includeArchived: true,
      })
    ).toBeNull()
    await expect(
      updateProject(connection.db, workspace.id, doomed.id, owner.principal, { name: 'Back' })
    ).rejects.toThrow('Project unavailable')
    await expect(
      softDeleteProject(connection.db, workspace.id, doomed.id, owner.principal)
    ).rejects.toThrow('Project unavailable')
    await expect(
      createProject(connection.db, workspace.id, owner.principal, {
        iconKey: 'gym',
        id: doomed.id,
        name: 'Doomed',
      })
    ).rejects.toThrow('Project unavailable')
    const [row] = await connection.db.select().from(projects).where(eq(projects.id, doomed.id))
    expect(row?.deletedAt).toBeInstanceOf(Date)
    expect(row?.lifecycleState).toBe('archived')
    const doomedChannels = await connection.db
      .select({ lifecycleState: channels.lifecycleState })
      .from(channels)
      .where(eq(channels.projectId, doomed.id))
    expect(doomedChannels.every(({ lifecycleState }) => lifecycleState === 'archived')).toBe(true)
    // Reorder now covers only the remaining active project.
    expect(
      (await reorderProjects(connection.db, workspace.id, owner.principal, [kept.id])).map(
        ({ id }) => id
      )
    ).toEqual([kept.id])

    await connection.db.delete(channels).where(eq(channels.workspaceId, workspace.id))
    await connection.db.delete(projects).where(eq(projects.workspaceId, workspace.id))
    await connection.db
      .delete(workspaceMemberships)
      .where(eq(workspaceMemberships.workspaceId, workspace.id))
    await connection.db.delete(workspaces).where(eq(workspaces.id, workspace.id))
    for (const principal of [owner.principal, outsider.principal]) {
      await connection.db
        .delete(temporaryUserSessions)
        .where(eq(temporaryUserSessions.userId, principal.userId))
      await connection.db.delete(users).where(eq(users.id, principal.userId))
    }
  })

  test('the channel cascade costs the same few statements however many channels move', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `project-cascade-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: 'project-cascade',
      name: 'Cascade HQ',
      owner: owner.principal,
    })
    const project = await createProject(connection.db, workspace.id, owner.principal, {
      iconKey: 'garden',
      name: 'Cascade',
    })
    await connection.db.insert(channels).values(
      Array.from({ length: 24 }, (_, index) => ({
        idempotencyKey: `cascade-${index}`,
        kind: 'project' as const,
        projectId: project.id,
        title: `Channel ${index}`,
        workspaceId: workspace.id,
      }))
    )
    // The project's own primary channel moves with the 24 added here.
    const ids = (
      await connection.db
        .select({ id: channels.id })
        .from(channels)
        .where(eq(channels.projectId, project.id))
        .orderBy(asc(channels.id))
    ).map(({ id }) => id)
    expect(ids).toHaveLength(25)

    const archive = { statements: 0 }
    expect(
      await connection.db.transaction((tx) =>
        archiveProjectChannels(counted(tx, archive), workspace.id, project.id, owner.principal)
      )
    ).toBe(25)
    // One locking read, one update, and three statements for all the events.
    expect(archive.statements).toBe(5)

    const after = await connection.db
      .select({
        id: channels.id,
        source: channels.archiveSource,
        state: channels.lifecycleState,
        version: channels.version,
      })
      .from(channels)
      .where(eq(channels.projectId, project.id))
      .orderBy(asc(channels.id))
    expect(after.map(({ id }) => id)).toEqual(ids)
    expect(
      after.every(
        (row) => row.state === 'archived' && row.source === 'project_cascade' && row.version === 2
      )
    ).toBe(true)
    const events = await connection.db
      .select({ payload: workspaceEvents.payload, sequence: workspaceEvents.workspaceSequence })
      .from(workspaceEvents)
      .where(
        and(
          eq(workspaceEvents.workspaceId, workspace.id),
          eq(workspaceEvents.eventType, 'channel.archived')
        )
      )
      .orderBy(asc(workspaceEvents.workspaceSequence))
    expect(events.map(({ payload }) => payload.channelId)).toEqual(ids)
    const first = events[0]!.sequence
    expect(events.map(({ sequence }) => sequence)).toEqual(ids.map((_, index) => first + index))

    const restore = { statements: 0 }
    expect(
      await connection.db.transaction((tx) =>
        restoreProjectChannels(counted(tx, restore), workspace.id, project.id, owner.principal)
      )
    ).toBe(25)
    expect(restore.statements).toBe(5)
    const restored = await connection.db
      .select({
        source: channels.archiveSource,
        state: channels.lifecycleState,
        version: channels.version,
      })
      .from(channels)
      .where(eq(channels.projectId, project.id))
    expect(
      restored.every(
        (row) => row.state === 'active' && row.source === 'individual' && row.version === 3
      )
    ).toBe(true)
  })

  test('a reorder places every project in one statement', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `project-reorder-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: 'project-reorder',
      name: 'Reorder HQ',
      owner: owner.principal,
    })
    const created = []
    for (let index = 0; index < 12; index++)
      created.push(
        await createProject(connection.db, workspace.id, owner.principal, {
          iconKey: 'garden',
          name: `Project ${index}`,
        })
      )
    const order = created.map(({ id }) => id).toReversed()
    const tally = { statements: 0 }
    const reordered = await connection.db.transaction((tx) =>
      reorderProjects(counted(tx, tally), workspace.id, owner.principal, order)
    )
    expect(reordered.map(({ id }) => id)).toEqual(order)
    expect(reordered.map(({ sortOrder }) => sortOrder)).toEqual(order.map((_, index) => index))
    expect(reordered.every(({ version }) => version === 2)).toBe(true)
    // Membership and project scope (2), the locking read, one update, the event (3) and the
    // read back: no more than 8 statements for 12 projects.
    expect(tally.statements).toBeLessThanOrEqual(8)
  })

  test('two reorders at once take the projects in the same order, never deadlocking', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `project-reorder-locks-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: 'project-reorder-locks',
      name: 'Reorder HQ',
      owner: owner.principal,
    })
    // Stored from the highest id down, so the stored order is the reverse of the id order.
    const ids = Array.from({ length: 6 }, () => crypto.randomUUID()).toSorted()
    for (const id of ids.toReversed())
      await createProject(connection.db, workspace.id, owner.principal, {
        iconKey: 'garden',
        id,
        name: 'Project',
      })
    let reordering: Promise<unknown> | undefined
    await connection.db.transaction(async (holder) => {
      await holder.select().from(projects).where(eq(projects.id, ids[0]!)).for('update')
      reordering = reorderProjects(connection.db, workspace.id, owner.principal, ids)
      expect(await waitsOnLock(connection.db, reordering, 'the reorder')).toBe(true)
      // Waiting for the first id, it holds none of the later ones.
      const free = await holder
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.workspaceId, workspace.id))
        .orderBy(projects.id)
        .for('update', { skipLocked: true })
      expect(free.map(({ id }) => id)).toEqual(ids)
    })
    await reordering
  })
})
