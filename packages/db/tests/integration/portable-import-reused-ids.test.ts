// An export file somebody edited to name a new workspace while its records keep ids this
// destination already holds. The import is refused in words, and neither workspace changes.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createMessage, provisionPrimaryProjectChannel } from '../../src/conversations'
import { createTemporaryUserSession } from '../../src/identity'
import { exportPortableWorkspace, readCompletePortableContent } from '../../src/portable-export'
import { portableContentDigest } from '../../src/portable-export-content'
import { importPortableWorkspace } from '../../src/portable-import'
import { createProject } from '../../src/projects'
import { workspaces } from '../../src/schema'
import { createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL

describe.skipIf(!connectionUrl)('importing a file whose record ids are taken', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  test('is refused as an existing target and changes nothing', async () => {
    const db = connection.db
    const { principal: owner } = await createTemporaryUserSession(db, {
      credentialDigest: `import-ids-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 600_000),
    })
    const { workspace } = await createWorkspaceWithOwner(db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Source',
      owner,
    })
    const project = await createProject(db, workspace.id, owner, { iconKey: 'box', name: 'P' })
    const channel = await provisionPrimaryProjectChannel(db, workspace.id, project.id, owner)
    await createMessage(db, workspace.id, channel.id, owner, {
      ...sealedBody('kept'),
      idempotencyKey: crypto.randomUUID(),
      sender: owner,
    })
    const exported = await exportPortableWorkspace(db, {
      principal: owner,
      workspaceId: workspace.id,
    })
    const before = await readCompletePortableContent(db, workspace.id)

    const renamed = crypto.randomUUID()
    const content = {
      ...exported.content,
      workspace: { ...exported.content.workspace, workspaceId: renamed },
    }
    const bundle = {
      ...exported,
      content,
      contentDigest: { ...exported.contentDigest, value: portableContentDigest(content) },
    }
    const refused = await importPortableWorkspace(db, { bundle, importer: owner }).catch(
      (error: unknown) => error
    )
    expect(refused).toMatchObject({ code: 'target_exists' })

    expect(await readCompletePortableContent(db, workspace.id)).toEqual(before)
    expect(
      await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, renamed))
    ).toEqual([])
  })
})
