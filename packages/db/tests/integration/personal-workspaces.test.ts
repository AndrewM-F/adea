import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { UserPrincipalRef } from '@adea-ai/types'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { readFileSync } from 'node:fs'
import { findAccountConversation } from '../../src/account-inbox'
import { readAgentMemory, saveAgentMemory } from '../../src/agent-memory'
import { createAgent, ensureWorkspaceLead } from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import {
  createDirectAgentChannel,
  createDirectAgentTopic,
  createGroupChannel,
  createMessage,
  listChannelsForUser,
  listMessagesForUser,
  setChannelParticipants,
} from '../../src/conversations'
import {
  claimTemporaryUserSession,
  claimTemporaryUserSessionForUser,
  createTemporaryUserSession,
  createUserWithAuthIdentity,
} from '../../src/identity'
import { createTask } from '../../src/tasks'
import { postGroupChannelMessage } from '../../src/group-channels'
import { resolveLeadTurnAuthority } from '../../src/lead-turn-runtime'
import { createLeadTurn, getLatestLeadTurnForChannel } from '../../src/lead-turns'
import {
  addWorkspaceMembership,
  archiveWorkspace,
  beginWorkspaceDeletion,
  createWorkspaceWithOwner,
  deleteWorkspace,
  ensureBootstrapWorkspaces,
  getWorkspaceForUser,
  listArchivedWorkspacesForOwner,
  listWorkspacesForUser,
  removeWorkspaceMembership,
  reorderWorkspaces,
  reopenWorkspace,
  updateWorkspace,
  workspaceDeletionState,
} from '../../src/workspaces'
import {
  agents,
  channelParticipants,
  groupAdmissions,
  groupAudienceGrants,
  groupSharingGrants,
  leadTurnIntents,
  legacyAudienceQuarantine,
  messageMentions,
  projectMembers,
  projects,
  runtimeNodes,
  tasks,
  temporaryUserSessions,
  users,
  workspaceDeletions,
  workspaceEvents,
  workspaceMemberships,
  workspaces,
  userProfiles,
} from '../../src/schema'
import { setProjectVisibility } from '../../src/project-sharing'
import { createProject } from '../../src/projects'
import { markChannelReadState } from '../../src/read-state'
import { retryId, sealedBody } from '../fixtures/sealed-body'
import { lockWorkspaceEventSequence } from '../../src/transactions'
import { mintControlPlaneIdentifier } from '../../src/control-plane-identifiers'

const connectionUrl = process.env.DATABASE_URL
const migrationUrl = process.env.DATABASE_MIGRATION_URL

/**
 * Only a migration writes quarantine rows, so the fixture switches the guard off as the table owner
 * inside one transaction. Other sessions never see it off: the transaction turns it on again.
 */
async function quarantineUser(
  workspaceId: string,
  channelId: string,
  userId: string
): Promise<void> {
  const owner = createDatabase(migrationUrl!)
  try {
    await owner.db.transaction(async (transaction) => {
      const [participant] = await transaction
        .select()
        .from(channelParticipants)
        .where(
          and(eq(channelParticipants.channelId, channelId), eq(channelParticipants.userId, userId))
        )
      const at = new Date().toISOString()
      await transaction.execute(
        sql`alter table app.legacy_audience_quarantine disable trigger legacy_audience_quarantine_guard`
      )
      await transaction.insert(legacyAudienceQuarantine).values({
        channelId,
        observedAt: at,
        principalId: userId,
        principalKind: 'user',
        profile: 'test',
        reason: 'user_not_workspace_member',
        sourceChannelCreatedAt: at,
        sourceJoinedAt: at,
        sourceParticipantId: participant!.id,
        sourceRowDigest: 'a'.repeat(64),
        sourceWorkspaceId: workspaceId,
        workspaceId,
      })
      await transaction.execute(
        sql`alter table app.legacy_audience_quarantine enable trigger legacy_audience_quarantine_guard`
      )
    })
  } finally {
    await owner.close()
  }
}

// Count the statements a writer builds on its database, through its transactions.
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

const backendOf = async (transaction: Pick<DatabaseConnection['db'], 'execute'>) =>
  Number((await transaction.execute(sql`select pg_backend_pid() as pid`))[0]!.pid)

const followUpCheck = (id: string, scheduledByUserId?: string) => ({
  id,
  title: id,
  dueAt: '2027-01-01T00:00:00.000Z',
  state: 'scheduled' as const,
  author: 'person' as const,
  createdAt: '2026-12-25T00:00:00.000Z',
  ...(scheduledByUserId ? { scheduledByUserId } : {}),
})

describe.skipIf(!process.env.DATABASE_URL)('persistent personal workspace', () => {
  let connection: DatabaseConnection
  const fixtureUsers: string[] = []
  beforeAll(() => {
    connection = createDatabase(process.env.DATABASE_URL!)
  })
  afterAll(async () => {
    // These are disposable local fixtures, not product deletion operations.
    const rows = await connection.db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(inArray(workspaces.ownerUserId, fixtureUsers))
    const ids = rows.map((row) => row.id)
    if (ids.length) {
      await connection.db.delete(leadTurnIntents).where(inArray(leadTurnIntents.workspaceId, ids))
      await connection.db
        .delete(workspaceMemberships)
        .where(inArray(workspaceMemberships.workspaceId, ids))
      await connection.db.delete(workspaces).where(inArray(workspaces.id, ids))
    }
    await connection.db
      .delete(workspaceDeletions)
      .where(inArray(workspaceDeletions.ownerUserId, fixtureUsers))
    await connection.db
      .delete(temporaryUserSessions)
      .where(inArray(temporaryUserSessions.userId, fixtureUsers))
    await connection.db.delete(users).where(inArray(users.id, fixtureUsers))
    await connection.close()
  })
  async function guest() {
    const credentialDigest = crypto.randomUUID()
    const session = await createTemporaryUserSession(connection.db, {
      credentialDigest,
      expiresAt: new Date(Date.now() + 60000),
    })
    fixtureUsers.push(session.principal.userId)
    return { ...session, credentialDigest }
  }
  async function registered() {
    const identity = { provider: 'better-auth', subject: crypto.randomUUID() }
    const principal = await createUserWithAuthIdentity(connection.db, { identity })
    fixtureUsers.push(principal.userId)
    return { principal, identity }
  }
  async function assertBare(workspaceId: string) {
    for (const table of [projects, agents, tasks, runtimeNodes])
      expect(
        await connection.db.select().from(table).where(eq(table.workspaceId, workspaceId))
      ).toEqual([])
  }

  /**
   * The backend pid of a session that is waiting for a lock, read from
   * PostgreSQL's own wait graph. Elapsed time never decides whether a write
   * was blocked.
   */
  async function waitForLockedBackend(applicationName: string, timeoutMs = 5_000): Promise<number> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const rows = await connection.db.execute(sql`
        select a.pid from pg_stat_activity a
        where a.datname = current_database() and a.application_name = ${applicationName}
          and a.wait_event_type = 'Lock'
      `)
      const pid = rows[0]?.pid
      if (pid !== undefined && pid !== null) return Number(pid)
      await Bun.sleep(10)
    }
    throw new Error(`Expected ${applicationName} to wait for a lock`)
  }

  /** A session blocked on a membership row, and the backends that block it. */
  async function waitForBlockedMembershipQuery(applicationName: string, blockerPid: number) {
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const rows = await connection.db.execute(sql`
        select a.pid, a.wait_event, a.query, pg_blocking_pids(a.pid) as blocker_pids
        from pg_stat_activity a
        where a.datname = current_database() and a.application_name = ${applicationName}
          and a.wait_event_type = 'Lock'
          and a.query ilike '%workspace_memberships%'
          and pg_blocking_pids(a.pid) @> array[${blockerPid}]::int[]
      `)
      if (rows[0])
        return {
          blockerPids: (rows[0].blocker_pids ?? []) as number[],
          pid: Number(rows[0].pid),
          query: String(rows[0].query),
          waitEvent: String(rows[0].wait_event),
        }
      await Bun.sleep(10)
    }
    throw new Error('Expected the membership revocation to wait for the rename')
  }

  test('fresh signed-in and guest onboarding create only Home, with a home icon, under concurrent retry', async () => {
    const signedIn = await registered()
    const temporary = await guest()
    for (const principal of [signedIn.principal, temporary.principal]) {
      const results = await Promise.all(
        Array.from({ length: 3 }, () => ensureBootstrapWorkspaces(connection.db, principal))
      )
      const home = results[0]![0]!
      expect(results[0]).toHaveLength(1)
      for (const result of results) expect(result).toEqual(results[0])
      expect(home).toMatchObject({
        name: 'Home',
        logo: { kind: 'home' },
        scene: 'home',
        accent: null,
        isPersonal: true,
        canDelete: false,
        sortOrder: 0,
        version: 1,
      })
      await assertBare(home.id)
      expect(await workspaceDeletionState(connection.db, home.id, principal)).toBeNull()
    }
  })

  test('additional workspaces have no seeded data, append below Home, and optional workspaces remain reorderable', async () => {
    const { principal } = await guest()
    const [home] = await ensureBootstrapWorkspaces(connection.db, principal)
    const first = (
      await createWorkspaceWithOwner(connection.db, {
        owner: principal,
        name: 'Secondary',
        idempotencyKey: crypto.randomUUID(),
      })
    ).workspace
    const second = (
      await createWorkspaceWithOwner(connection.db, {
        owner: principal,
        name: 'Team',
        idempotencyKey: crypto.randomUUID(),
      })
    ).workspace
    expect(first).toMatchObject({
      isPersonal: false,
      canDelete: true,
      logo: { kind: 'box' },
      sortOrder: 1,
      accent: null,
    })
    expect(second.sortOrder).toBe(2)
    await assertBare(first.id)
    await assertBare(second.id)
    const tally = { statements: 0 }
    const ordered = await reorderWorkspaces(countingStatements(connection.db, tally), principal, [
      second.id,
      first.id,
      home!.id,
    ])
    // The actor lock, the list read, one update for every place, and the list read back.
    expect(tally.statements).toBe(4)
    expect(ordered.map(({ id, sortOrder }) => [id, sortOrder])).toEqual([
      [home!.id, 0],
      [second.id, 1],
      [first.id, 2],
    ])
    for (const ids of [
      [first.id, first.id, home!.id],
      [first.id],
      [first.id, second.id, crypto.randomUUID()],
    ])
      await expect(reorderWorkspaces(connection.db, principal, ids)).rejects.toThrow(
        'Workspace order conflict'
      )
    const reordered = await ensureBootstrapWorkspaces(connection.db, principal)
    expect(reordered.map((workspace) => workspace.id)).toEqual([home!.id, second.id, first.id])
    expect(reordered.find((workspace) => workspace.isPersonal)?.id).toBe(home!.id)
    // Dispose only this additional fixture; production deletion is gated.
    await connection.db
      .delete(workspaceMemberships)
      .where(eq(workspaceMemberships.workspaceId, first.id))
    await connection.db.delete(workspaces).where(eq(workspaces.id, first.id))
    expect(
      (await ensureBootstrapWorkspaces(connection.db, principal)).map((workspace) => workspace.id)
    ).toEqual([home!.id, second.id])
  })

  test("a member of somebody's Home sees whose it is, until it is renamed", async () => {
    const owner = await guest()
    const member = await guest()
    const [ownerHome] = await ensureBootstrapWorkspaces(connection.db, owner.principal)
    await ensureBootstrapWorkspaces(connection.db, member.principal)
    await connection.db
      .update(users)
      .set({ displayName: 'Ada' })
      .where(eq(users.id, owner.principal.userId))
    await connection.db.insert(workspaceMemberships).values({
      workspaceId: ownerHome!.id,
      userId: member.principal.userId,
      role: 'member',
      sortOrder: 1,
    })
    const names = async (principal: typeof member.principal) =>
      (await listWorkspacesForUser(connection.db, principal)).map(({ name }) => name)
    expect(await names(member.principal)).toEqual(['Home', "Ada's Home"])
    expect(await names(owner.principal)).toEqual(['Home'])
    expect((await getWorkspaceForUser(connection.db, ownerHome!.id, member.principal))?.name).toBe(
      "Ada's Home"
    )

    await connection.db
      .insert(userProfiles)
      .values({ userId: owner.principal.userId, displayName: 'Countess' })
    expect(await names(member.principal)).toEqual(['Home', "Countess's Home"])
    await connection.db
      .update(users)
      .set({ displayName: null })
      .where(eq(users.id, owner.principal.userId))
    await connection.db.delete(userProfiles).where(eq(userProfiles.userId, owner.principal.userId))
    expect(await names(member.principal)).toEqual(['Home', 'Shared Home'])

    await updateWorkspace(connection.db, ownerHome!.id, owner.principal, {
      expectedVersion: ownerHome!.version,
      update: { name: 'Studio' },
    })
    expect(await names(member.principal)).toEqual(['Home', 'Studio'])
  })

  test('ordering a shared workspace changes only the caller membership, never another user list', async () => {
    const owner = await guest()
    const member = await guest()
    const [ownerHome] = await ensureBootstrapWorkspaces(connection.db, owner.principal)
    const [memberHome] = await ensureBootstrapWorkspaces(connection.db, member.principal)
    const shared = (
      await createWorkspaceWithOwner(connection.db, {
        owner: owner.principal,
        idempotencyKey: crypto.randomUUID(),
        name: 'Shared',
      })
    ).workspace
    await connection.db.insert(workspaceMemberships).values({
      workspaceId: shared.id,
      userId: member.principal.userId,
      role: 'member',
      sortOrder: 1,
    })
    await reorderWorkspaces(connection.db, member.principal, [shared.id, memberHome!.id])
    expect(
      (await listWorkspacesForUser(connection.db, member.principal)).map(
        (workspace) => workspace.id
      )
    ).toEqual([memberHome!.id, shared.id])
    expect(
      (await listWorkspacesForUser(connection.db, owner.principal)).map((workspace) => workspace.id)
    ).toEqual([ownerHome!.id, shared.id])
    await expect(
      reorderWorkspaces(connection.db, member.principal, [shared.id, ownerHome!.id])
    ).rejects.toThrow('Workspace order conflict')
  })

  test('renaming and customizing Home cannot bypass server protection, prepare, retry or archive', async () => {
    const { principal } = await guest()
    const [home] = await ensureBootstrapWorkspaces(connection.db, principal)
    let updated = await updateWorkspace(connection.db, home!.id, principal, {
      expectedVersion: home!.version,
      update: {
        name: 'Studio',
        logo: { kind: 'emoji', value: '🧪' },
        scene: 'work',
        accent: 'pink',
      },
    })
    expect(updated).toMatchObject({
      isPersonal: true,
      canDelete: false,
      name: 'Studio',
      logo: { kind: 'emoji', value: '🧪' },
      scene: 'work',
      accent: 'pink',
    })
    // An explicitly chosen box is presentation only too.
    updated = await updateWorkspace(connection.db, home!.id, principal, {
      expectedVersion: updated.version,
      update: { logo: { kind: 'box' } },
    })
    const confirmation = { confirmationName: updated.name, expectedVersion: updated.version }
    for (let retry = 0; retry < 2; retry += 1) {
      await expect(
        beginWorkspaceDeletion(connection.db, updated.id, principal, confirmation)
      ).rejects.toThrow('personal workspace cannot be deleted')
      for (const device of [false, true])
        await expect(
          deleteWorkspace(connection.db, updated.id, principal, {
            ...confirmation,
            device,
          })
        ).rejects.toThrow('personal workspace cannot be deleted')
      await expect(
        deleteWorkspace(connection.db, updated.id, principal, confirmation)
      ).rejects.toThrow('personal workspace cannot be deleted')
      await expect(archiveWorkspace(connection.db, updated.id, principal)).rejects.toThrow(
        'personal workspace cannot be deleted'
      )
    }
    // A spurious retry receipt must not bypass the root guard or supply a native purge proof.
    await connection.db.insert(workspaceDeletions).values({
      workspaceId: updated.id,
      ownerUserId: principal.userId,
      idempotencyKey: 'fixture-spurious-retry',
    })
    await expect(
      deleteWorkspace(connection.db, updated.id, principal, confirmation)
    ).rejects.toThrow('personal workspace cannot be deleted')
    expect(await workspaceDeletionState(connection.db, updated.id, principal)).toBeNull()
    expect(await getWorkspaceForUser(connection.db, updated.id, principal)).toEqual(updated)
    expect(await ensureBootstrapWorkspaces(connection.db, principal)).toEqual([updated])
  })

  test('a replayed bootstrap converges on one Home and repairs a missing owner membership', async () => {
    const { principal } = await guest()
    const first = await ensureBootstrapWorkspaces(connection.db, principal)
    expect(first.filter((workspace) => workspace.isPersonal)).toHaveLength(1)

    // A replay is the same bootstrap, asked twice: it converges on the same
    // Home rather than minting a second one.
    const replay = await ensureBootstrapWorkspaces(connection.db, principal)
    expect(replay).toEqual(first)

    const personalRows = () =>
      connection.db
        .select({ idempotencyKey: workspaces.idempotencyKey })
        .from(workspaces)
        .where(and(eq(workspaces.ownerUserId, principal.userId), eq(workspaces.isPersonal, true)))
    const rows = await personalRows()
    expect(rows).toHaveLength(1)
    // The root's creation key is stable, so a replayed or retried creation
    // resolves to the same row instead of another Home.
    expect(rows[0]?.idempotencyKey).toBe('personal:home')

    // A lost owner membership is the one way the root could become invisible
    // to its own owner. The next bootstrap repairs it.
    const home = first.find((workspace) => workspace.isPersonal)!
    await connection.db
      .delete(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, home.id),
          eq(workspaceMemberships.userId, principal.userId)
        )
      )
    expect(await listWorkspacesForUser(connection.db, principal)).toEqual([])
    const repaired = await ensureBootstrapWorkspaces(connection.db, principal)
    expect(repaired.map((workspace) => workspace.id)).toEqual(
      first.map((workspace) => workspace.id)
    )
    expect(repaired.find((workspace) => workspace.isPersonal)?.id).toBe(home.id)
    expect(await personalRows()).toHaveLength(1)
  })

  test('a replayed bootstrap is a read: it neither waits on the owner lock nor writes', async () => {
    const { principal } = await guest()
    const first = await ensureBootstrapWorkspaces(connection.db, principal)
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let locked!: () => void
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve
    })
    const holder = connection.db.transaction(async (transaction) => {
      await transaction
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, principal.userId))
        .for('update')
      locked()
      await held
    })
    await lockTaken
    try {
      const replay = await Promise.race([
        ensureBootstrapWorkspaces(connection.db, principal),
        new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 2_000)),
      ])
      expect(replay).toEqual(first)
    } finally {
      release()
      await holder
    }
  })

  test('concurrent bootstraps for one owner still leave exactly one personal root', async () => {
    const { principal } = await guest()
    const results = await Promise.all(
      Array.from({ length: 4 }, () => ensureBootstrapWorkspaces(connection.db, principal))
    )
    for (const result of results) expect(result).toEqual(results[0])
    expect(
      results[0]!.filter((workspace) => workspace.isPersonal).map((workspace) => workspace.id)
    ).toHaveLength(1)
    const roots = await connection.db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(and(eq(workspaces.ownerUserId, principal.userId), eq(workspaces.isPersonal, true)))
    expect(roots).toHaveLength(1)
  })

  test('the personal root is never adopted from a row that merely holds its reserved key', async () => {
    const { principal } = await guest()
    // The route reserves the `personal:` prefix, so only an internal caller can
    // put an ordinary workspace on the root's creation key.
    const { workspace: reserved } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: 'personal:home',
      name: 'Reserved',
      owner: principal,
    })
    expect(reserved.isPersonal).toBe(false)

    // The bootstrap refuses rather than adopting a row that was never a root.
    await expect(ensureBootstrapWorkspaces(connection.db, principal)).rejects.toThrow(
      'Workspace personal root unavailable'
    )
    const roots = await connection.db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(and(eq(workspaces.ownerUserId, principal.userId), eq(workspaces.isPersonal, true)))
    expect(roots).toEqual([])
    const [row] = await connection.db
      .select({ isPersonal: workspaces.isPersonal })
      .from(workspaces)
      .where(eq(workspaces.id, reserved.id))
    expect(row?.isPersonal).toBe(false)
  })

  test('a rename cannot commit after the caller lost the authority, and a revocation waits for a rename in flight', async () => {
    const owner = await guest()
    const member = await guest()
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Rename fence',
      owner: owner.principal,
    })
    await addWorkspaceMembership(connection.db, workspace.id, member.principal, 'admin')
    const before = await getWorkspaceForUser(connection.db, workspace.id, owner.principal)
    expect(before).toMatchObject({ name: 'Rename fence', version: workspace.version })
    const eventsBefore = await connection.db
      .select({ id: workspaceEvents.id })
      .from(workspaceEvents)
      .where(eq(workspaceEvents.workspaceId, workspace.id))

    // A revocation never changes the workspace's version, so the rename's own
    // version check still matches after it. Only the fence can refuse it.
    const revoker = createDatabase(connectionUrl!)
    try {
      expect(await removeWorkspaceMembership(revoker.db, workspace.id, member.principal)).toBe(true)
      expect(
        (await getWorkspaceForUser(connection.db, workspace.id, owner.principal))?.version
      ).toBe(workspace.version)
      await expect(
        updateWorkspace(connection.db, workspace.id, member.principal, {
          expectedVersion: workspace.version,
          update: { name: 'Renamed after the revocation' },
        })
      ).rejects.toThrow('Workspace unavailable')
      // No partial rename: the workspace, its version and its event log are
      // exactly what they were before the refused rename.
      expect(await getWorkspaceForUser(connection.db, workspace.id, owner.principal)).toEqual(
        before
      )
      expect(
        await connection.db
          .select({ id: workspaceEvents.id })
          .from(workspaceEvents)
          .where(eq(workspaceEvents.workspaceId, workspace.id))
      ).toEqual(eventsBefore)
    } finally {
      await revoker.close()
    }

    // A demotion is refused the same way: the role is read under the fence,
    // and a demoted member no longer grants `workspace.update`.
    const demoted = await guest()
    await addWorkspaceMembership(connection.db, workspace.id, demoted.principal, 'admin')
    await connection.db
      .update(workspaceMemberships)
      .set({ role: 'member' })
      .where(
        and(
          eq(workspaceMemberships.workspaceId, workspace.id),
          eq(workspaceMemberships.userId, demoted.principal.userId)
        )
      )
    await expect(
      updateWorkspace(connection.db, workspace.id, demoted.principal, {
        expectedVersion: workspace.version,
        update: { name: 'Renamed after the demotion' },
      })
    ).rejects.toThrow('Workspace unavailable')
    expect(await getWorkspaceForUser(connection.db, workspace.id, owner.principal)).toEqual(before)

    // A rename in flight holds the fence, so a concurrent revocation waits for
    // it. The revocation cannot commit between the rename's authorization read
    // and its effect: the interleaving is unconstructible, and the two writes
    // are one ordered pair.
    const label = `rename-fence-${crypto.randomUUID()}`
    const renameUrl = new URL(connectionUrl!)
    renameUrl.searchParams.set('application_name', `${label}-rename`)
    const revokeUrl = new URL(connectionUrl!)
    revokeUrl.searchParams.set('application_name', `${label}-revoke`)
    const renamer = createDatabase(renameUrl.toString())
    const revoker2 = createDatabase(revokeUrl.toString())
    const release = Promise.withResolvers<void>()
    // The parker's own barrier: it resolves only once the parker provably holds
    // the event-sequence lock, and it rejects with the parker's own failure so
    // the barrier can never hang on an acquisition that did not happen.
    const acquired = Promise.withResolvers<void>()
    let parker: Promise<unknown> | undefined
    let rename: Promise<unknown> | undefined
    let revocation: Promise<boolean> | undefined
    try {
      const concurrent = await guest()
      await addWorkspaceMembership(connection.db, workspace.id, concurrent.principal, 'admin')
      // Parking the workspace's event sequence row holds the rename after it
      // has taken both fences and applied its write, without committing it.
      parker = connection.db.transaction(async (transaction) => {
        try {
          await lockWorkspaceEventSequence(transaction, workspace.id)
        } catch (error) {
          // The acquisition failed, so the rename must not start on the
          // assumption that the lock is held.
          acquired.reject(error)
          throw error
        }
        acquired.resolve()
        await release.promise
      })
      // Any other failure of the parker must settle the barrier too, so the
      // await below can never hang on an acquisition that did not happen.
      void parker.catch((error: unknown) => {
        acquired.reject(error)
      })
      // The rename may only start once the parker provably holds the lock. The
      // two connections are independent, so starting the rename first could
      // let it take the sequence row itself and never block on the parker.
      await acquired.promise
      rename = updateWorkspace(renamer.db, workspace.id, concurrent.principal, {
        expectedVersion: workspace.version,
        update: { name: 'Renamed while in flight' },
      })
      void rename.catch(() => undefined)
      // The rename is now blocked on the parked sequence row, which it only
      // reaches after it holds the workspace and membership fences.
      const renamePid = await waitForLockedBackend(`${label}-rename`)
      revocation = removeWorkspaceMembership(revoker2.db, workspace.id, concurrent.principal)
      void revocation.catch(() => undefined)
      // Observe PostgreSQL's actual wait graph; elapsed time never decides
      // whether the revocation was blocked by the rename.
      const blocked = await waitForBlockedMembershipQuery(`${label}-revoke`, renamePid)
      expect(blocked.pid).toBeGreaterThan(0)
      expect(blocked.blockerPids.map(Number)).toContain(renamePid)
      expect(blocked.waitEvent.length).toBeGreaterThan(0)
      expect(blocked.query).toContain('workspace_memberships')
      // The revocation has not committed, and the rename has not committed.
      expect(
        (
          await connection.db
            .select({ role: workspaceMemberships.role })
            .from(workspaceMemberships)
            .where(
              and(
                eq(workspaceMemberships.workspaceId, workspace.id),
                eq(workspaceMemberships.userId, concurrent.principal.userId)
              )
            )
        )[0]?.role
      ).toBe('admin')
      expect((await getWorkspaceForUser(connection.db, workspace.id, owner.principal))?.name).toBe(
        'Rename fence'
      )
      release.resolve()
      await rename
      expect(await revocation).toBe(true)
      expect((await getWorkspaceForUser(connection.db, workspace.id, owner.principal))?.name).toBe(
        'Renamed while in flight'
      )
      expect(
        await connection.db
          .select({ id: workspaceMemberships.id })
          .from(workspaceMemberships)
          .where(
            and(
              eq(workspaceMemberships.workspaceId, workspace.id),
              eq(workspaceMemberships.userId, concurrent.principal.userId)
            )
          )
      ).toEqual([])
    } finally {
      release.resolve()
      await parker?.catch(() => undefined)
      await rename?.catch(() => undefined)
      await revocation?.catch(() => undefined)
      await renamer.close()
      await revoker2.close()
    }
  })

  test('a rename is scope-aware and presentation-only', async () => {
    const owner = await guest()
    const member = await guest()
    const admin = await guest()
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Rename scope',
      owner: owner.principal,
    })
    await addWorkspaceMembership(connection.db, workspace.id, member.principal, 'member')
    await addWorkspaceMembership(connection.db, workspace.id, admin.principal, 'admin')

    // Membership alone is not authority to rename: the same role matrix the
    // route applies decides here too.
    await expect(
      updateWorkspace(connection.db, workspace.id, member.principal, {
        expectedVersion: workspace.version,
        update: { name: 'Member rename' },
      })
    ).rejects.toThrow('Workspace unavailable')
    expect((await getWorkspaceForUser(connection.db, workspace.id, owner.principal))?.name).toBe(
      'Rename scope'
    )

    // A stale revision conflicts instead of overwriting the current name.
    await expect(
      updateWorkspace(connection.db, workspace.id, owner.principal, {
        expectedVersion: workspace.version + 5,
        update: { name: 'Stale rename' },
      })
    ).rejects.toThrow('Workspace version conflict')

    const renamed = await updateWorkspace(connection.db, workspace.id, owner.principal, {
      expectedVersion: workspace.version,
      update: { name: 'Renamed' },
    })
    expect(renamed).toMatchObject({
      id: workspace.id,
      name: 'Renamed',
      version: workspace.version + 1,
    })

    // An admin shares the update authority; a rename still changes nothing
    // but presentation. The lifecycle capabilities stay with the owner.
    const adminRenamed = await updateWorkspace(connection.db, workspace.id, admin.principal, {
      expectedVersion: renamed.version,
      update: { name: 'Admin renamed' },
    })
    expect(adminRenamed).toMatchObject({
      id: workspace.id,
      name: 'Admin renamed',
      canArchive: false,
      canDelete: false,
    })
    expect(
      (
        await connection.db
          .select()
          .from(workspaceMemberships)
          .where(eq(workspaceMemberships.workspaceId, workspace.id))
      ).length
    ).toBe(3)
  })

  test('an archived workspace offers neither archive nor deletion; reopening restores both', async () => {
    const { principal } = await guest()
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Archive capability',
      owner: principal,
    })
    expect(workspace).toMatchObject({ canArchive: true, canDelete: true })

    await archiveWorkspace(connection.db, workspace.id, principal)
    const archived = (await listArchivedWorkspacesForOwner(connection.db, principal)).find(
      (candidate) => candidate.id === workspace.id
    )
    // Archive is not erasure: the row, its history and its links stay, but
    // the workspace is no longer an archive or a deletion target.
    expect(archived).toMatchObject({ id: workspace.id, canArchive: false, canDelete: false })
    expect(
      await connection.db.select().from(workspaces).where(eq(workspaces.id, workspace.id))
    ).toHaveLength(1)
    expect(
      await connection.db
        .select()
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, workspace.id))
    ).toHaveLength(1)

    const reopened = await reopenWorkspace(connection.db, workspace.id, principal)
    expect(reopened).toMatchObject({ id: workspace.id, canArchive: true, canDelete: true })
    expect(await listArchivedWorkspacesForOwner(connection.db, principal)).toEqual([])
  })

  test('the personal root keeps its identity through a rename and never offers archive or deletion', async () => {
    const { principal } = await guest()
    const [home] = await ensureBootstrapWorkspaces(connection.db, principal)
    const renamed = await updateWorkspace(connection.db, home!.id, principal, {
      expectedVersion: home!.version,
      update: { name: 'Studio' },
    })
    expect(renamed).toMatchObject({
      id: home!.id,
      name: 'Studio',
      isPersonal: true,
      canArchive: false,
      canDelete: false,
    })
    const roots = await connection.db
      .select({ id: workspaces.id, isPersonal: workspaces.isPersonal })
      .from(workspaces)
      .where(and(eq(workspaces.ownerUserId, principal.userId), eq(workspaces.isPersonal, true)))
    expect(roots).toEqual([{ id: home!.id, isPersonal: true }])
  })

  test('legacy migration preserves renamed/custom Home, Work, memberships, order and project IDs', async () => {
    const { principal } = await guest()
    const home = (
      await createWorkspaceWithOwner(connection.db, {
        owner: principal,
        idempotencyKey: 'default-home',
        name: 'Custom personal',
        scene: 'work',
      })
    ).workspace
    const work = (
      await createWorkspaceWithOwner(connection.db, {
        owner: principal,
        idempotencyKey: 'default-work',
        name: 'Old team',
        scene: 'work',
      })
    ).workspace
    await updateWorkspace(connection.db, home.id, principal, {
      expectedVersion: home.version,
      update: { logo: { kind: 'emoji', value: '🌻' }, accent: 'amber' },
    })
    const [project] = await connection.db
      .insert(projects)
      .values({
        workspaceId: home.id,
        name: 'Retained project',
        iconKey: 'folder',
        controlPlaneProjectId: mintControlPlaneIdentifier('prj'),
      })
      .returning()
    await connection.db
      .update(workspaceMemberships)
      .set({ sortOrder: 7 })
      .where(eq(workspaceMemberships.workspaceId, home.id))
    const result = await ensureBootstrapWorkspaces(connection.db, principal)
    expect(result.map(({ id }) => id)).toEqual([home.id, work.id])
    const personal = result.find((workspace) => workspace.isPersonal)!
    expect(personal).toMatchObject({
      id: home.id,
      name: 'Custom personal',
      logo: { kind: 'emoji', value: '🌻' },
      accent: 'amber',
      scene: 'work',
      sortOrder: 7,
      canDelete: false,
    })
    expect(result.find((workspace) => workspace.id === work.id)).toEqual(work)
    expect(
      await connection.db.select().from(projects).where(eq(projects.id, project!.id))
    ).toHaveLength(1)
    expect(await ensureBootstrapWorkspaces(connection.db, principal)).toEqual(result)
  })

  test('the SQL backfill uses stable metadata, restores an archived legacy root, and is idempotent', async () => {
    const { principal } = await guest()
    const legacy = (
      await createWorkspaceWithOwner(connection.db, {
        owner: principal,
        idempotencyKey: 'default',
        name: 'Renamed original',
        scene: 'work',
      })
    ).workspace
    const ordinaryHome = (
      await createWorkspaceWithOwner(connection.db, {
        owner: principal,
        idempotencyKey: crypto.randomUUID(),
        name: 'Home',
      })
    ).workspace
    await connection.db
      .update(workspaces)
      .set({ logoKind: 'emoji', logoValue: '🌲', accent: 'green', deletedAt: new Date() })
      .where(eq(workspaces.id, legacy.id))
    const migration = readFileSync(
      new URL('../../drizzle/0041_personal-workspaces.sql', import.meta.url),
      'utf8'
    )
    const backfill = migration.slice(migration.indexOf('WITH personal_candidates AS'))
    await connection.db.execute(sql.raw(backfill))
    const first = await getWorkspaceForUser(connection.db, legacy.id, principal)
    expect(first).toMatchObject({
      name: 'Renamed original',
      scene: 'work',
      isPersonal: true,
      canDelete: false,
      logo: { kind: 'emoji', value: '🌲' },
      accent: 'green',
    })
    await connection.db.execute(sql.raw(backfill))
    expect(await getWorkspaceForUser(connection.db, legacy.id, principal)).toEqual(first)
    expect(await getWorkspaceForUser(connection.db, ordinaryHome.id, principal)).toEqual(
      ordinaryHome
    )
    expect(
      (await ensureBootstrapWorkspaces(connection.db, principal)).filter(
        (workspace) => workspace.isPersonal
      )
    ).toHaveLength(1)
  })

  test('ambiguous claimed Home and Work names are preserved, and receive a separate root exactly once', async () => {
    const { principal } = await guest()
    const existing = []
    for (const name of ['Home', 'Work'])
      existing.push(
        (
          await createWorkspaceWithOwner(connection.db, {
            owner: principal,
            idempotencyKey: `claimed:${crypto.randomUUID()}`,
            name,
          })
        ).workspace
      )
    const initial = await ensureBootstrapWorkspaces(connection.db, principal)
    expect(initial).toHaveLength(3)
    expect(initial.slice(1)).toEqual(existing)
    expect(initial[0]).toMatchObject({
      name: 'Home',
      isPersonal: true,
      logo: { kind: 'home' },
      canDelete: false,
    })
    expect(await ensureBootstrapWorkspaces(connection.db, principal)).toEqual(initial)
  })

  for (const claimPath of ['identity', 'principal'] as const) {
    test(`claim via ${claimPath} preserves the account root and guest content with exactly one personal identity`, async () => {
      const account = await registered()
      const temporary = await guest()
      const [accountHome] = await ensureBootstrapWorkspaces(connection.db, account.principal)
      const [guestHome] = await ensureBootstrapWorkspaces(connection.db, temporary.principal)
      const renamed = await updateWorkspace(connection.db, guestHome!.id, temporary.principal, {
        expectedVersion: guestHome!.version,
        update: { name: 'Guest studio', logo: { kind: 'emoji', value: '🎨' } },
      })
      const [project] = await connection.db
        .insert(projects)
        .values({
          workspaceId: renamed.id,
          name: 'Guest work',
          iconKey: 'folder',
          controlPlaneProjectId: mintControlPlaneIdentifier('prj'),
        })
        .returning()
      const claim = () =>
        claimPath === 'identity'
          ? claimTemporaryUserSession(connection.db, {
              credentialDigest: temporary.credentialDigest,
              identity: account.identity,
            })
          : claimTemporaryUserSessionForUser(connection.db, {
              credentialDigest: temporary.credentialDigest,
              target: account.principal,
            })
      expect(await claim()).toEqual(account.principal)
      expect(await claim()).toEqual(account.principal)
      const result = await ensureBootstrapWorkspaces(connection.db, account.principal)
      expect(result).toHaveLength(2)
      expect(
        result.filter((workspace) => workspace.isPersonal).map((workspace) => workspace.id)
      ).toEqual([accountHome!.id])
      expect(result[1]).toMatchObject({
        id: renamed.id,
        name: 'Guest studio',
        logo: renamed.logo,
        canDelete: true,
        isPersonal: false,
      })
      expect(
        await connection.db.select().from(projects).where(eq(projects.id, project!.id))
      ).toHaveLength(1)
    })
  }

  test('claiming a guest into an account keeps its private conversations and their read state', async () => {
    const account = await registered()
    const temporary = await guest()
    await ensureBootstrapWorkspaces(connection.db, account.principal)
    const [guestHome] = await ensureBootstrapWorkspaces(connection.db, temporary.principal)
    const workspaceId = guestHome!.id
    const agent = await createAgent(connection.db, workspaceId, temporary.principal, {
      name: 'Guest agent',
      profileId: 'profile',
      profileVersion: 'v1',
    })
    const channel = await createDirectAgentChannel(
      connection.db,
      workspaceId,
      agent.id,
      temporary.principal
    )
    const idempotencyKey = crypto.randomUUID()
    const message = await createMessage(
      connection.db,
      workspaceId,
      channel.id,
      temporary.principal,
      {
        ...sealedBody('guest note', 'body', retryId(channel.id, idempotencyKey)),
        idempotencyKey,
        sender: temporary.principal,
      }
    )
    await markChannelReadState(connection.db, workspaceId, channel.id, temporary.principal, 'read')
    const group = await createGroupChannel(connection.db, workspaceId, temporary.principal, {
      idempotencyKey: crypto.randomUUID(),
      title: 'Guest group',
    })
    await claimTemporaryUserSessionForUser(connection.db, {
      credentialDigest: temporary.credentialDigest,
      target: account.principal,
    })
    expect(
      (await listChannelsForUser(connection.db, workspaceId, account.principal)).map(({ id }) => id)
    ).toContain(group.id)

    // Opening the agent finds the conversation the guest had, with its history and nothing unread.
    const opened = await createDirectAgentChannel(
      connection.db,
      workspaceId,
      agent.id,
      account.principal
    )
    expect(opened.id).toBe(channel.id)
    const history = await listMessagesForUser(
      connection.db,
      workspaceId,
      channel.id,
      account.principal
    )
    expect(history.messages.map(({ id }) => id)).toEqual([message.id])
    expect(
      await findAccountConversation(connection.db, account.principal, channel.id)
    ).toMatchObject({ topLevelUnreadCount: 0, unread: false })
  })

  test('claiming a guest keeps the checks they scheduled theirs', async () => {
    const { db } = connection
    const account = (await registered()).principal
    const temporary = await guest()
    const [home] = await ensureBootstrapWorkspaces(db, temporary.principal)
    const task = await createTask(
      db,
      home!.id,
      temporary.principal,
      { title: 'Nightly backup', objective: 'Look at the backup.' },
      { idempotencyKey: crypto.randomUUID(), requestId: crypto.randomUUID() }
    )
    const other = crypto.randomUUID()
    await db
      .update(tasks)
      .set({
        followUps: [
          followUpCheck('first', temporary.principal.userId),
          followUpCheck('old'),
          followUpCheck('last', other),
        ],
      })
      .where(eq(tasks.id, task.id))
    await claimTemporaryUserSessionForUser(db, {
      credentialDigest: temporary.credentialDigest,
      target: account,
    })
    const [kept] = await db
      .select({ followUps: tasks.followUps })
      .from(tasks)
      .where(eq(tasks.id, task.id))
    expect(kept!.followUps).toEqual([
      followUpCheck('first', account.userId),
      followUpCheck('old'),
      followUpCheck('last', other),
    ])
  })

  test('claiming a guest while a turn runs keeps the turn, its author and what the agent remembers', async () => {
    const { db } = connection
    const account = (await registered()).principal
    const temporary = await guest()
    const [home] = await ensureBootstrapWorkspaces(db, temporary.principal)
    const lead = await ensureWorkspaceLead(db, home!.id, temporary.principal)
    const topic = await createDirectAgentTopic(db, home!.id, lead.id, temporary.principal, {
      idempotencyKey: crypto.randomUUID(),
      title: 'Guest topic',
    })
    const { leadTurn } = await createLeadTurn(db, home!.id, topic.id, temporary.principal, {
      ...sealedBody('question', 'prompt'),
      idempotencyKey: crypto.randomUUID(),
    })
    const factId = crypto.randomUUID()
    await saveAgentMemory(
      db,
      { agentId: lead.id, principal: temporary.principal, workspaceId: home!.id },
      {
        id: factId,
        key: 'fact',
        kind: 'manual',
        textSealed: {
          ciphertext: 'c2VhbGVkLWZhY3Q',
          ckv: 1,
          field: 'agent-memory',
          messageId: factId,
          nonce: 'AAAAAAAAAAAAAAAA',
          workspaceId: home!.id,
        },
      }
    )

    await claimTemporaryUserSessionForUser(db, {
      credentialDigest: temporary.credentialDigest,
      target: account,
    })

    const latest = await getLatestLeadTurnForChannel(db, home!.id, topic.id, account)
    expect(latest?.intentId).toBe(leadTurn.intentId)
    // The same check an answer passes before it is posted.
    await resolveLeadTurnAuthority(db, home!.id, leadTurn.intentId, account, 'effect')
    const { messages } = await listMessagesForUser(db, home!.id, topic.id, account)
    expect(messages.map(({ sender }) => sender)).toEqual([account])
    const { memory } = await readAgentMemory(db, {
      agentId: lead.id,
      principal: account,
      workspaceId: home!.id,
    })
    expect(memory.map(({ id }) => id)).toEqual([factId])
  })

  test('a guest can sign in while a message of theirs is being saved', async () => {
    const { db } = connection
    const account = (await registered()).principal
    const temporary = await guest()
    await ensureBootstrapWorkspaces(db, temporary.principal)
    await db.transaction(async (writing) => {
      // A claim that waited for this write would leave it idle, and the server would end it.
      await writing.execute(sql`set local idle_in_transaction_session_timeout = '3s'`)
      // What saving a row that names its author, or one the account wrote, holds until it commits.
      await writing
        .select({ id: users.id })
        .from(users)
        .where(inArray(users.id, [temporary.principal.userId, account.userId]))
        .for('key share')
      await claimTemporaryUserSessionForUser(db, {
        credentialDigest: temporary.credentialDigest,
        target: account,
      })
    })
    const [claimed] = await db
      .select({ by: temporaryUserSessions.claimedByUserId })
      .from(temporaryUserSessions)
      .where(eq(temporaryUserSessions.userId, temporary.principal.userId))
    expect(claimed?.by).toBe(account.userId)
  })

  /** Waits until `work` has ended or waits for a lock the backend `holder` has. */
  async function endedOrWaitingFor(holder: number, work: Promise<unknown>) {
    let ended = false
    void work.catch(() => undefined).then(() => (ended = true))
    for (;;) {
      if (ended) return 'ended'
      const [blocked] = await connection.db.execute(
        sql`select 1 from pg_stat_activity where ${holder}::int = any(pg_blocking_pids(pid)) limit 1`
      )
      if (blocked) return 'waiting'
    }
  }
  for (const kind of ['message', 'lead turn', 'group message'] as const)
    test(`a ${kind} on its way while its guest signs in ends up with the account`, async () => {
      const { db } = connection
      const account = (await registered()).principal
      const start = async () => {
        const temporary = await guest()
        const [home] = await ensureBootstrapWorkspaces(db, temporary.principal)
        const lead = await ensureWorkspaceLead(db, home!.id, temporary.principal)
        const channel =
          kind === 'group message'
            ? await createGroupChannel(db, home!.id, temporary.principal, {
                idempotencyKey: crypto.randomUUID(),
                title: 'Guest group',
              })
            : await createDirectAgentTopic(db, home!.id, lead.id, temporary.principal, {
                idempotencyKey: crypto.randomUUID(),
                title: 'Guest topic',
              })
        const idempotencyKey = crypto.randomUUID()
        const body = sealedBody('note', kind === 'lead turn' ? 'prompt' : 'body')
        const write = (database: DatabaseConnection['db'], author: UserPrincipalRef) =>
          kind === 'lead turn'
            ? createLeadTurn(database, home!.id, channel.id, author, { ...body, idempotencyKey })
            : kind === 'message'
              ? createMessage(database, home!.id, channel.id, author, {
                  ...body,
                  idempotencyKey,
                  sender: author,
                })
              : postGroupChannelMessage(database, home!.id, channel.id, author, author, {
                  message: { ...body, idempotencyKey },
                  mode: 'direct',
                })
        const claim = (database: DatabaseConnection['db']) =>
          claimTemporaryUserSessionForUser(database, {
            credentialDigest: temporary.credentialDigest,
            target: account,
          })
        const senders = async () =>
          (await listMessagesForUser(db, home!.id, channel.id, account)).messages.map(
            ({ sender }) => sender
          )
        return { claim, guest: temporary.principal, senders, write }
      }

      // The message comes first: the sign-in waits for it and takes it along.
      const first = await start()
      let claiming: Promise<unknown> | undefined
      await db.transaction(async (writing) => {
        await first.write(writing as never, first.guest)
        claiming = first.claim(db)
        await endedOrWaitingFor(await backendOf(writing), claiming)
      })
      await claiming
      expect(await first.senders()).toEqual([account])

      // The sign-in comes first: the message is told to ask again, and is saved as the account's.
      const second = await start()
      let writing: Promise<unknown> | undefined
      await db.transaction(async (signingIn) => {
        await second.claim(signingIn as never)
        writing = second.write(db, second.guest)
        await endedOrWaitingFor(await backendOf(signingIn), writing)
      })
      await expect(writing!).rejects.toMatchObject({ code: '40001' })
      expect(await second.senders()).toEqual([])
      await second.write(db, account)
      expect(await second.senders()).toEqual([account])
    })

  test('a guest claim moves project, mention and group standing and keeps the account rows', async () => {
    const { db } = connection
    const owner = (await registered()).principal
    const account = (await registered()).principal
    const temporary = await guest()
    const visitor = temporary.principal
    const { workspace } = await createWorkspaceWithOwner(db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Shared',
      owner,
    })
    await addWorkspaceMembership(db, workspace.id, visitor, 'member')
    await addWorkspaceMembership(db, workspace.id, account, 'member')

    const privateProject = async (name: string, members: readonly UserPrincipalRef[]) => {
      const project = await createProject(db, workspace.id, owner, { iconKey: 'folder', name })
      await setProjectVisibility(db, workspace.id, project.id, owner, 'members')
      for (const { userId } of members)
        await db.insert(projectMembers).values({
          projectId: project.id,
          role: 'editor',
          userId,
          workspaceId: workspace.id,
        })
      return project.id
    }
    const guestProject = await privateProject('Guest only', [visitor])
    const sharedProject = await privateProject('Both', [visitor, account])

    const group = async (title: string, members: readonly UserPrincipalRef[]) => {
      const channel = await createGroupChannel(db, workspace.id, owner, {
        idempotencyKey: crypto.randomUUID(),
        title,
      })
      await post(channel.id)
      await setChannelParticipants(
        db,
        workspace.id,
        channel.id,
        owner,
        [owner, ...members],
        channel.version
      )
      for (const { userId } of members)
        await db.insert(groupSharingGrants).values({
          channelId: channel.id,
          grantId: `gra_share_${userId}`,
          issuedAt: new Date(Date.now() - 1_000).toISOString(),
          principalKind: 'user',
          revision: 1,
          scope: 'earlier_history',
          userId,
          workspaceId: workspace.id,
        })
      return { channelId: channel.id }
    }
    const post = (channelId: string, mentions: readonly UserPrincipalRef[] = []) => {
      const idempotencyKey = crypto.randomUUID()
      return createMessage(db, workspace.id, channelId, owner, {
        ...sealedBody('note', 'body', retryId(channelId, idempotencyKey)),
        idempotencyKey,
        mentions,
        sender: owner,
      })
    }
    const guestOnly = await group('Guest only', [visitor])
    const sharedGroup = await group('Both', [visitor, account])
    const guestGroup = { ...guestOnly, laterId: (await post(guestOnly.channelId, [visitor])).id }
    const both = await post(sharedGroup.channelId, [visitor, account])
    await markChannelReadState(db, workspace.id, sharedGroup.channelId, account, 'unread')
    await markChannelReadState(db, workspace.id, sharedGroup.channelId, visitor, 'read')

    const accountAdmission = () =>
      db
        .select()
        .from(groupAdmissions)
        .where(
          and(
            eq(groupAdmissions.channelId, sharedGroup.channelId),
            eq(groupAdmissions.userId, account.userId)
          )
        )
    const admittedBefore = await accountAdmission()
    expect(admittedBefore).toHaveLength(1)

    await claimTemporaryUserSessionForUser(db, {
      credentialDigest: temporary.credentialDigest,
      target: account,
    })

    const members = await db
      .select({ projectId: projectMembers.projectId, userId: projectMembers.userId })
      .from(projectMembers)
      .where(
        and(
          inArray(projectMembers.projectId, [guestProject, sharedProject]),
          eq(projectMembers.userId, account.userId)
        )
      )
    expect(members.map(({ projectId }) => projectId).toSorted()).toEqual(
      [guestProject, sharedProject].toSorted()
    )

    // The moved admission admits the account only with its audience grant, and from the same point.
    const history = await listMessagesForUser(db, workspace.id, guestGroup.channelId, account)
    expect(history.messages.map(({ id }) => id)).toEqual([guestGroup.laterId])
    // A grant is unique by its own ID, so the account may end up holding two in one group.
    for (const table of [groupAudienceGrants, groupSharingGrants]) {
      const held = async (channelId: string) =>
        (
          await db
            .select({ id: table.id })
            .from(table)
            .where(and(eq(table.channelId, channelId), eq(table.userId, account.userId)))
        ).length
      expect(await held(guestGroup.channelId)).toBe(1)
      expect(await held(sharedGroup.channelId)).toBe(2)
    }
    expect(await findAccountConversation(db, account, guestGroup.channelId)).toMatchObject({
      unreadMentions: 1,
    })

    // The account's own admission, mention and read mark stand.
    expect(await accountAdmission()).toEqual(admittedBefore)
    expect(
      await db
        .select()
        .from(messageMentions)
        .where(
          and(eq(messageMentions.messageId, both.id), eq(messageMentions.userId, account.userId))
        )
    ).toHaveLength(1)
    expect(await findAccountConversation(db, account, sharedGroup.channelId)).toMatchObject({
      unread: true,
    })
  })

  test.skipIf(!migrationUrl)(
    'a guest claim gives the account no way into a group that quarantined the guest',
    async () => {
      const { db } = connection
      const owner = (await registered()).principal
      const account = (await registered()).principal
      const temporary = await guest()
      const visitor = temporary.principal
      const { workspace } = await createWorkspaceWithOwner(db, {
        idempotencyKey: crypto.randomUUID(),
        name: 'Shared',
        owner,
      })
      await addWorkspaceMembership(db, workspace.id, visitor, 'member')
      const channel = await createGroupChannel(db, workspace.id, owner, {
        idempotencyKey: crypto.randomUUID(),
        title: 'Quarantined',
      })
      await setChannelParticipants(
        db,
        workspace.id,
        channel.id,
        owner,
        [owner, visitor],
        channel.version
      )
      await quarantineUser(workspace.id, channel.id, visitor.userId)

      await claimTemporaryUserSessionForUser(db, {
        credentialDigest: temporary.credentialDigest,
        target: account,
      })

      expect(await getWorkspaceForUser(db, workspace.id, account)).not.toBeNull()
      expect(await findAccountConversation(db, account, channel.id)).toBeNull()
      for (const table of [channelParticipants, groupAdmissions, groupAudienceGrants]) {
        const holders = await db
          .select({ userId: table.userId })
          .from(table)
          .where(eq(table.channelId, channel.id))
        expect(holders.map(({ userId }) => userId)).toContain(visitor.userId)
        expect(holders.map(({ userId }) => userId)).not.toContain(account.userId)
      }
    }
  )

  test('a first-time sign-in retains the guest personal workspace ID and custom settings', async () => {
    const temporary = await guest()
    const [home] = await ensureBootstrapWorkspaces(connection.db, temporary.principal)
    const renamed = await updateWorkspace(connection.db, home!.id, temporary.principal, {
      expectedVersion: home!.version,
      update: { name: 'Mine', accent: 'cyan' },
    })
    const principal = await claimTemporaryUserSession(connection.db, {
      credentialDigest: temporary.credentialDigest,
      identity: { provider: 'better-auth', subject: crypto.randomUUID() },
    })
    expect(principal).toEqual(temporary.principal)
    expect(await ensureBootstrapWorkspaces(connection.db, principal)).toEqual([renamed])
  })

  test('the database rejects a second personal root and pending/archive flags on the root', async () => {
    const { principal } = await guest()
    const [home] = await ensureBootstrapWorkspaces(connection.db, principal)
    const additional = (
      await createWorkspaceWithOwner(connection.db, {
        owner: principal,
        idempotencyKey: crypto.randomUUID(),
        name: 'Additional',
      })
    ).workspace
    await expect(
      connection.db
        .update(workspaces)
        .set({ isPersonal: true })
        .where(eq(workspaces.id, additional.id))
        .execute()
        .catch((error) => {
          throw error.cause ?? error
        })
    ).rejects.toThrow('workspaces_personal_owner_unique')
    await expect(
      connection.db
        .update(workspaces)
        .set({ deletedAt: new Date() })
        .where(eq(workspaces.id, home!.id))
        .execute()
        .catch((error) => {
          throw error.cause ?? error
        })
    ).rejects.toThrow('workspaces_personal_active')
    await expect(
      connection.db
        .update(workspaces)
        .set({ deletionRequestedAt: new Date() })
        .where(eq(workspaces.id, home!.id))
        .execute()
        .catch((error) => {
          throw error.cause ?? error
        })
    ).rejects.toThrow('workspaces_personal_active')
    expect(
      (await listWorkspacesForUser(connection.db, principal)).filter(
        (workspace) => workspace.isPersonal
      )
    ).toHaveLength(1)
  })
})
