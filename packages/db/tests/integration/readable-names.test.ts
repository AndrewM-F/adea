// Names stored before a workspace sealed them, sealed later by a member's device.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  formatSealedText,
  isSealedText,
  type ReadableNames,
  type ResealedNames,
  type SealedTextField,
  type UserPrincipalRef,
} from '@adea-ai/types'
import { eq, sql } from 'drizzle-orm'

import { createAgent } from '../../src/agents'
import { createArtifact } from '../../src/artifacts'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import {
  createDirectAgentTopic,
  createProjectChannel,
  provisionPrimaryProjectChannel,
  updateChannel,
} from '../../src/conversations'
import { createGroupChannelFromSelection } from '../../src/group-grant-issuer'
import { createTemporaryUserSession } from '../../src/identity'
import { setProjectMember, setProjectVisibility } from '../../src/project-sharing'
import { createProject } from '../../src/projects'
import { listReadableNames, resealNames } from '../../src/readable-names'
import { artifacts, channels, taskMutations, tasks, workspaceEvents } from '../../src/schema'
import { archiveTask, createTask, setTaskFollowUp, updateTask } from '../../src/tasks'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'

const connectionUrl = process.env.DATABASE_URL
const CANARY = 'canary'

const seal = (field: SealedTextField, recordId: string) =>
  formatSealedText({
    field,
    recordId,
    ckv: 1,
    nonce: Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString('base64url'),
    ciphertext: 'A'.repeat(40),
  })
const command = (expectedVersion?: number) => ({
  idempotencyKey: crypto.randomUUID(),
  requestId: crypto.randomUUID(),
  ...(expectedVersion === undefined ? {} : { expectedVersion }),
})

/** The rows without their names and what is derived from them. */
const plain = (rows: unknown) =>
  JSON.stringify(rows, (key, value) =>
    ['title', 'objective', 'followUps', 'filename', 'provenance', 'createPayloadHash'].includes(key)
      ? undefined
      : value
  )

/** What a device writes back for a record it read. */
const resealed = (record: ReadableNames): ResealedNames => {
  const { kind, id, version } = record
  if (kind === 'channel') return { kind, id, version, title: seal('channel-title', id) }
  if (kind === 'artifact')
    return {
      kind,
      id,
      version,
      ...(record.filename ? { filename: seal('artifact-name', id) } : {}),
      ...(record.details ? { details: seal('artifact-details', id) } : {}),
    }
  return {
    kind,
    id,
    version,
    ...(record.title ? { title: seal('task-title', id) } : {}),
    ...(record.objective ? { objective: seal('task-objective', id) } : {}),
    ...(record.followUps
      ? {
          followUps: record.followUps.map((entry) => ({
            id: entry.id,
            title: seal('task-follow-up', id),
          })),
        }
      : {}),
  }
}

describe.skipIf(!connectionUrl)('names from before a workspace sealed them', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  const person = async () =>
    (
      await createTemporaryUserSession(connection.db, {
        credentialDigest: `readable-${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 60_000),
      })
    ).principal

  async function world() {
    const owner = await person()
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `readable-${crypto.randomUUID()}`,
      name: 'Before HQ',
      owner,
    })
    return { owner, workspaceId: workspace.id }
  }
  const age = async (workspaceId: string) => {
    for (const table of ['channels', 'tasks', 'artifacts', 'task_mutations'])
      await connection.db.execute(
        sql`update app.${sql.identifier(table)} set created_at = created_at - interval '2 days', updated_at = updated_at - interval '2 days' where workspace_id = ${workspaceId}`
      )
  }
  const everything = async (workspaceId: string, principal: UserPrincipalRef) => {
    const found: ReadableNames[] = []
    for (let after: string | null = null; ;) {
      const page = await listReadableNames(connection.db, workspaceId, principal, after)
      found.push(...page.records)
      if (page.next === null) return found
      after = page.next
    }
  }
  const stored = async (workspaceId: string) =>
    JSON.stringify(
      await Promise.all(
        [channels, tasks, artifacts, taskMutations].map((table) =>
          connection.db.select().from(table).where(eq(table.workspaceId, workspaceId))
        )
      )
    )
  const topic = async (workspaceId: string, principal: UserPrincipalRef, title: string) => {
    const agent = await createAgent(connection.db, workspaceId, principal, {
      name: 'Scout',
      profileId: 'researcher',
      profileVersion: '1',
      roleSummary: 'Finds things',
    })
    return createDirectAgentTopic(connection.db, workspaceId, agent.id, principal, {
      idempotencyKey: crypto.randomUUID(),
      title,
    })
  }
  const artifact = (workspaceId: string, owner: UserPrincipalRef, ref: string) =>
    createArtifact(connection.db, workspaceId, owner, {
      checksumSha256: 'a'.repeat(64),
      filename: `${CANARY}-plan.pdf`,
      location: { reference: ref, type: 'object_store' },
      mediaType: 'application/pdf',
      provenance: {
        kind: 'octy_result',
        machineId: 'm1',
        summary: `${CANARY} summary`,
        url: `https://example.test/${CANARY}`,
      },
      sizeBytes: 1,
      sourceArtifactRef: ref,
      sourcePrincipal: owner,
    })

  test('every readable word goes, in the records and in the receipts, and nothing else moves', async () => {
    const { owner, workspaceId } = await world()
    const project = await createProject(connection.db, workspaceId, owner, {
      iconKey: 'research',
      name: 'Lab',
    })
    await provisionPrimaryProjectChannel(connection.db, workspaceId, project.id, owner)
    await createProjectChannel(connection.db, workspaceId, project.id, owner, {
      idempotencyKey: 'project',
      title: `${CANARY} project chat`,
    })
    await topic(workspaceId, owner, `${CANARY} chat`)
    await createGroupChannelFromSelection(connection.db, workspaceId, owner, {
      channelId: crypto.randomUUID(),
      idempotencyKey: 'group',
      now: new Date().toISOString(),
      selection: { agents: [], humans: [] },
      title: `${CANARY} group`,
    })
    const made = await createTask(
      connection.db,
      workspaceId,
      owner,
      { title: `${CANARY} first title`, objective: `${CANARY} objective` },
      command()
    )
    const renamed = await updateTask(
      connection.db,
      workspaceId,
      made.id,
      owner,
      { title: `${CANARY} title` },
      command(made.version)
    )
    const checked = await setTaskFollowUp(
      connection.db,
      workspaceId,
      made.id,
      owner,
      {
        op: 'schedule',
        id: crypto.randomUUID(),
        title: `${CANARY} check`,
        dueAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      command(renamed.version)
    )
    await archiveTask(connection.db, workspaceId, made.id, owner, command(checked.version))
    await artifact(workspaceId, owner, 'result-1')

    // Fresh records are left for the next round: their creation may still be retried.
    expect(await everything(workspaceId, owner)).toEqual([])
    await age(workspaceId)
    const rows = () =>
      Promise.all(
        [channels, tasks, artifacts].map((table) =>
          connection.db
            .select()
            .from(table)
            .where(eq(table.workspaceId, workspaceId))
            .orderBy(table.id)
        )
      )
    const before = plain(await rows())
    const events = () =>
      connection.db.$count(workspaceEvents, eq(workspaceEvents.workspaceId, workspaceId))
    const eventsBefore = await events()

    const found = await everything(workspaceId, owner)
    expect(found.map(({ kind }) => kind)).toEqual([
      'channel',
      'channel',
      'channel',
      'task',
      'artifact',
    ])
    expect(await resealNames(connection.db, workspaceId, owner, found.map(resealed))).toBe(5)

    expect(await stored(workspaceId)).not.toContain(CANARY)
    expect(await everything(workspaceId, owner)).toEqual([])
    // Versions, times, order and events stay: no other device sees a change.
    expect(plain(await rows())).toBe(before)
    expect(await events()).toBe(eventsBefore)
    const [result] = await connection.db
      .select()
      .from(artifacts)
      .where(eq(artifacts.workspaceId, workspaceId))
    expect(Object.keys(result!.provenance).toSorted()).toEqual(['details', 'kind', 'machineId'])
  })

  test('a rename after the read wins, and a second device finds nothing left to do', async () => {
    const { owner, workspaceId } = await world()
    const chat = await topic(workspaceId, owner, 'Before')
    await age(workspaceId)
    const [read] = await everything(workspaceId, owner)
    const title = seal('channel-title', chat.id)
    await updateChannel(connection.db, workspaceId, chat.id, owner, { title }, chat.version)
    expect(await resealNames(connection.db, workspaceId, owner, [resealed(read!)])).toBe(0)
    const [row] = await connection.db.select().from(channels).where(eq(channels.id, chat.id))
    expect(row!.title).toBe(title)

    const other = await topic(workspaceId, owner, 'Another')
    await age(workspaceId)
    const [again] = await everything(workspaceId, owner)
    const both = await Promise.all(
      [1, 2].map(() => resealNames(connection.db, workspaceId, owner, [resealed(again!)]))
    )
    expect(both.toSorted()).toEqual([0, 1])
    expect(again!.id).toBe(other.id)
  })

  test('readable, foreign or missing texts are refused whole', async () => {
    const { owner, workspaceId } = await world()
    await createTask(
      connection.db,
      workspaceId,
      owner,
      { title: 'Title', objective: 'Objective' },
      command()
    )
    await age(workspaceId)
    const [read] = await everything(workspaceId, owner)
    const good = resealed(read!)
    for (const wrong of [
      { ...good, title: 'Readable' },
      { ...good, title: seal('task-title', crypto.randomUUID()) },
      { ...good, title: seal('task-objective', good.id) },
      { ...good, objective: undefined },
      { ...good, version: good.version + 1 },
    ])
      expect(await resealNames(connection.db, workspaceId, owner, [wrong])).toBe(0)
    expect(await everything(workspaceId, owner)).toEqual([read!])
  })

  test('receipts of a task renamed since are cleared without sealing it again', async () => {
    const { owner, workspaceId } = await world()
    const made = await createTask(
      connection.db,
      workspaceId,
      owner,
      { title: `${CANARY} title`, objective: `${CANARY} objective` },
      command()
    )
    const title = seal('task-title', made.id)
    const objective = seal('task-objective', made.id)
    await updateTask(
      connection.db,
      workspaceId,
      made.id,
      owner,
      { title, objective },
      command(made.version)
    )
    await age(workspaceId)
    const found = await everything(workspaceId, owner)
    expect(found).toEqual([{ kind: 'task', id: made.id, version: 2 }])
    expect(await resealNames(connection.db, workspaceId, owner, found.map(resealed))).toBe(1)
    expect(await stored(workspaceId)).not.toContain(CANARY)
    const [row] = await connection.db.select().from(tasks).where(eq(tasks.id, made.id))
    expect([row!.title, row!.objective]).toEqual([title, objective])
  })

  test('only who may change a name seals it, and an admin sees no private chat', async () => {
    const { owner, workspaceId } = await world()
    const member = await person()
    await addWorkspaceMembership(connection.db, workspaceId, member, 'member')
    const project = await createProject(connection.db, workspaceId, owner, {
      iconKey: 'research',
      name: 'Closed',
    })
    await setProjectVisibility(connection.db, workspaceId, project.id, owner, 'members')
    await setProjectMember(connection.db, workspaceId, project.id, owner, {
      role: 'editor',
      userId: member.userId,
    })
    const make = (by: UserPrincipalRef, projectId?: string) =>
      createTask(
        connection.db,
        workspaceId,
        by,
        { title: 'Before', objective: 'Before', ...(projectId ? { projectId } : {}) },
        command()
      )
    // Theirs, but outside a project they edit: only an admin may change its words.
    const own = await make(member)
    const edited = await make(owner, project.id)
    const chat = await topic(workspaceId, owner, 'Owner chat')
    await updateChannel(
      connection.db,
      workspaceId,
      chat.id,
      owner,
      { visibility: 'participants' },
      chat.version
    )
    const result = await artifact(workspaceId, owner, 'result-2')
    await age(workspaceId)
    expect((await everything(workspaceId, member)).map(({ id }) => id)).toEqual([edited.id])
    const forAll = await everything(workspaceId, owner)
    expect(new Set(forAll.map(({ id }) => id))).toEqual(
      new Set([own.id, edited.id, chat.id, result.id])
    )
    const admin = await person()
    await addWorkspaceMembership(connection.db, workspaceId, admin, 'admin')
    expect((await everything(workspaceId, admin)).some(({ id }) => id === chat.id)).toBe(false)
    const [private_] = forAll.filter(({ id }) => id === chat.id)
    expect(await resealNames(connection.db, workspaceId, admin, [resealed(private_!)])).toBe(0)

    // Records the member may not change are left alone, even with proper seals.
    expect(await resealNames(connection.db, workspaceId, member, forAll.map(resealed))).toBe(1)
    const titles = await connection.db
      .select({ id: tasks.id, title: tasks.title })
      .from(tasks)
      .where(eq(tasks.workspaceId, workspaceId))
    for (const { id, title } of titles) expect(isSealedText(title)).toBe(id === edited.id)
    await expect(
      listReadableNames(connection.db, workspaceId, await person(), null)
    ).rejects.toThrow('Names unavailable')
  })

  test('a rename to a sealed title takes the first one out of the request it came in', async () => {
    const { owner, workspaceId } = await world()
    const { channel } = await createGroupChannelFromSelection(connection.db, workspaceId, owner, {
      channelId: crypto.randomUUID(),
      idempotencyKey: 'group',
      now: new Date().toISOString(),
      selection: { agents: [], humans: [] },
      title: `${CANARY} group`,
    })
    expect(await stored(workspaceId)).toContain(CANARY)
    await updateChannel(
      connection.db,
      workspaceId,
      channel.id,
      owner,
      { title: seal('channel-title', channel.id) },
      channel.version
    )
    expect(await stored(workspaceId)).not.toContain(CANARY)
  })

  test('a check left only in a receipt goes too', async () => {
    const { owner, workspaceId } = await world()
    const id = crypto.randomUUID()
    const made = await createTask(
      connection.db,
      workspaceId,
      owner,
      { id, title: seal('task-title', id), objective: seal('task-objective', id) },
      command()
    )
    const check = crypto.randomUUID()
    const dueAt = new Date(Date.now() + 3_600_000).toISOString()
    await setTaskFollowUp(
      connection.db,
      workspaceId,
      id,
      owner,
      { op: 'schedule', id: check, title: `${CANARY} check`, dueAt },
      command(made.version)
    )
    await connection.db.update(tasks).set({ followUps: [] }).where(eq(tasks.id, id))
    await age(workspaceId)
    const found = await everything(workspaceId, owner)
    expect(found).toEqual([{ kind: 'task', id, version: 2 }])
    expect(await resealNames(connection.db, workspaceId, owner, found.map(resealed))).toBe(1)
    expect(await stored(workspaceId)).not.toContain(CANARY)
    expect(await everything(workspaceId, owner)).toEqual([])
  })

  test('an old result with only a path loses it', async () => {
    const { owner, workspaceId } = await world()
    const { id } = await artifact(workspaceId, owner, 'result-3')
    await connection.db
      .update(artifacts)
      .set({
        filename: seal('artifact-name', id),
        provenance: { kind: 'octy_result', machineId: 'm1', path: `Users/me/${CANARY}.pdf` },
      })
      .where(eq(artifacts.id, id))
    await age(workspaceId)
    const found = await everything(workspaceId, owner)
    expect(found).toEqual([{ kind: 'artifact', id, version: 1 }])
    expect(await resealNames(connection.db, workspaceId, owner, found.map(resealed))).toBe(1)
    const [row] = await connection.db.select().from(artifacts).where(eq(artifacts.id, id))
    expect(row!.provenance).toEqual({ kind: 'octy_result', machineId: 'm1' })
    expect(await everything(workspaceId, owner)).toEqual([])
  })

  test('pages end, also when a page holds nothing this person may name', async () => {
    const { owner, workspaceId } = await world()
    const member = await person()
    await addWorkspaceMembership(connection.db, workspaceId, member, 'member')
    for (let index = 0; index < 23; index += 1)
      await createTask(
        connection.db,
        workspaceId,
        owner,
        { title: `Task ${index}`, objective: 'Go' },
        command()
      )
    await age(workspaceId)
    expect(new Set((await everything(workspaceId, owner)).map(({ id }) => id)).size).toBe(23)
    expect(await everything(workspaceId, member)).toEqual([])
  })
})
