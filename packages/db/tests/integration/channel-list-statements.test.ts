import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { createAgent } from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import {
  createDirectAgentTopic,
  createGroupChannel,
  createProjectChannel,
  listChannelsForUser,
} from '../../src/conversations'
import { createTemporaryUserSession } from '../../src/identity'
import { createProject } from '../../src/projects'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'

const connectionUrl = process.env.DATABASE_URL

describe.skipIf(!connectionUrl)('channel list statements', () => {
  let connection: DatabaseConnection
  const statements: string[] = []
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
    ;(connection.client.options as { debug?: unknown }).debug = (_: number, query: string) =>
      statements.push(query)
  })
  afterAll(async () => connection.close())

  async function workspaceWithChannels(perKind: number) {
    const user = () =>
      createTemporaryUserSession(connection.db, {
        credentialDigest: `channel-list-${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 60_000),
      })
    const owner = await user()
    const member = await user()
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `channel-list-${crypto.randomUUID()}`,
      name: 'Channel list',
      owner: owner.principal,
    })
    await addWorkspaceMembership(connection.db, workspace.id, member.principal, 'member')
    const project = await createProject(connection.db, workspace.id, owner.principal, {
      iconKey: 'box',
      name: 'Project',
    })
    const agent = await createAgent(connection.db, workspace.id, owner.principal, {
      name: 'Ada',
      profileId: 'engineer',
      profileVersion: '1',
    })
    for (let index = 0; index < perKind; index++) {
      await createProjectChannel(connection.db, workspace.id, project.id, owner.principal, {
        idempotencyKey: `project-channel-${index}`,
        title: `Project ${index}`,
      })
      await createDirectAgentTopic(connection.db, workspace.id, agent.id, owner.principal, {
        idempotencyKey: `topic-${index}`,
        title: `Topic ${index}`,
      })
      await createGroupChannel(connection.db, workspace.id, owner.principal, {
        idempotencyKey: `group-${index}`,
        title: `Group ${index}`,
      })
    }
    return { member, owner, workspace }
  }

  async function countedList(workspaceId: string, principal: { kind: 'user'; userId: string }) {
    statements.length = 0
    const channels = await listChannelsForUser(connection.db, workspaceId, principal)
    return { channels, statements: statements.length }
  }

  test('reads a fixed number of statements however many channels the workspace has', async () => {
    const small = await workspaceWithChannels(1)
    const large = await workspaceWithChannels(12)
    const smallOwner = await countedList(small.workspace.id, small.owner.principal)
    const largeOwner = await countedList(large.workspace.id, large.owner.principal)

    // Every topic and group the owner created is listed with its roster.
    expect(largeOwner.channels.filter((channel) => channel.kind === 'group')).toHaveLength(12)
    expect(largeOwner.channels.filter((channel) => channel.kind === 'direct_agent')).toHaveLength(
      12
    )
    for (const channel of largeOwner.channels.filter((entry) => entry.kind !== 'project'))
      expect(channel.participants).toContainEqual({
        kind: 'user',
        userId: large.owner.principal.userId,
      })
    expect(largeOwner.statements).toBe(smallOwner.statements)

    // A member sees the workspace channels only: no one else's topic and no group they never joined.
    const largeMember = await countedList(large.workspace.id, large.member.principal)
    expect(largeMember.channels.every((channel) => channel.kind === 'project')).toBe(true)
    expect(largeMember.statements).toBeLessThanOrEqual(largeOwner.statements)
  })
})
