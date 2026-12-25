// A message keeps its sender's name through every edit, so only that sender may change its words.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { createDatabase, type DatabaseConnection } from '../../src/connection'
import {
  createMessage,
  editMessage,
  getMessageForUser,
  provisionPrimaryProjectChannel,
} from '../../src/conversations'
import { createUserWithAuthIdentity } from '../../src/identity'
import { createProject } from '../../src/projects'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL

describe.skipIf(!connectionUrl)('who may edit a message', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  test('an admin or the owner cannot rewrite what someone else, or the product, said', async () => {
    const db = connection.db
    const person = (label: string) =>
      createUserWithAuthIdentity(db, {
        identity: { provider: 'better-auth', subject: `mea-${crypto.randomUUID()}` },
        profile: { displayName: label },
      })
    const [owner, admin] = [await person('Owner'), await person('Admin')]
    const { workspace } = await createWorkspaceWithOwner(db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Edits',
      owner,
    })
    await addWorkspaceMembership(db, workspace.id, admin, 'admin')
    const project = await createProject(db, workspace.id, owner, {
      iconKey: 'engineering',
      name: 'Edits',
    })
    const channel = await provisionPrimaryProjectChannel(db, workspace.id, project.id, owner)
    const post = (sender: typeof owner | { kind: 'system'; systemId: string }, by = owner) =>
      createMessage(db, workspace.id, channel.id, by, {
        ...sealedBody('the original words'),
        idempotencyKey: crypto.randomUUID(),
        sender,
      })
    const edit = (message: { id: string; version: number }, by: typeof owner) =>
      editMessage(
        db,
        workspace.id,
        message.id,
        by,
        { bodySealed: sealedBody('other words', 'body', message.id).bodySealed },
        message.version
      )

    const ofAdmin = await post(admin, admin)
    const ofOwner = await post(owner)
    const ofProduct = await post({ kind: 'system', systemId: 'agent-hq' })
    await expect(edit(ofOwner, admin)).rejects.toThrow('Message unavailable')
    await expect(edit(ofAdmin, owner)).rejects.toThrow('Message unavailable')
    await expect(edit(ofProduct, owner)).rejects.toThrow('Message unavailable')
    for (const message of [ofAdmin, ofOwner, ofProduct])
      expect(await getMessageForUser(db, workspace.id, message.id, owner)).toEqual(message)

    // Each still edits their own.
    expect(await edit(ofAdmin, admin)).toMatchObject({ sender: admin, version: 2 })
    expect(await edit(ofOwner, owner)).toMatchObject({ sender: owner, version: 2 })
  })
})
