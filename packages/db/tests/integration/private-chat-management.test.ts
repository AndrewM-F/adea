// A person's own chat with an agent is private to them. Another admin who knows its id must not be
// able to open it to the workspace, rename it or archive it.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { createAgent } from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import {
  archiveChannel,
  createDirectAgentChannel,
  createDirectAgentTopic,
  createMessage,
  getChannelForUser,
  listMessagesForUser,
  updateChannel,
} from '../../src/conversations'
import { createUserWithAuthIdentity } from '../../src/identity'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL

describe.skipIf(!connectionUrl)('managing a private chat with an agent', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  test.each(['default chat', 'new topic'] as const)(
    '%s: another admin cannot open, rename or archive it',
    async (kind) => {
      const db = connection.db
      const person = () =>
        createUserWithAuthIdentity(db, {
          identity: { provider: 'better-auth', subject: `pcm-${crypto.randomUUID()}` },
          profile: { displayName: 'Person' },
        })
      const [owner, admin] = [await person(), await person()]
      const { workspace } = await createWorkspaceWithOwner(db, {
        idempotencyKey: crypto.randomUUID(),
        name: 'Private chats',
        owner,
      })
      await addWorkspaceMembership(db, workspace.id, admin, 'admin')
      const agent = await createAgent(db, workspace.id, owner, {
        name: 'Agent',
        profileId: 'profile-1',
        profileVersion: '1',
      })
      const chat =
        kind === 'default chat'
          ? await createDirectAgentChannel(db, workspace.id, agent.id, owner)
          : await createDirectAgentTopic(db, workspace.id, agent.id, owner, {
              idempotencyKey: crypto.randomUUID(),
              title: 'Topic',
            })
      await createMessage(db, workspace.id, chat.id, owner, {
        ...sealedBody('between me and the agent'),
        idempotencyKey: crypto.randomUUID(),
        sender: owner,
      })
      const { version } = await getChannelForUser(db, workspace.id, chat.id, owner)
      const change = (input: Parameters<typeof updateChannel>[4], by = admin) =>
        updateChannel(db, workspace.id, chat.id, by, input, version)

      await expect(change({ visibility: 'workspace' })).rejects.toThrow('Channel unavailable')
      await expect(change({ title: 'Renamed' })).rejects.toThrow('Channel unavailable')
      await expect(archiveChannel(db, workspace.id, chat.id, admin, version)).rejects.toThrow(
        'Channel unavailable'
      )
      await expect(listMessagesForUser(db, workspace.id, chat.id, admin)).rejects.toThrow(
        'Channel unavailable'
      )
      // The person whose chat it is still manages it.
      expect(await change({ title: 'Renamed' }, owner)).toMatchObject({ title: 'Renamed' })
    }
  )
})
