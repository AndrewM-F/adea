// An agent of a members-only project is as hidden as the project (ADR 0012): the workspace's own
// list, lookup and search must not name it to a member who is not on the project.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { createAgent, getAgentForUser, listAgentsForUser } from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createUserWithAuthIdentity } from '../../src/identity'
import {
  removeProjectMember,
  setProjectMember,
  setProjectVisibility,
} from '../../src/project-sharing'
import { createProject } from '../../src/projects'
import { searchWorkspaceForUser } from '../../src/search'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'

const connectionUrl = process.env.DATABASE_URL

describe.skipIf(!connectionUrl)('agents of a members-only project', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  test('are listed, found and searched only by the people who can see the project', async () => {
    const db = connection.db
    const person = () =>
      createUserWithAuthIdentity(db, {
        identity: { provider: 'better-auth', subject: `hpa-${crypto.randomUUID()}` },
        profile: { displayName: 'Person' },
      })
    const [owner, admin, member] = [await person(), await person(), await person()]
    const { workspace } = await createWorkspaceWithOwner(db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Hidden project agents',
      owner,
    })
    await addWorkspaceMembership(db, workspace.id, admin, 'admin')
    await addWorkspaceMembership(db, workspace.id, member, 'member')
    const project = async (name: string) =>
      createProject(db, workspace.id, owner, { iconKey: 'folder', name })
    const [open, secret] = [await project('Open'), await project('Secret')]
    const agent = (name: string, projectId?: string) =>
      createAgent(db, workspace.id, owner, {
        name: `Quokka ${name}`,
        profileId: 'profile-1',
        profileVersion: '1',
        ...(projectId ? { projectId } : {}),
      })
    await agent('free')
    await agent('open', open.id)
    const hidden = await agent('secret', secret.id)
    await setProjectVisibility(db, workspace.id, secret.id, owner, 'members')

    const seenBy = async (principal: typeof owner) => {
      const listed = (await listAgentsForUser(db, workspace.id, principal))
        .map((entry) => entry.name)
        .filter((name) => name.startsWith('Quokka'))
      const found = (await searchWorkspaceForUser(db, workspace.id, principal, 'quokka')).results
        .filter((entry) => entry.kind === 'agent')
        .map((entry) => entry.label)
      const direct = await getAgentForUser(db, workspace.id, hidden.id, principal)
      expect(found).toEqual(listed)
      expect(direct !== null).toBe(listed.includes('Quokka secret'))
      return listed
    }
    const all = ['Quokka free', 'Quokka open', 'Quokka secret']

    expect(await seenBy(member)).toEqual(['Quokka free', 'Quokka open'])
    expect(await seenBy(admin)).toEqual(all)

    await setProjectMember(db, workspace.id, secret.id, owner, {
      role: 'viewer',
      userId: member.userId,
    })
    expect(await seenBy(member)).toEqual(all)

    await removeProjectMember(db, workspace.id, secret.id, owner, member.userId)
    expect(await seenBy(member)).toEqual(['Quokka free', 'Quokka open'])
  })
})
