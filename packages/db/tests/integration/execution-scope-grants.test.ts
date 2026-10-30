import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { readCurrentExecutionScopeGrant } from '../../src/execution-scope-grants'
import { createTemporaryUserSession } from '../../src/identity'
import { archiveProject, createProject } from '../../src/projects'
import { projects, workspaces } from '../../src/schema'
import { archiveWorkspace, createWorkspaceWithOwner } from '../../src/workspaces'

// The Adea side of the hosted Control Plane's CurrentExecutionScopeAuthority: current membership,
// runtime.invoke and project visibility for one Control Plane scope, read fresh on every call.
const databaseUrl = process.env.DATABASE_URL
describe.skipIf(!databaseUrl)('current execution scope grant', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(databaseUrl!)
  })
  afterAll(() => connection.close())

  const user = () =>
    createTemporaryUserSession(connection.db, {
      credentialDigest: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    })
  async function fixture() {
    const owner = await user()
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      name: 'Scope grant fixture',
      owner: owner.principal,
      idempotencyKey: crypto.randomUUID(),
    })
    const [mapped] = await connection.db
      .select({ id: workspaces.controlPlaneWorkspaceId })
      .from(workspaces)
      .where(eq(workspaces.id, workspace.id))
    return { owner, workspace, controlPlaneWorkspaceId: mapped!.id }
  }

  test('a member with runtime.invoke is current; a non-member is not; the CP service is vouched for', async () => {
    const f = await fixture()
    const outsider = await user()
    expect(
      await readCurrentExecutionScopeGrant(connection.db, {
        controlPlaneWorkspaceId: f.controlPlaneWorkspaceId,
        callerUserId: f.owner.principal.userId,
      })
    ).toEqual({ principalActive: true, grantActive: true })
    expect(
      await readCurrentExecutionScopeGrant(connection.db, {
        controlPlaneWorkspaceId: f.controlPlaneWorkspaceId,
        callerUserId: outsider.principal.userId,
      })
    ).toEqual({ principalActive: false, grantActive: false })
    expect(
      await readCurrentExecutionScopeGrant(connection.db, {
        controlPlaneWorkspaceId: f.controlPlaneWorkspaceId,
        callerUserId: null,
      })
    ).toEqual({ principalActive: true, grantActive: true })
  })

  test('a live project reports its owning workspace; an archived one never grants', async () => {
    const f = await fixture()
    const project = await createProject(connection.db, f.workspace.id, f.owner.principal, {
      name: 'Scoped project',
      iconKey: 'folder',
    })
    const [mapped] = await connection.db
      .select({ id: projects.controlPlaneProjectId })
      .from(projects)
      .where(eq(projects.id, project.id))
    const read = () =>
      readCurrentExecutionScopeGrant(connection.db, {
        controlPlaneWorkspaceId: f.controlPlaneWorkspaceId,
        controlPlaneProjectId: mapped!.id,
        callerUserId: f.owner.principal.userId,
      })
    expect(await read()).toEqual({
      principalActive: true,
      grantActive: true,
      projectWorkspaceId: f.controlPlaneWorkspaceId,
    })
    await archiveProject(connection.db, f.workspace.id, project.id, f.owner.principal)
    const archived = await read()
    expect(archived === null || archived.grantActive === false).toBe(true)
  })

  test('another workspace project, unknown or malformed scope ids, and an archived workspace have no answer', async () => {
    const f = await fixture()
    const other = await fixture()
    const project = await createProject(connection.db, other.workspace.id, other.owner.principal, {
      name: 'Foreign project',
      iconKey: 'folder',
    })
    const [foreign] = await connection.db
      .select({ id: projects.controlPlaneProjectId })
      .from(projects)
      .where(eq(projects.id, project.id))
    for (const input of [
      { controlPlaneWorkspaceId: f.controlPlaneWorkspaceId, controlPlaneProjectId: foreign!.id },
      { controlPlaneWorkspaceId: 'wsp_00000000000000000000000000' },
      { controlPlaneWorkspaceId: f.workspace.id },
      { controlPlaneWorkspaceId: f.controlPlaneWorkspaceId, controlPlaneProjectId: 'nope' },
    ])
      expect(
        await readCurrentExecutionScopeGrant(connection.db, {
          ...input,
          callerUserId: f.owner.principal.userId,
        })
      ).toBeNull()
    await archiveWorkspace(connection.db, f.workspace.id, f.owner.principal)
    expect(
      await readCurrentExecutionScopeGrant(connection.db, {
        controlPlaneWorkspaceId: f.controlPlaneWorkspaceId,
        callerUserId: null,
      })
    ).toBeNull()
  })
})
