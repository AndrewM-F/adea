// A member who may write in a conversation may take back their own words, not somebody else's.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { createDatabase, type DatabaseConnection } from '../../src/connection'
import {
  createMessage,
  deleteMessage,
  getMessageForUser,
  provisionPrimaryProjectChannel,
} from '../../src/conversations'
import { createUserWithAuthIdentity } from '../../src/identity'
import { setProjectMember, setProjectVisibility } from '../../src/project-sharing'
import { createProject } from '../../src/projects'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL

describe.skipIf(!connectionUrl)('who may delete a message', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  test('a project editor deletes their own message, never another person’s; an admin may', async () => {
    const db = connection.db
    const person = (label: string) =>
      createUserWithAuthIdentity(db, {
        identity: { provider: 'better-auth', subject: `mda-${crypto.randomUUID()}` },
        profile: { displayName: label },
      })
    const [owner, admin, editor, colleague] = await Promise.all(
      ['Owner', 'Admin', 'Editor', 'Colleague'].map(person)
    )
    const { workspace } = await createWorkspaceWithOwner(db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Deletes',
      owner: owner!,
    })
    await addWorkspaceMembership(db, workspace.id, admin!, 'admin')
    await addWorkspaceMembership(db, workspace.id, editor!, 'member')
    await addWorkspaceMembership(db, workspace.id, colleague!, 'member')
    const project = await createProject(db, workspace.id, owner!, {
      iconKey: 'engineering',
      name: 'Members only',
    })
    const channel = await provisionPrimaryProjectChannel(db, workspace.id, project.id, owner!)
    await setProjectVisibility(db, workspace.id, project.id, owner!, 'members')
    for (const member of [editor!, colleague!])
      await setProjectMember(db, workspace.id, project.id, owner!, {
        role: 'editor',
        userId: member.userId,
      })
    const post = (sender: NonNullable<typeof owner>) =>
      createMessage(db, workspace.id, channel.id, sender, {
        ...sealedBody('the original words'),
        idempotencyKey: crypto.randomUUID(),
        sender,
      })
    const remove = (message: { id: string; version: number }, by: NonNullable<typeof owner>) =>
      deleteMessage(db, workspace.id, message.id, by, message.version)

    const ofColleague = await post(colleague!)
    const ofOwner = await post(owner!)
    await expect(remove(ofColleague, editor!)).rejects.toThrow('Message unavailable')
    await expect(remove(ofOwner, editor!)).rejects.toThrow('Message unavailable')
    for (const message of [ofColleague, ofOwner])
      expect(await getMessageForUser(db, workspace.id, message.id, owner!)).toEqual(message)

    const own = await post(editor!)
    expect((await remove(own, editor!)).deletedAt).toBeTruthy()
    // Whoever runs the workspace still moderates it.
    expect((await remove(ofColleague, admin!)).deletedAt).toBeTruthy()
  })
})
