import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { formatSealedText, type SealedTextField } from '@adea-ai/types'
import { eq } from 'drizzle-orm'

import { createAgent } from '../../src/agents'
import { createArtifact, listArtifactsForUser } from '../../src/artifacts'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import {
  createDirectAgentTopic,
  createProjectChannel,
  updateChannel,
} from '../../src/conversations'
import { createGroupChannelFromSelection } from '../../src/group-grant-issuer'
import { createTemporaryUserSession } from '../../src/identity'
import { createProject } from '../../src/projects'
import { searchWorkspaceForUser } from '../../src/search'
import { tasks } from '../../src/schema'
import { createTask, queueTask, setTaskFollowUp, startTask, updateTask } from '../../src/tasks'
import { createWorkspaceWithOwner } from '../../src/workspaces'

const connectionUrl = process.env.DATABASE_URL

/** A seal of `words` as a device makes one: a retry of the same words is another ciphertext. */
const seal = (field: SealedTextField, recordId: string, words = 'aurora') =>
  formatSealedText({
    field,
    recordId,
    ckv: 1,
    nonce: Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString('base64url'),
    ciphertext: `${Buffer.from(words).toString('base64url')}AAAAAAAAAAAAAAAAAAAAAA`,
  })
const command = (idempotencyKey: string, expectedVersion?: number) => ({
  idempotencyKey,
  requestId: crypto.randomUUID(),
  ...(expectedVersion === undefined ? {} : { expectedVersion }),
})

describe.skipIf(!connectionUrl)('names sealed on the person’s devices', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  async function world() {
    const { principal } = await createTemporaryUserSession(connection.db, {
      credentialDigest: `sealed-names-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `sealed-names-${crypto.randomUUID()}`,
      name: 'Sealed HQ',
      owner: principal,
    })
    return { principal, workspaceId: workspace.id }
  }

  test('a task sealed again on a retry is the task made first', async () => {
    const { principal, workspaceId } = await world()
    const make = (key: string, objective?: string) => {
      const id = crypto.randomUUID()
      return createTask(
        connection.db,
        workspaceId,
        principal,
        { id, title: seal('task-title', id), objective: objective ?? seal('task-objective', id) },
        command(key)
      )
    }
    const first = await make('one')
    const again = await make('one')
    expect(again).toEqual(first)
    expect((await make('two')).id).not.toBe(first.id)
    // The same key with another request is still refused.
    await expect(make('one', 'readable')).rejects.toThrow()
    expect(
      await connection.db.select().from(tasks).where(eq(tasks.workspaceId, workspaceId))
    ).toHaveLength(2)
  })

  test('only a client that opens a sealed task starts it', async () => {
    const { principal, workspaceId } = await world()
    const id = crypto.randomUUID()
    const created = await createTask(
      connection.db,
      workspaceId,
      principal,
      { id, title: seal('task-title', id), objective: seal('task-objective', id) },
      command('create')
    )
    const queued = await queueTask(
      connection.db,
      workspaceId,
      id,
      principal,
      command('queue', created.version)
    )
    await expect(
      startTask(connection.db, workspaceId, id, principal, command('start', queued.version))
    ).rejects.toThrow('Task unavailable')
    const started = await startTask(connection.db, workspaceId, id, principal, {
      ...command('start', queued.version),
      readsSealedText: true,
    })
    expect(started.lifecycleState).toBe('in_progress')
    const title = seal('task-title', id, 'renamed')
    const renamed = await updateTask(
      connection.db,
      workspaceId,
      id,
      principal,
      { title },
      command('rename', started.version)
    )
    expect(renamed.title).toBe(title)
    const check = seal('task-follow-up', id)
    const scheduled = await setTaskFollowUp(
      connection.db,
      workspaceId,
      id,
      principal,
      {
        op: 'schedule',
        id: crypto.randomUUID(),
        title: check,
        dueAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      command('check', renamed.version)
    )
    expect(scheduled.followUps?.[0]?.title).toBe(check)
    // An older app edits the placeholder it was shown: that is not put over the person's words.
    await expect(
      updateTask(
        connection.db,
        workspaceId,
        id,
        principal,
        { title: 'Private task' },
        command('overwrite', scheduled.version)
      )
    ).rejects.toThrow('Task version conflict')
  })

  test('a sealed check of a readable task is asked only by a client that opens it', async () => {
    const { principal, workspaceId } = await world()
    const id = crypto.randomUUID()
    const followUpId = crypto.randomUUID()
    const created = await createTask(
      connection.db,
      workspaceId,
      principal,
      { id, title: 'Written before', objective: 'Written before' },
      command('create')
    )
    const scheduled = await setTaskFollowUp(
      connection.db,
      workspaceId,
      id,
      principal,
      {
        op: 'schedule',
        id: followUpId,
        title: seal('task-follow-up', id),
        dueAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      command('check', created.version)
    )
    await expect(
      setTaskFollowUp(
        connection.db,
        workspaceId,
        id,
        principal,
        { op: 'fire', followUpId: scheduled.followUps![0]!.id },
        command('fire', scheduled.version)
      )
    ).rejects.toThrow('Task unavailable')
  })

  test('conversations keep the id their title is sealed for, through a retry and a rename', async () => {
    const { principal, workspaceId } = await world()
    const project = await createProject(connection.db, workspaceId, principal, {
      iconKey: 'research',
      name: 'Lab',
    })
    const agent = await createAgent(connection.db, workspaceId, principal, {
      name: 'Scout',
      profileId: 'researcher',
      profileVersion: '1',
      roleSummary: 'Finds things',
    })
    const topic = () => {
      const channelId = crypto.randomUUID()
      return createDirectAgentTopic(connection.db, workspaceId, agent.id, principal, {
        channelId,
        idempotencyKey: 'topic',
        title: seal('channel-title', channelId),
      })
    }
    const first = await topic()
    expect(first.title).toContain(first.id)
    expect((await topic()).id).toBe(first.id)
    const inProject = () => {
      const channelId = crypto.randomUUID()
      return createProjectChannel(connection.db, workspaceId, project.id, principal, {
        channelId,
        idempotencyKey: 'project',
        title: seal('channel-title', channelId),
      })
    }
    const channel = await inProject()
    expect((await inProject()).title).toBe(channel.title)
    const groupId = crypto.randomUUID()
    const group = () =>
      createGroupChannelFromSelection(connection.db, workspaceId, principal, {
        channelId: groupId,
        idempotencyKey: 'group',
        now: new Date().toISOString(),
        selection: { agents: [], humans: [] },
        title: seal('channel-title', groupId),
      })
    const made = await group()
    expect((await group()).channel.title).toBe(made.channel.title)
    // A title sealed for another conversation, or for none, is refused.
    await expect(
      (async () =>
        createDirectAgentTopic(connection.db, workspaceId, agent.id, principal, {
          idempotencyKey: 'other',
          title: seal('channel-title', first.id),
        }))()
    ).rejects.toThrow('Invalid topic request')
    const title = seal('channel-title', first.id, 'renamed')
    const renamed = await updateChannel(
      connection.db,
      workspaceId,
      first.id,
      principal,
      { title },
      first.version
    )
    expect(renamed.title).toBe(title)
    await expect(
      updateChannel(
        connection.db,
        workspaceId,
        first.id,
        principal,
        { title: 'Private conversation' },
        renamed.version
      )
    ).rejects.toThrow('Channel version conflict')
  })

  test('an artifact keeps its sealed name and details, once', async () => {
    const { principal, workspaceId } = await world()
    const publish = () => {
      const id = crypto.randomUUID()
      return createArtifact(connection.db, workspaceId, principal, {
        id,
        checksumSha256: 'f'.repeat(64),
        filename: seal('artifact-name', id),
        location: { reference: 'octy-result/1', type: 'object_store' },
        mediaType: 'text/markdown',
        provenance: { kind: 'octy_result', details: seal('artifact-details', id) },
        sizeBytes: 0,
        sourceArtifactRef: 'octy-result:1',
        sourcePrincipal: principal,
      })
    }
    const first = await publish()
    expect((await publish()).id).toBe(first.id)
    const [listed] = await listArtifactsForUser(connection.db, workspaceId, principal)
    expect(listed?.filename).toBe(first.filename)
    expect(listed?.provenance?.['details']).toContain(first.id)
  })

  test('a search never matches the characters of a sealed name', async () => {
    const { principal, workspaceId } = await world()
    const id = crypto.randomUUID()
    await createTask(
      connection.db,
      workspaceId,
      principal,
      { id, title: seal('task-title', id), objective: 'Aurora telemetry' },
      command('half')
    )
    const find = async (query: string) =>
      (await searchWorkspaceForUser(connection.db, workspaceId, principal, query)).results
    for (const query of ['adea-sealed', 'task-title', id.slice(0, 8), 'AAAAAA'])
      expect(await find(query)).toEqual([])
    // A readable text beside it is still found, and the sealed title goes back to be opened.
    expect(await find('telemetry')).toMatchObject([{ id, secondary: 'Aurora telemetry' }])
  })
})
