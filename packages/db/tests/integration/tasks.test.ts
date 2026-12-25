import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createArtifact } from '../../src/artifacts'
import { createGroupChannel, createMessage } from '../../src/conversations'
import { createTemporaryUserSession } from '../../src/identity'
import { createAgent } from '../../src/agents'
import { createProject } from '../../src/projects'
import { searchWorkspaceForUser } from '../../src/search'
import {
  archiveTask,
  assignTask,
  cancelTask,
  completeTask,
  createTask,
  getTaskForUser,
  listTasksForUser,
  moveTaskToProject,
  queueTask,
  reviewTask,
  setTaskArtifactReferences,
  setTaskConversationReferences,
  setTaskDependencies,
  startTask,
  updateTask,
} from '../../src/tasks'
import {
  agents,
  artifacts,
  channels,
  messages,
  projects,
  taskDependencies,
  taskMutations,
  tasks,
  temporaryUserSessions,
  users,
  workspaceMemberships,
  workspaces,
} from '../../src/schema'
import { createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL
const command = (idempotencyKey: string, expectedVersion?: number) => ({
  correlationId: `correlation:${idempotencyKey}`,
  expectedVersion,
  idempotencyKey,
  requestId: crypto.randomUUID(),
})

describe.skipIf(!connectionUrl)('durable product Tasks', () => {
  let connection: DatabaseConnection

  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  test('a workspace past the list bound lists its newest tasks, oldest first', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `task-bound-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `tasks-bound-${crypto.randomUUID()}`,
      name: 'Busy board',
      owner: owner.principal,
    })
    const created: string[] = []
    for (let index = 0; index < 203; index += 1) {
      const task = await createTask(
        connection.db,
        workspace.id,
        owner.principal,
        { objective: 'Keep the board current', title: `Task ${index}` },
        command(`bound-${index}`)
      )
      created.push(task.id)
    }
    const listed = await listTasksForUser(connection.db, workspace.id, owner.principal)
    expect(listed).toHaveLength(200)
    // The three oldest fall outside the bound; the task created last is listed, last.
    expect(listed.map((task) => task.id)).toEqual(created.slice(3))
  })

  test('open work stays listed however many newer tasks were finished', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `task-open-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `tasks-open-${crypto.randomUUID()}`,
      name: 'Long-lived board',
      owner: owner.principal,
    })
    const seeded = (index: number, lifecycleState: 'cancelled' | 'completed' | 'queued') => ({
      createdAt: new Date(Date.UTC(2026, 0, 1) + index * 60_000),
      creatorUserId: owner.principal.userId,
      lifecycleState,
      objective: 'Keep the board current',
      title: `Task ${index}`,
      workspaceId: workspace.id,
    })
    await connection.db
      .insert(tasks)
      .values([
        seeded(0, 'queued'),
        ...Array.from({ length: 200 }, (_, index) =>
          seeded(index + 1, index % 2 ? 'completed' : 'cancelled')
        ),
        seeded(201, 'queued'),
      ])
    const listed = await listTasksForUser(connection.db, workspace.id, owner.principal)
    // The two oldest finished tasks give way, and the page still reads oldest first.
    expect(listed.map((task) => task.title)).toEqual([
      'Task 0',
      ...Array.from({ length: 199 }, (_, index) => `Task ${index + 3}`),
    ])
  })

  test('two tasks made to wait on each other at once never both do', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `task-cycle-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `tasks-cycle-${crypto.randomUUID()}`,
      name: 'Cycle HQ',
      owner: owner.principal,
    })
    for (let round = 0; round < 8; round += 1) {
      const [left, right] = await Promise.all(
        ['Left', 'Right'].map((title) =>
          createTask(
            connection.db,
            workspace.id,
            owner.principal,
            { objective: title, title },
            command(`cycle-${title}-${round}`)
          )
        )
      )
      const outcomes = await Promise.allSettled(
        [
          [left!, right!],
          [right!, left!],
        ].map(([task, dependency]) =>
          setTaskDependencies(
            connection.db,
            workspace.id,
            task!.id,
            owner.principal,
            [dependency!.id],
            command(`cycle-${task!.id}`, 1)
          )
        )
      )
      expect(outcomes.filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
      const refused = outcomes.find((outcome) => outcome.status === 'rejected')
      expect((refused as PromiseRejectedResult).reason.message).toBe('Task dependency cycle')
    }
  })

  test('search leaves out an archived task, as the board does', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `task-search-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `tasks-search-${crypto.randomUUID()}`,
      name: 'Search board',
      owner: owner.principal,
    })
    const task = await createTask(
      connection.db,
      workspace.id,
      owner.principal,
      { objective: 'Watch the sky', title: 'Aurora watch' },
      command('search-create')
    )
    const found = async () =>
      (await searchWorkspaceForUser(connection.db, workspace.id, owner.principal, 'aurora')).results
    expect((await found()).map(({ id }) => id)).toEqual([task.id])
    await archiveTask(
      connection.db,
      workspace.id,
      task.id,
      owner.principal,
      command('search-archive', 1)
    )
    expect(await found()).toEqual([])
  })

  test('persists workspace-scoped task context without requiring execution or a channel', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `task-owner-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const outsider = await createTemporaryUserSession(connection.db, {
      credentialDigest: `task-outsider-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `tasks-${crypto.randomUUID()}`,
      name: 'Task HQ',
      owner: owner.principal,
    })
    const project = await createProject(connection.db, workspace.id, owner.principal, {
      iconKey: 'engineering',
      name: 'Engineering',
    })
    const agent = await createAgent(connection.db, workspace.id, owner.principal, {
      name: 'Ada',
      profileId: 'engineer',
      profileVersion: '1',
    })

    const created = await createTask(
      connection.db,
      workspace.id,
      owner.principal,
      {
        agentId: agent.id,
        objective: 'Ship the durable Task model',
        priority: 'high',
        projectId: project.id,
        title: 'Implement Tasks',
      },
      command('create-task')
    )
    const retried = await createTask(
      connection.db,
      workspace.id,
      owner.principal,
      {
        agentId: agent.id,
        objective: 'Ship the durable Task model',
        priority: 'high',
        projectId: project.id,
        title: 'Implement Tasks',
      },
      command('create-task')
    )

    expect(retried.id).toBe(created.id)
    expect(created).toMatchObject({
      agentId: agent.id,
      artifactRefs: [],
      lifecycleState: 'created',
      projectId: project.id,
      version: 1,
      workspaceId: workspace.id,
    })
    expect(created.controlPlaneExecutionRef).toBeUndefined()
    expect(created.conversation).toEqual({})
    expect(await listTasksForUser(connection.db, workspace.id, owner.principal)).toHaveLength(1)
    expect(
      await getTaskForUser(connection.db, workspace.id, created.id, outsider.principal)
    ).toBeNull()
    await expect(
      updateTask(
        connection.db,
        workspace.id,
        created.id,
        outsider.principal,
        { title: 'Unauthorized' },
        command('outsider-update', 1)
      )
    ).rejects.toThrow('Task unavailable')

    await connection.db.delete(taskMutations).where(eq(taskMutations.workspaceId, workspace.id))
    await connection.db
      .delete(taskDependencies)
      .where(eq(taskDependencies.workspaceId, workspace.id))
    await connection.db.delete(tasks).where(eq(tasks.workspaceId, workspace.id))
    await connection.db.delete(agents).where(eq(agents.workspaceId, workspace.id))
    await connection.db.delete(channels).where(eq(channels.workspaceId, workspace.id))
    await connection.db.delete(projects).where(eq(projects.workspaceId, workspace.id))
    await connection.db
      .delete(workspaceMemberships)
      .where(eq(workspaceMemberships.workspaceId, workspace.id))
    await connection.db.delete(workspaces).where(eq(workspaces.id, workspace.id))
    for (const principal of [owner.principal, outsider.principal]) {
      await connection.db
        .delete(temporaryUserSessions)
        .where(eq(temporaryUserSessions.userId, principal.userId))
      await connection.db.delete(users).where(eq(users.id, principal.userId))
    }
  })

  test('enforces lifecycle versions and makes retried mutations effect-idempotent', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `task-lifecycle-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `task-lifecycle-${crypto.randomUUID()}`,
      name: 'Lifecycle HQ',
      owner: owner.principal,
    })
    const created = await createTask(
      connection.db,
      workspace.id,
      owner.principal,
      { objective: 'Validate transitions', priority: 'normal', title: 'Lifecycle' },
      command('lifecycle-create')
    )
    const queued = await queueTask(
      connection.db,
      workspace.id,
      created.id,
      owner.principal,
      command('queue', 1)
    )
    const retried = await queueTask(
      connection.db,
      workspace.id,
      created.id,
      owner.principal,
      command('queue', 1)
    )
    expect(retried).toEqual(queued)
    expect(queued).toMatchObject({ lifecycleState: 'queued', version: 2 })
    await expect(
      updateTask(
        connection.db,
        workspace.id,
        created.id,
        owner.principal,
        { title: 'Stale' },
        command('stale', 1)
      )
    ).rejects.toThrow('Task version conflict')
    await expect(
      queueTask(
        connection.db,
        workspace.id,
        created.id,
        owner.principal,
        command('invalid-transition', 2)
      )
    ).rejects.toThrow('Invalid Task lifecycle transition')
    const cancelled = await cancelTask(
      connection.db,
      workspace.id,
      created.id,
      owner.principal,
      command('cancel', 2)
    )
    expect(cancelled).toMatchObject({ lifecycleState: 'cancelled', version: 3 })
    const archived = await archiveTask(
      connection.db,
      workspace.id,
      created.id,
      owner.principal,
      command('archive', 3)
    )
    expect(archived.lifecycleState).toBe('archived')
    const completable = await createTask(
      connection.db,
      workspace.id,
      owner.principal,
      { objective: 'Finish the work', priority: 'normal', title: 'Completable' },
      command('completable-create')
    )
    const completableQueued = await queueTask(
      connection.db,
      workspace.id,
      completable.id,
      owner.principal,
      command('completable-queue', 1)
    )
    expect(completableQueued.lifecycleState).toBe('queued')
    const started = await startTask(
      connection.db,
      workspace.id,
      completable.id,
      owner.principal,
      command('start', 2)
    )
    expect(started).toMatchObject({ lifecycleState: 'in_progress', version: 3 })
    const submitted = await reviewTask(
      connection.db,
      workspace.id,
      completable.id,
      owner.principal,
      command('review', 3)
    )
    expect(submitted).toMatchObject({ lifecycleState: 'in_review', version: 4 })
    await expect(
      queueTask(
        connection.db,
        workspace.id,
        completable.id,
        owner.principal,
        command('queue-from-review', 4)
      )
    ).rejects.toThrow('Invalid Task lifecycle transition')
    const completed = await completeTask(
      connection.db,
      workspace.id,
      completable.id,
      owner.principal,
      command('complete', 4)
    )
    expect(completed).toMatchObject({ lifecycleState: 'completed', version: 5 })
    await expect(
      cancelTask(
        connection.db,
        workspace.id,
        completable.id,
        owner.principal,
        command('cancel-completed', 5)
      )
    ).rejects.toThrow('Invalid Task lifecycle transition')
    // Reopen (adea#444): a finished task goes back to review, then can be finished again.
    const reopened = await reviewTask(
      connection.db,
      workspace.id,
      completable.id,
      owner.principal,
      command('reopen-completed', 5)
    )
    expect(reopened).toMatchObject({ lifecycleState: 'in_review', version: 6 })
    const finishedAgain = await completeTask(
      connection.db,
      workspace.id,
      completable.id,
      owner.principal,
      command('complete-again', 6)
    )
    expect(finishedAgain).toMatchObject({ lifecycleState: 'completed', version: 7 })
    const completedArchived = await archiveTask(
      connection.db,
      workspace.id,
      completable.id,
      owner.principal,
      command('archive-completed', 7)
    )
    expect(completedArchived.lifecycleState).toBe('archived')
    const raced = await createTask(
      connection.db,
      workspace.id,
      owner.principal,
      { objective: 'Only one writer wins', title: 'Concurrent update' },
      command('race-create')
    )
    const race = await Promise.allSettled([
      updateTask(
        connection.db,
        workspace.id,
        raced.id,
        owner.principal,
        { title: 'Winner A' },
        command('race-a', 1)
      ),
      updateTask(
        connection.db,
        workspace.id,
        raced.id,
        owner.principal,
        { title: 'Winner B' },
        command('race-b', 1)
      ),
    ])
    expect(race.filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
    expect(race.filter(({ status }) => status === 'rejected')).toHaveLength(1)
    expect(await listTasksForUser(connection.db, workspace.id, owner.principal)).toHaveLength(1)

    await connection.db.delete(taskMutations).where(eq(taskMutations.workspaceId, workspace.id))
    await connection.db.delete(tasks).where(eq(tasks.workspaceId, workspace.id))
    await connection.db
      .delete(workspaceMemberships)
      .where(eq(workspaceMemberships.workspaceId, workspace.id))
    await connection.db.delete(workspaces).where(eq(workspaces.id, workspace.id))
    await connection.db
      .delete(temporaryUserSessions)
      .where(eq(temporaryUserSessions.userId, owner.principal.userId))
    await connection.db.delete(users).where(eq(users.id, owner.principal.userId))
  })

  test('reopens in_review Tasks when their linked conversation receives a message', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `task-reopen-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `task-reopen-${crypto.randomUUID()}`,
      name: 'Reopen HQ',
      owner: owner.principal,
    })
    let task = await createTask(
      connection.db,
      workspace.id,
      owner.principal,
      { objective: 'Review then comment', priority: 'normal', title: 'Reopenable' },
      command('reopen-create')
    )
    task = await queueTask(
      connection.db,
      workspace.id,
      task.id,
      owner.principal,
      command('reopen-queue', task.version)
    )
    task = await startTask(
      connection.db,
      workspace.id,
      task.id,
      owner.principal,
      command('reopen-start', task.version)
    )
    task = await reviewTask(
      connection.db,
      workspace.id,
      task.id,
      owner.principal,
      command('reopen-review', task.version)
    )
    expect(task.lifecycleState).toBe('in_review')
    const channel = await createGroupChannel(connection.db, workspace.id, owner.principal, {
      idempotencyKey: 'reopen-channel',
      title: 'Task thread',
    })
    const otherChannel = await createGroupChannel(connection.db, workspace.id, owner.principal, {
      idempotencyKey: 'reopen-other-channel',
      title: 'Unrelated thread',
    })
    task = await setTaskConversationReferences(
      connection.db,
      workspace.id,
      task.id,
      owner.principal,
      { channelId: channel.id },
      command('reopen-conversation', task.version)
    )
    await createMessage(connection.db, workspace.id, otherChannel.id, owner.principal, {
      ...sealedBody('Unrelated comment'),
      idempotencyKey: 'reopen-unrelated-message',
      sender: owner.principal,
    })
    expect(
      (await getTaskForUser(connection.db, workspace.id, task.id, owner.principal))?.lifecycleState
    ).toBe('in_review')
    await createMessage(connection.db, workspace.id, channel.id, owner.principal, {
      ...sealedBody('Needs another change'),
      idempotencyKey: 'reopen-linked-message',
      sender: owner.principal,
    })
    const reopened = await getTaskForUser(connection.db, workspace.id, task.id, owner.principal)
    expect(reopened).toMatchObject({ lifecycleState: 'in_progress', version: task.version + 1 })

    await connection.db.delete(messages).where(eq(messages.workspaceId, workspace.id))
    await connection.db.delete(taskMutations).where(eq(taskMutations.workspaceId, workspace.id))
    await connection.db.delete(tasks).where(eq(tasks.workspaceId, workspace.id))
    await connection.db.delete(channels).where(eq(channels.workspaceId, workspace.id))
    await connection.db
      .delete(workspaceMemberships)
      .where(eq(workspaceMemberships.workspaceId, workspace.id))
    await connection.db.delete(workspaces).where(eq(workspaces.id, workspace.id))
    await connection.db
      .delete(temporaryUserSessions)
      .where(eq(temporaryUserSessions.userId, owner.principal.userId))
    await connection.db.delete(users).where(eq(users.id, owner.principal.userId))
  })

  test('defaults Task kind to feature and allows bug/chore updates', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `task-kind-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `task-kind-${crypto.randomUUID()}`,
      name: 'Kind HQ',
      owner: owner.principal,
    })
    const defaulted = await createTask(
      connection.db,
      workspace.id,
      owner.principal,
      { objective: 'Default kind', title: 'Defaulted' },
      command('kind-default')
    )
    expect(defaulted.kind).toBe('feature')
    const bug = await createTask(
      connection.db,
      workspace.id,
      owner.principal,
      { kind: 'bug', objective: 'Explicit kind', title: 'Bugged' },
      command('kind-bug')
    )
    expect(bug.kind).toBe('bug')
    const chore = await updateTask(
      connection.db,
      workspace.id,
      bug.id,
      owner.principal,
      { kind: 'chore' },
      command('kind-chore', bug.version)
    )
    expect(chore).toMatchObject({ kind: 'chore', version: bug.version + 1 })

    await connection.db.delete(taskMutations).where(eq(taskMutations.workspaceId, workspace.id))
    await connection.db.delete(tasks).where(eq(tasks.workspaceId, workspace.id))
    await connection.db
      .delete(workspaceMemberships)
      .where(eq(workspaceMemberships.workspaceId, workspace.id))
    await connection.db.delete(workspaces).where(eq(workspaces.id, workspace.id))
    await connection.db
      .delete(temporaryUserSessions)
      .where(eq(temporaryUserSessions.userId, owner.principal.userId))
    await connection.db.delete(users).where(eq(users.id, owner.principal.userId))
  })

  test('updates assignment, Project, dependencies, Artifact refs, and conversation provenance', async () => {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `task-context-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `task-context-${crypto.randomUUID()}`,
      name: 'Context HQ',
      owner: owner.principal,
    })
    const project = await createProject(connection.db, workspace.id, owner.principal, {
      iconKey: 'planning',
      name: 'Planning',
    })
    const agent = await createAgent(connection.db, workspace.id, owner.principal, {
      name: 'Grace',
      profileId: 'planner',
      profileVersion: '1',
    })
    const dependency = await createTask(
      connection.db,
      workspace.id,
      owner.principal,
      { objective: 'First', priority: 'low', title: 'Dependency' },
      command('dependency-create')
    )
    let task = await createTask(
      connection.db,
      workspace.id,
      owner.principal,
      { objective: 'Second', priority: 'urgent', title: 'Dependent' },
      command('dependent-create')
    )
    task = await assignTask(
      connection.db,
      workspace.id,
      task.id,
      owner.principal,
      agent.id,
      command('assign', task.version)
    )
    task = await moveTaskToProject(
      connection.db,
      workspace.id,
      task.id,
      owner.principal,
      project.id,
      command('move', task.version)
    )
    task = await setTaskDependencies(
      connection.db,
      workspace.id,
      task.id,
      owner.principal,
      [dependency.id],
      command('dependencies', task.version)
    )
    await expect(
      setTaskDependencies(
        connection.db,
        workspace.id,
        dependency.id,
        owner.principal,
        [task.id],
        command('dependency-cycle', dependency.version)
      )
    ).rejects.toThrow('Task dependency cycle')
    const artifact = await createArtifact(connection.db, workspace.id, owner.principal, {
      checksumSha256: 'e'.repeat(64),
      filename: 'spec.md',
      location: { reference: 'task/spec', type: 'object_store' },
      mediaType: 'text/markdown',
      sizeBytes: 100,
      sourceArtifactRef: 'task-artifact:spec',
      sourcePrincipal: owner.principal,
      taskId: task.id,
    })
    task = await setTaskArtifactReferences(
      connection.db,
      workspace.id,
      task.id,
      owner.principal,
      [artifact.id],
      command('artifacts', task.version)
    )
    const channel = await createGroupChannel(connection.db, workspace.id, owner.principal, {
      idempotencyKey: 'task-conversation-channel',
      title: 'Task conversation',
    })
    const message = await createMessage(connection.db, workspace.id, channel.id, owner.principal, {
      ...sealedBody('Task context'),
      idempotencyKey: 'task-conversation-message',
      sender: owner.principal,
      taskId: task.id,
    })
    task = await setTaskConversationReferences(
      connection.db,
      workspace.id,
      task.id,
      owner.principal,
      { channelId: channel.id, messageId: message.id, threadRootMessageId: message.id },
      command('conversation', task.version)
    )
    expect(task).toMatchObject({
      agentId: agent.id,
      artifactRefs: [artifact.id],
      conversation: {
        channelId: channel.id,
        messageId: message.id,
        threadRootMessageId: message.id,
      },
      dependencyIds: [dependency.id],
      projectId: project.id,
    })
    expect(task.archivedDependencyIds).toBeUndefined()
    // The board leaves an archived task out; the one that depends on it says so.
    await archiveTask(
      connection.db,
      workspace.id,
      dependency.id,
      owner.principal,
      command('dependency-archive', dependency.version)
    )
    const listed = await listTasksForUser(connection.db, workspace.id, owner.principal)
    expect(listed).toMatchObject([
      { archivedDependencyIds: [dependency.id], dependencyIds: [dependency.id], id: task.id },
    ])

    await connection.db.delete(messages).where(eq(messages.workspaceId, workspace.id))
    await connection.db.delete(artifacts).where(eq(artifacts.workspaceId, workspace.id))
    await connection.db.delete(taskMutations).where(eq(taskMutations.workspaceId, workspace.id))
    await connection.db
      .delete(taskDependencies)
      .where(eq(taskDependencies.workspaceId, workspace.id))
    await connection.db.delete(tasks).where(eq(tasks.workspaceId, workspace.id))
    await connection.db.delete(agents).where(eq(agents.workspaceId, workspace.id))
    await connection.db.delete(channels).where(eq(channels.workspaceId, workspace.id))
    await connection.db.delete(projects).where(eq(projects.workspaceId, workspace.id))
    await connection.db
      .delete(workspaceMemberships)
      .where(eq(workspaceMemberships.workspaceId, workspace.id))
    await connection.db.delete(workspaces).where(eq(workspaces.id, workspace.id))
    await connection.db
      .delete(temporaryUserSessions)
      .where(eq(temporaryUserSessions.userId, owner.principal.userId))
    await connection.db.delete(users).where(eq(users.id, owner.principal.userId))
  })
})
