import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'

import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createTemporaryUserSession } from '../../src/identity'
import {
  AgentNotDraftError,
  AgentRevisionConflictError,
  archiveAgent,
  assignAgentToProject,
  changeAgentProfile,
  createAgent,
  enableAgent,
  getAgentForUser,
  listAgentsForUser,
  updateAgentPresentation,
} from '../../src/agents'
import {
  createAgentModelProfile,
  listAgentModelProfiles,
  setAgentModelProfile,
} from '../../src/agent-model-profiles'
import { createProject } from '../../src/projects'
import {
  agents,
  channels,
  projects,
  temporaryUserSessions,
  users,
  workspaceMemberships,
  workspaceEvents,
  workspaces,
} from '../../src/schema'
import { createWorkspaceWithOwner } from '../../src/workspaces'
import { overlappingWrites } from '../fixtures/database-waits'

const connectionUrl = process.env.DATABASE_URL

describe.skipIf(!connectionUrl)('persistent Agent identity', () => {
  let connection: DatabaseConnection

  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  test('counts every Agent that runs with a model profile, the lead included', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `profile-owner-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: 'model-profiles',
      name: 'Adea',
      owner: owner.principal,
    })
    const model = { connectionRef: 'conn_1', providerModel: 'model-a', thinkingLevel: null }
    await createAgentModelProfile(connection.db, workspace.id, owner.principal, {
      name: 'Unused',
      ...model,
    })
    const profiles = await createAgentModelProfile(connection.db, workspace.id, owner.principal, {
      name: 'Fast',
      ...model,
    })
    const fast = profiles.find((profile) => profile.name === 'Fast')!
    const members = []
    for (const name of ['Octy', 'Ada', 'Retired'])
      members.push(
        await createAgent(connection.db, workspace.id, owner.principal, {
          name,
          profileId: 'software-engineer',
          profileVersion: '1.0.0',
          roleSummary: null,
        })
      )
    for (const agent of members)
      await setAgentModelProfile(connection.db, workspace.id, agent.id, owner.principal, fast.id)
    await archiveAgent(connection.db, workspace.id, members[2]!.id, owner.principal)
    const counted = await listAgentModelProfiles(connection.db, workspace.id, owner.principal)
    expect(counted.map(({ name, agentCount }) => [name, agentCount])).toEqual([
      ['Fast', 2],
      ['Unused', 0],
    ])
  })

  test('preserves identity while project, presentation, and explicit profile version change', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `agent-owner-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const outsider = await createTemporaryUserSession(connection.db, {
      credentialDigest: `agent-outsider-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: 'agents',
      name: 'Adea',
      owner: owner.principal,
    })
    const project = await createProject(connection.db, workspace.id, owner.principal, {
      iconKey: 'engineering',
      name: 'Engineering',
    })
    const created = await createAgent(connection.db, workspace.id, owner.principal, {
      name: 'Ada',
      profileId: 'software-engineer',
      profileVersion: '1.0.0',
      roleSummary: 'Builds reliable systems',
    })

    expect(created.lifecycleState).toBe('active')
    expect(created.profile).toEqual({
      id: 'software-engineer',
      state: 'available',
      revision: 0,
      version: '1.0.0',
    })
    expect(
      await getAgentForUser(connection.db, workspace.id, created.id, outsider.principal)
    ).toBeNull()

    const assigned = await assignAgentToProject(
      connection.db,
      workspace.id,
      created.id,
      owner.principal,
      { expectedRevision: 0, projectId: project.id }
    )
    const customized = await updateAgentPresentation(
      connection.db,
      workspace.id,
      created.id,
      owner.principal,
      {
        expectedRevision: assigned.revision ?? 0,
        avatarRef: 'avatar:ada',
        characterRef: 'character:75',
        name: 'Ada Lovelace',
        presentationMetadata: { accent: 'violet' },
        roleSummary: 'Principal systems engineer',
      }
    )
    const changed = await changeAgentProfile(
      connection.db,
      workspace.id,
      created.id,
      owner.principal,
      {
        expectedRevision: 0,
        profileId: 'software-engineer',
        profileState: 'deprecated',
        profileVersion: '1.1.0',
      }
    )
    expect(assigned.id).toBe(created.id)
    expect(customized.id).toBe(created.id)
    expect(changed).toMatchObject({ id: created.id, projectId: project.id })
    expect(changed.profile).toEqual({
      id: 'software-engineer',
      state: 'deprecated',
      revision: 1,
      version: '1.1.0',
    })
    expect(await listAgentsForUser(connection.db, workspace.id, owner.principal)).toEqual([changed])

    await connection.db.insert(workspaceMemberships).values({
      workspaceId: workspace.id,
      userId: outsider.principal.userId,
      role: 'member',
    })
    await expect(
      changeAgentProfile(connection.db, workspace.id, created.id, outsider.principal, {
        expectedRevision: 1,
        profileId: 'software-engineer',
        profileVersion: '9.0.0',
      })
    ).rejects.toThrow('Agent unavailable')
    const rollback = await changeAgentProfile(
      connection.db,
      workspace.id,
      created.id,
      owner.principal,
      {
        expectedRevision: 1,
        profileId: 'software-engineer',
        profileVersion: '1.0.0',
      }
    )
    expect(rollback.profile).toMatchObject({ version: '1.0.0', revision: 2 })
    const race = await Promise.allSettled(
      ['1.2.0', '1.3.0'].map((profileVersion) =>
        changeAgentProfile(connection.db, workspace.id, created.id, owner.principal, {
          expectedRevision: 2,
          profileId: 'software-engineer',
          profileVersion,
        })
      )
    )
    expect(race.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(race.filter((result) => result.status === 'rejected')).toHaveLength(1)
    const winner = race.find((result) => result.status === 'fulfilled')!
    if (winner.status !== 'fulfilled') throw new Error('No successful profile edit')
    expect(winner.value.profile.revision).toBe(3)
    // A failed row constraint rolls back both reference and revision/event effects.
    await expect(
      changeAgentProfile(connection.db, workspace.id, created.id, owner.principal, {
        expectedRevision: 3,
        profileId: 'software-engineer',
        profileVersion: '',
      })
    ).rejects.toThrow()
    expect(
      (await getAgentForUser(connection.db, workspace.id, created.id, owner.principal))?.profile
    ).toEqual(winner.value.profile)
    const audit = await connection.db
      .select({ payload: workspaceEvents.payload, schemaVersion: workspaceEvents.schemaVersion })
      .from(workspaceEvents)
      .where(
        and(
          eq(workspaceEvents.workspaceId, workspace.id),
          eq(workspaceEvents.eventType, 'agent.profile_changed')
        )
      )
      .orderBy(workspaceEvents.workspaceSequence)
    expect(audit).toHaveLength(3)
    expect(audit[0]).toMatchObject({
      schemaVersion: 2,
      payload: {
        actorUserId: owner.principal.userId,
        agentId: created.id,
        previousProfileVersion: '1.0.0',
        profileVersion: '1.1.0',
        profileRevision: 1,
      },
    })
    expect(audit[1]?.payload).toMatchObject({
      previousProfileVersion: '1.1.0',
      profileVersion: '1.0.0',
      profileRevision: 2,
    })
    expect(audit[2]?.payload).toMatchObject({
      previousProfileVersion: '1.0.0',
      profileVersion: winner.value.profile.version,
      profileRevision: 3,
    })

    await archiveAgent(connection.db, workspace.id, created.id, owner.principal)
    expect(await listAgentsForUser(connection.db, workspace.id, owner.principal)).toEqual([])

    await connection.db.delete(agents).where(eq(agents.workspaceId, workspace.id))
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

  test('rejects assigning an Agent to a Project from another workspace', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `agent-project-scope-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const a = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: 'agent-a',
      name: 'A',
      owner: owner.principal,
    })
    const b = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: 'agent-b',
      name: 'B',
      owner: owner.principal,
    })
    const agent = await createAgent(connection.db, a.workspace.id, owner.principal, {
      name: 'Scoped',
      profileId: 'general',
      profileVersion: '1',
    })
    const otherProject = await createProject(connection.db, b.workspace.id, owner.principal, {
      iconKey: 'general',
      name: 'Other',
    })

    await expect(
      assignAgentToProject(connection.db, a.workspace.id, agent.id, owner.principal, {
        expectedRevision: 0,
        projectId: otherProject.id,
      })
    ).rejects.toThrow('Project unavailable')

    await connection.db.delete(agents).where(eq(agents.workspaceId, a.workspace.id))
    for (const workspaceId of [a.workspace.id, b.workspace.id])
      await connection.db.delete(channels).where(eq(channels.workspaceId, workspaceId))
    await connection.db.delete(projects).where(eq(projects.workspaceId, b.workspace.id))
    for (const workspaceId of [a.workspace.id, b.workspace.id]) {
      await connection.db
        .delete(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, workspaceId))
      await connection.db.delete(workspaces).where(eq(workspaces.id, workspaceId))
    }
    await connection.db
      .delete(temporaryUserSessions)
      .where(eq(temporaryUserSessions.userId, owner.principal.userId))
    await connection.db.delete(users).where(eq(users.id, owner.principal.userId))
  })

  test('an imported setup becomes a draft: made once per key, listed only when asked, off until enabled (adea#443)', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `agent-draft-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const a = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: 'draft-a',
      name: 'A',
      owner: owner.principal,
    })
    const b = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: 'draft-b',
      name: 'B',
      owner: owner.principal,
    })
    const input = {
      name: 'Imported',
      profileId: 'general',
      profileVersion: '1',
      draft: true,
      creationKey: 'setup-1',
    }
    const draft = await createAgent(connection.db, a.workspace.id, owner.principal, input)
    expect(draft.lifecycleState).toBe('draft')
    // A repeated submit answers the same draft; the same key in another workspace is its own.
    const again = await createAgent(connection.db, a.workspace.id, owner.principal, input)
    expect(again.id).toBe(draft.id)
    // Also when the second submit arrives while the first is still saving.
    const submit = (database: DatabaseConnection['db']) =>
      createAgent(database, a.workspace.id, owner.principal, { ...input, creationKey: 'setup-2' })
    const [first, second] = await overlappingWrites(connection.db, submit, submit)
    expect(second).toEqual({ status: 'fulfilled', value: first })
    const elsewhere = await createAgent(connection.db, b.workspace.id, owner.principal, input)
    expect(elsewhere.id).not.toBe(draft.id)
    const rows = await connection.db
      .select()
      .from(agents)
      .where(eq(agents.workspaceId, a.workspace.id))
    expect(rows.filter((row) => row.name === 'Imported')).toHaveLength(2)

    // Nothing that acts on active agents sees a draft; the roster asks for drafts by name.
    const active = await listAgentsForUser(connection.db, a.workspace.id, owner.principal)
    expect(active.map((agent) => agent.id)).not.toContain(draft.id)
    const roster = await listAgentsForUser(connection.db, a.workspace.id, owner.principal, {
      includeDrafts: true,
    })
    expect(roster.map((agent) => agent.id)).toContain(draft.id)

    // Customize edits a draft before it is enabled, as it edits an Agent that is on.
    const renamed = await updateAgentPresentation(
      connection.db,
      a.workspace.id,
      draft.id,
      owner.principal,
      { expectedRevision: draft.revision!, name: 'Reviewed', roleSummary: 'Finds sources' }
    )
    expect(renamed).toMatchObject({ lifecycleState: 'draft', name: 'Reviewed' })
    const project = await createProject(connection.db, a.workspace.id, owner.principal, {
      iconKey: 'general',
      name: 'Research',
    })
    const placed = await assignAgentToProject(
      connection.db,
      a.workspace.id,
      draft.id,
      owner.principal,
      { expectedRevision: renamed.revision!, projectId: project.id }
    )
    expect(placed).toMatchObject({ lifecycleState: 'draft', projectId: project.id })
    const reviewed = await changeAgentProfile(
      connection.db,
      a.workspace.id,
      draft.id,
      owner.principal,
      { expectedRevision: draft.profile.revision!, profileId: 'general', profileVersion: '2' }
    )
    expect(reviewed).toMatchObject({ lifecycleState: 'draft', profile: { version: '2' } })

    await expect(
      enableAgent(connection.db, a.workspace.id, draft.id, owner.principal, draft.revision)
    ).rejects.toBeInstanceOf(AgentRevisionConflictError)
    const enabled = await enableAgent(
      connection.db,
      a.workspace.id,
      draft.id,
      owner.principal,
      reviewed.revision
    )
    expect(enabled.lifecycleState).toBe('active')
    // Enabling again answers the agent as it is.
    const repeat = await enableAgent(
      connection.db,
      a.workspace.id,
      draft.id,
      owner.principal,
      draft.revision
    )
    expect(repeat.lifecycleState).toBe('active')
    const [event] = await connection.db
      .select()
      .from(workspaceEvents)
      .where(
        and(
          eq(workspaceEvents.workspaceId, a.workspace.id),
          eq(workspaceEvents.eventType, 'agent.enabled')
        )
      )
    expect(event).toBeDefined()

    // Discarding a draft archives it; an archived agent cannot be enabled.
    await archiveAgent(connection.db, b.workspace.id, elsewhere.id, owner.principal)
    await expect(
      enableAgent(
        connection.db,
        b.workspace.id,
        elsewhere.id,
        owner.principal,
        elsewhere.revision + 1
      )
    ).rejects.toBeInstanceOf(AgentNotDraftError)

    for (const workspaceId of [a.workspace.id, b.workspace.id]) {
      await connection.db.delete(agents).where(eq(agents.workspaceId, workspaceId))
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
  })
})
