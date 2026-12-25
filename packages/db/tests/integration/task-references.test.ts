import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { ensureWorkspaceLead } from '../../src/agents'
import { createArtifact } from '../../src/artifacts'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createDirectAgentTopic, createMessage } from '../../src/conversations'
import { createTemporaryUserSession } from '../../src/identity'
import { createProject } from '../../src/projects'
import { setProjectVisibility } from '../../src/project-sharing'
import {
  createTask,
  setTaskArtifactReferences,
  setTaskConversationReferences,
  setTaskDependencies,
  updateTask,
} from '../../src/tasks'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL
const write = (expectedVersion?: number) => ({
  expectedVersion,
  idempotencyKey: crypto.randomUUID(),
  requestId: crypto.randomUUID(),
})

describe.skipIf(!connectionUrl)('what a task may refer to', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  /** An owner's private conversation, members-only project and its task and artifact. */
  async function fixture() {
    const person = async () =>
      (
        await createTemporaryUserSession(connection.db, {
          credentialDigest: `task-references-${crypto.randomUUID()}`,
          expiresAt: new Date(Date.now() + 60_000),
        })
      ).principal
    const owner = await person()
    const other = await person()
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'References',
      owner,
    })
    await addWorkspaceMembership(connection.db, workspace.id, other, 'member')
    const lead = await ensureWorkspaceLead(connection.db, workspace.id, owner)
    const channel = await createDirectAgentTopic(connection.db, workspace.id, lead.id, owner, {
      idempotencyKey: crypto.randomUUID(),
      title: 'Private chat',
    })
    const message = await createMessage(connection.db, workspace.id, channel.id, owner, {
      ...sealedBody('Between us'),
      idempotencyKey: crypto.randomUUID(),
      sender: owner,
    })
    const project = await createProject(connection.db, workspace.id, owner, {
      iconKey: 'research',
      name: 'Hidden project',
    })
    await setProjectVisibility(connection.db, workspace.id, project.id, owner, 'members')
    const task = await createTask(
      connection.db,
      workspace.id,
      owner,
      { objective: 'Hidden', projectId: project.id, title: 'Hidden' },
      write()
    )
    const artifact = await createArtifact(connection.db, workspace.id, owner, {
      checksumSha256: 'e'.repeat(64),
      filename: 'hidden.md',
      location: { reference: `task/${crypto.randomUUID()}`, type: 'object_store' },
      mediaType: 'text/markdown',
      sizeBytes: 1,
      sourceArtifactRef: `hidden:${crypto.randomUUID()}`,
      sourcePrincipal: owner,
      taskId: task.id,
    })
    return { artifact, channel, message, other, owner, project, task, workspaceId: workspace.id }
  }

  test('a new task cannot name a conversation, project, task or file its creator cannot see', async () => {
    const f = await fixture()
    const create = (principal: typeof f.owner, refs: object) =>
      createTask(
        connection.db,
        f.workspaceId,
        principal,
        { objective: 'Refer', title: 'Refer', ...refs },
        write()
      )
    const hidden: readonly (readonly [object, string])[] = [
      [{ conversation: { channelId: f.channel.id } }, 'Channel unavailable'],
      [{ conversation: { messageId: f.message.id } }, 'Message unavailable'],
      [{ projectId: f.project.id }, 'Project unavailable'],
      [{ dependencyIds: [f.task.id] }, 'Task dependency unavailable'],
      [{ artifactRefs: [f.artifact.id] }, 'Task Artifact unavailable'],
    ]
    for (const [refs, refusal] of hidden) {
      await expect(create(f.other, refs)).rejects.toThrow(refusal)
      expect((await create(f.owner, refs)).version).toBe(1)
    }
    // A message alone names its conversation, as an edit records it.
    expect(
      (await create(f.owner, { conversation: { messageId: f.message.id } })).conversation
    ).toEqual({ channelId: f.channel.id, messageId: f.message.id })
    // Nor one of another workspace.
    const elsewhere = await fixture()
    await expect(
      create(f.owner, { conversation: { channelId: elsewhere.channel.id } })
    ).rejects.toThrow('Channel unavailable')
  })

  test('an edit cannot add one either, and keeps what the task already had', async () => {
    const f = await fixture()
    const mine = await createTask(
      connection.db,
      f.workspaceId,
      f.other,
      { objective: 'Mine', title: 'Mine' },
      write()
    )
    await expect(
      setTaskConversationReferences(
        connection.db,
        f.workspaceId,
        mine.id,
        f.other,
        { channelId: f.channel.id },
        write(1)
      )
    ).rejects.toThrow('Channel unavailable')
    await expect(
      setTaskArtifactReferences(
        connection.db,
        f.workspaceId,
        mine.id,
        f.other,
        [f.artifact.id],
        write(1)
      )
    ).rejects.toThrow('Task Artifact unavailable')
    await expect(
      setTaskDependencies(connection.db, f.workspaceId, mine.id, f.other, [f.task.id], write(1))
    ).rejects.toThrow('Task dependency unavailable')

    // The owner links them; the other person's later edits do not lose or refuse them.
    await setTaskDependencies(connection.db, f.workspaceId, mine.id, f.owner, [f.task.id], write(1))
    await setTaskArtifactReferences(
      connection.db,
      f.workspaceId,
      mine.id,
      f.owner,
      [f.artifact.id],
      write(2)
    )
    const second = await createTask(
      connection.db,
      f.workspaceId,
      f.other,
      { objective: 'Second', title: 'Second' },
      write()
    )
    const linked = await setTaskDependencies(
      connection.db,
      f.workspaceId,
      mine.id,
      f.other,
      [f.task.id, second.id],
      write(3)
    )
    expect(linked.dependencyIds).toHaveLength(2)
    const kept = await setTaskArtifactReferences(
      connection.db,
      f.workspaceId,
      mine.id,
      f.other,
      [f.artifact.id],
      write(4)
    )
    expect(kept.artifactRefs).toEqual([f.artifact.id])
    await updateTask(
      connection.db,
      f.workspaceId,
      mine.id,
      f.other,
      { title: 'Mine too' },
      write(5)
    )
  })
})
