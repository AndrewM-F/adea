// A task the lead recorded is listed to the people who can see the conversation that asked for it, by
// every read and every change that names it. One rule decides it: `visibleTaskRowCondition`.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { UserPrincipalRef } from '@adea-ai/types'
import { and, eq, sql } from 'drizzle-orm'

import { readAgentMemory } from '../../src/agent-memory'
import { ensureWorkspaceLead } from '../../src/agents'
import {
  createArtifact,
  getArtifactForUser,
  listArtifactsForUser,
  listArtifactsForUserIds,
  listArtifactsForUserPage,
} from '../../src/artifacts'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createContentRef, getContentRefForUser } from '../../src/content-refs'
import {
  archiveChannel,
  createDirectAgentTopic,
  createGroupChannel,
  createMessage,
  setChannelParticipants,
} from '../../src/conversations'
import { classifyWorkspaceEventsForUser } from '../../src/event-visibility'
import { createUserWithAuthIdentity } from '../../src/identity'
import { createLeadTurn } from '../../src/lead-turns'
import { exportPortableWorkspace } from '../../src/portable-export'
import { filterVisibleContentRefIds } from '../../src/project-access'
import { setProjectVisibility } from '../../src/project-sharing'
import { createProject } from '../../src/projects'
import {
  agentMemory,
  channelParticipants,
  channels,
  leadTurnIntents,
  messages,
  projectMembers,
  tasks,
} from '../../src/schema'
import { searchWorkspaceForUser } from '../../src/search'
import {
  archiveTask,
  createTask,
  getTaskForUser,
  listTasksForUser,
  recordLeadJobTasks,
  setTaskDependencies,
  updateTask,
} from '../../src/tasks'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody, sealedPrompt } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL
const write = (expectedVersion?: number) => ({
  expectedVersion,
  idempotencyKey: crypto.randomUUID(),
  requestId: crypto.randomUUID(),
})

const event = (eventType: string, aggregateType: string, payload: Record<string, string>) => ({
  actor: null,
  aggregateId: Object.values(payload)[0]!,
  aggregateType,
  correlationId: null,
  eventId: crypto.randomUUID(),
  eventType,
  occurredAt: new Date(),
  payload,
  schemaVersion: 1,
  workspaceSequence: 1,
})

const has = (rows: readonly { id: string }[], id: string) => rows.some((row) => row.id === id)

const allowed = (work: Promise<unknown>) =>
  work.then(
    () => true,
    (error: Error) => {
      expect(error.message).toMatch(/^Task (dependency )?unavailable$/)
      return false
    }
  )

describe.skipIf(!connectionUrl)('who a lead task is listed to', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  const person = () =>
    createUserWithAuthIdentity(connection.db, {
      identity: { provider: 'better-auth', subject: `lead-task-${crypto.randomUUID()}` },
      profile: { displayName: 'Person' },
    })

  /** The owner's own chat with the lead, and the task its job became, with a file and a content ref. */
  async function fixture() {
    const { db } = connection
    const [owner, member, admin] = [await person(), await person(), await person()]
    const { workspace } = await createWorkspaceWithOwner(db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Lead tasks',
      owner,
    })
    const workspaceId = workspace.id
    await addWorkspaceMembership(db, workspaceId, member, 'member')
    await addWorkspaceMembership(db, workspaceId, admin, 'admin')
    const lead = await ensureWorkspaceLead(db, workspaceId, owner)
    const chat = await createDirectAgentTopic(db, workspaceId, lead.id, owner, {
      idempotencyKey: crypto.randomUUID(),
      title: 'Chat',
    })
    const { leadTurn } = await createLeadTurn(db, workspaceId, chat.id, owner, {
      ...sealedPrompt('Look into this'),
      idempotencyKey: crypto.randomUUID(),
    } as never)
    const token = crypto.randomUUID().replaceAll('-', '').slice(0, 26).toUpperCase()
    await recordLeadJobTasks(db, workspaceId, owner, leadTurn.intentId, [
      {
        childExecutionId: `exe_${token}`,
        delegationId: `dlg_${token}`,
        role: 'reviewer',
        state: 'running',
        title: 'Quarterly review',
      },
    ])
    const [task] = await db.select().from(tasks).where(eq(tasks.workspaceId, workspaceId))
    const artifact = await createArtifact(db, workspaceId, owner, {
      checksumSha256: 'e'.repeat(64),
      filename: 'quarterly.md',
      location: { reference: `task/${crypto.randomUUID()}`, type: 'object_store' },
      mediaType: 'text/markdown',
      sizeBytes: 1,
      sourceArtifactRef: `lead:${crypto.randomUUID()}`,
      sourcePrincipal: owner,
      taskId: task!.id,
    })
    const contentRef = await createContentRef(db, workspaceId, owner, {
      availability: 'available',
      contentType: 'task_objective',
      digestSha256: 'a'.repeat(64),
      id: crypto.randomUUID(),
      keyVersion: 1,
      schemaVersion: 1,
      sensitivity: 'restricted',
      storagePolicy: 'local_authority',
      synchronizationPolicy: 'adea_e2ee_sync',
      taskId: task!.id,
    })
    return { admin, artifact, chat, contentRef, lead, member, owner, task: task!, workspaceId }
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>

  /** What each reader answers this person about the lead's task. */
  async function readers(f: Fixture, principal: UserPrincipalRef) {
    const { db } = connection
    const { artifact, contentRef, task, workspaceId } = f
    const [taskEvent, artifactEvent, contentEvent] = (await classifyWorkspaceEventsForUser(
      db,
      workspaceId,
      principal.userId,
      [
        event('task.updated', 'task', { taskId: task.id }),
        event('artifact.registered', 'artifact', { artifactId: artifact.id }),
        event('content.availability_changed', 'content_ref', { contentRefId: contentRef.id }),
      ]
    ))!
    const found = (await searchWorkspaceForUser(db, workspaceId, principal, 'quarterly')).results
    const exported = JSON.stringify(
      await exportPortableWorkspace(db, { principal, workspaceId } as never)
    )
    const open = await createGroupChannel(db, workspaceId, principal, {
      idempotencyKey: crypto.randomUUID(),
      title: 'Notes',
    })
    const waiting = () =>
      createTask(
        db,
        workspaceId,
        principal,
        { dependencyIds: [task.id], objective: 'Wait', title: 'Wait' },
        write()
      )
    return {
      artifact: Boolean(await getArtifactForUser(db, workspaceId, artifact.id, principal)),
      artifactEvent: artifactEvent!.kind === 'deliver',
      artifactIds: has(
        await listArtifactsForUserIds(db, workspaceId, principal, [artifact.id]),
        artifact.id
      ),
      artifactList: has(await listArtifactsForUser(db, workspaceId, principal), artifact.id),
      artifactPage: has(
        (await listArtifactsForUserPage(db, workspaceId, principal)).artifacts,
        artifact.id
      ),
      artifactSearch: has(found, artifact.id),
      contentEvent: contentEvent!.kind === 'deliver',
      contentRef: Boolean(await getContentRefForUser(db, workspaceId, contentRef.id, principal)),
      contentRefs: (
        await filterVisibleContentRefIds(db, workspaceId, principal.userId, [contentRef.id])
      ).has(contentRef.id),
      dependency: await allowed(waiting()),
      detail: Boolean(await getTaskForUser(db, workspaceId, task.id, principal)),
      event: taskEvent!.kind === 'deliver',
      export: exported.includes('Quarterly review'),
      exportFile: exported.includes('quarterly.md'),
      list: has(await listTasksForUser(db, workspaceId, principal), task.id),
      message: await allowed(
        createMessage(db, workspaceId, open.id, principal, {
          ...sealedBody('About a task'),
          idempotencyKey: crypto.randomUUID(),
          sender: principal,
          taskId: task.id,
        })
      ),
      search: has(found, task.id),
      update: await allowed(
        (async () => {
          const [{ version }] = (await db
            .select({ version: tasks.version })
            .from(tasks)
            .where(eq(tasks.id, task.id))) as [{ version: number }]
          await updateTask(
            db,
            workspaceId,
            task.id,
            principal,
            { priority: 'high' },
            write(version)
          )
        })()
      ),
    }
  }
  const every = (answers: Awaited<ReturnType<typeof readers>>, expected: boolean) =>
    expect(answers).toEqual(
      Object.fromEntries(Object.keys(answers).map((key) => [key, expected])) as typeof answers
    )
  const joinChat = (f: Fixture, principal: UserPrincipalRef) =>
    connection.db.insert(channelParticipants).values({
      channelId: f.chat.id,
      principalKind: 'user',
      userId: principal.userId,
      workspaceId: f.workspaceId,
    })
  /** Moves the message that asked, its turn and the task to another conversation. */
  const place = async (f: Fixture, channelId: string) => {
    const { db } = connection
    const [turn] = await db
      .update(leadTurnIntents)
      .set({ channelId })
      .where(eq(leadTurnIntents.id, f.task.leadIntentId!))
      .returning({ messageId: leadTurnIntents.messageId })
    await db
      .update(messages)
      .set({ channelId, sequence: sql`default` })
      .where(eq(messages.id, turn!.messageId))
    await db.update(tasks).set({ channelId }).where(eq(tasks.id, f.task.id))
  }

  test('a task from a chat follows the people in that chat, through every reader', async () => {
    const f = await fixture()
    every(await readers(f, f.owner), true)
    every(await readers(f, f.member), false)
    // A workspace role does not open someone's chat, so it does not list its tasks either.
    every(await readers(f, f.admin), false)
    await joinChat(f, f.member)
    every(await readers(f, f.member), true)
  }, 60_000)

  test('leaving the chat closes its task, and its people keep it once archived', async () => {
    const f = await fixture()
    await joinChat(f, f.member)
    await connection.db
      .delete(channelParticipants)
      .where(
        and(
          eq(channelParticipants.channelId, f.chat.id),
          eq(channelParticipants.userId, f.owner.userId)
        )
      )
    every(await readers(f, f.owner), false)
    await connection.db
      .update(channels)
      .set({ lifecycleState: 'archived' })
      .where(eq(channels.id, f.chat.id))
    every(await readers(f, f.member), true)
    every(await readers(f, f.admin), false)
    // An archived task answers by id to the same people only.
    await archiveTask(
      connection.db,
      f.workspaceId,
      f.task.id,
      f.member,
      write((await getTaskForUser(connection.db, f.workspaceId, f.task.id, f.member))!.version)
    )
    const detail = (principal: UserPrincipalRef) =>
      getTaskForUser(connection.db, f.workspaceId, f.task.id, principal, { includeArchived: true })
    expect((await detail(f.member))?.lifecycleState).toBe('archived')
    expect(await detail(f.admin)).toBeNull()
  }, 60_000)

  test('a task from an open or project conversation is listed as before', async () => {
    const f = await fixture()
    const project = await createProject(connection.db, f.workspaceId, f.owner, {
      iconKey: 'folder',
      name: 'Shared project',
    })
    const [channel] = await connection.db
      .select()
      .from(channels)
      .where(eq(channels.projectId, project.id))
    await place(f, channel!.id)
    every(await readers(f, f.member), true)

    await setProjectVisibility(connection.db, f.workspaceId, project.id, f.owner, 'members')
    every(await readers(f, f.member), false)
    every(await readers(f, f.admin), true)
    await connection.db.insert(projectMembers).values({
      projectId: project.id,
      role: 'editor',
      userId: f.member.userId,
      workspaceId: f.workspaceId,
    })
    every(await readers(f, f.member), true)
  }, 60_000)

  test('a task from a group is listed to the people admitted to it', async () => {
    const f = await fixture()
    const group = await createGroupChannel(connection.db, f.workspaceId, f.owner, {
      idempotencyKey: crypto.randomUUID(),
      title: 'Group',
    })
    await setChannelParticipants(
      connection.db,
      f.workspaceId,
      group.id,
      f.owner,
      [f.owner, f.member],
      group.version
    )
    await place(f, group.id)
    every(await readers(f, f.member), true)
    every(await readers(f, f.admin), false)
    const [{ version }] = (await connection.db
      .select({ version: channels.version })
      .from(channels)
      .where(eq(channels.id, group.id))) as [{ version: number }]
    await archiveChannel(connection.db, f.workspaceId, group.id, f.owner, version)
    every(await readers(f, f.member), true)
  }, 60_000)

  test('naming another conversation on the task does not change who reads it', async () => {
    const f = await fixture()
    const open = await createProject(connection.db, f.workspaceId, f.owner, {
      iconKey: 'folder',
      name: 'Shared project',
    })
    const [channel] = await connection.db
      .select()
      .from(channels)
      .where(eq(channels.projectId, open.id))
    await connection.db
      .update(tasks)
      .set({ channelId: channel!.id, messageId: null })
      .where(eq(tasks.id, f.task.id))
    every(await readers(f, f.member), false)
    every(await readers(f, f.owner), true)
  }, 60_000)

  test('a task waits on a lead task its reader cannot see, without saying its state', async () => {
    const f = await fixture()
    const waiting = await createTask(
      connection.db,
      f.workspaceId,
      f.member,
      { objective: 'Wait', title: 'Wait' },
      write()
    )
    await setTaskDependencies(
      connection.db,
      f.workspaceId,
      waiting.id,
      f.owner,
      [f.task.id],
      write(1)
    )
    await archiveTask(connection.db, f.workspaceId, f.task.id, f.owner, write(f.task.version))
    const read = async (principal: UserPrincipalRef) => {
      const detail = await getTaskForUser(connection.db, f.workspaceId, waiting.id, principal)
      const listed = (await listTasksForUser(connection.db, f.workspaceId, principal)).find(
        ({ id }) => id === waiting.id
      )
      expect(listed).toEqual(detail!)
      return detail!
    }
    expect((await read(f.owner)).archivedDependencyIds).toEqual([f.task.id])
    const mine = await read(f.member)
    expect(mine.dependencyIds).toEqual([f.task.id])
    expect(mine.archivedDependencyIds).toBeUndefined()
    // Saving the task again keeps the dependency.
    const saved = await setTaskDependencies(
      connection.db,
      f.workspaceId,
      waiting.id,
      f.member,
      mine.dependencyIds,
      write(2)
    )
    expect(saved.dependencyIds).toEqual([f.task.id])
    expect(saved.archivedDependencyIds).toBeUndefined()
  })

  test('a repeated request is answered to someone who can still see the task', async () => {
    const f = await fixture()
    await joinChat(f, f.member)
    const command = write(f.task.version)
    const update = () =>
      updateTask(connection.db, f.workspaceId, f.task.id, f.member, { priority: 'high' }, command)
    const first = await update()
    expect(await update()).toEqual(first)
    await connection.db
      .delete(channelParticipants)
      .where(
        and(
          eq(channelParticipants.channelId, f.chat.id),
          eq(channelParticipants.userId, f.member.userId)
        )
      )
    await expect(update()).rejects.toThrow('Task unavailable')
  })

  test('a new artifact names a task its author can see', async () => {
    const f = await fixture()
    const file = (principal: UserPrincipalRef, taskId = f.task.id) =>
      createArtifact(connection.db, f.workspaceId, principal, {
        checksumSha256: 'f'.repeat(64),
        filename: 'notes.md',
        location: { reference: `task/${crypto.randomUUID()}`, type: 'object_store' },
        mediaType: 'text/markdown',
        sizeBytes: 1,
        sourceArtifactRef: `note:${crypto.randomUUID()}`,
        sourcePrincipal: principal,
        taskId,
      })
    // The same answer as a task that does not exist.
    for (const taskId of [f.task.id, crypto.randomUUID()])
      await expect(file(f.member, taskId)).rejects.toThrow('Artifact Task unavailable')
    await joinChat(f, f.member)
    expect((await file(f.member)).taskId).toBe(f.task.id)

    const made = await createTask(
      connection.db,
      f.workspaceId,
      f.owner,
      { objective: 'Made', title: 'Made' },
      write()
    )
    expect((await file(f.admin, made.id)).taskId).toBe(made.id)

    const project = await createProject(connection.db, f.workspaceId, f.owner, {
      iconKey: 'folder',
      name: 'Members only',
    })
    await setProjectVisibility(connection.db, f.workspaceId, project.id, f.owner, 'members')
    await connection.db.update(tasks).set({ projectId: project.id }).where(eq(tasks.id, made.id))
    await expect(file(f.member, made.id)).rejects.toThrow('Artifact Task unavailable')
    expect((await file(f.admin, made.id)).taskId).toBe(made.id)
  }, 60_000)

  test('a memory names its task to someone who can see the task', async () => {
    const f = await fixture()
    const project = await createProject(connection.db, f.workspaceId, f.owner, {
      iconKey: 'folder',
      name: 'Open project',
    })
    const [channel] = await connection.db
      .update(channels)
      .set({ taskId: f.task.id })
      .where(eq(channels.projectId, project.id))
      .returning()
    await connection.db.insert(agentMemory).values({
      agentId: f.lead.id,
      id: crypto.randomUUID(),
      ownerUserId: f.member.userId,
      sourceChannelId: channel!.id,
      sourceKind: 'conversation',
      status: 'active',
      textSealed: sealedBody('A memory') as never,
      workspaceId: f.workspaceId,
    })
    const source = async () => {
      const view = await readAgentMemory(connection.db, {
        agentId: f.lead.id,
        principal: f.member,
        workspaceId: f.workspaceId,
      })
      return view.memory[0]!.source
    }
    const base = { available: true, channelId: channel!.id }
    expect(await source()).toEqual({ ...base, kind: 'conversation', title: channel!.title })
    await joinChat(f, f.member)
    expect(await source()).toEqual({ ...base, kind: 'task', title: 'Quarterly review' })
  })

  test('a task a person made is listed to the workspace whatever conversation it names', async () => {
    const f = await fixture()
    const made = await createTask(
      connection.db,
      f.workspaceId,
      f.owner,
      { conversation: { channelId: f.chat.id }, objective: 'Made', title: 'Made' },
      write()
    )
    expect(await getTaskForUser(connection.db, f.workspaceId, made.id, f.member)).not.toBeNull()
  })
})
