// Who may change a project's tasks (ADR 0012), over the real task routes, the real workspace
// authorization and PostgreSQL. Only the router factory and the caller's session are replaced.
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import {
  addWorkspaceMembership,
  createDatabase,
  createProject,
  createTask,
  createTemporaryUserSession,
  createWorkspaceWithOwner,
  getWorkspaceForUser,
  listProjectsForUser,
  setProjectMember,
  setProjectVisibility,
  workspaces,
  type DatabaseConnection,
} from '@adea-ai/db'
import type { TaskSummary, UserPrincipalRef } from '@adea-ai/types'

import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'

mock.module('server-only', () => ({}))
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
}))
const actualPrincipal = await import('../../src/server/workspace-principal')
let caller: UserPrincipalRef
mock.module(
  '../../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    ...actualPrincipal,
    resolveWorkspacePrincipal: async () => ({
      clearTemporaryCredential: false,
      principal: caller,
      sessionRotated: false,
      temporary: true,
    }),
  }))
)

type Handlers = Record<
  string,
  (context: { params: Record<string, string>; request: Request }) => Promise<Response>
>
const base = '../../src/start/routes/api/v1/workspaces/$workspaceId/tasks'
const load = async (path: string) =>
  (await import(`${base}${path}`)).Route.options.server.handlers as Handlers
const list = await load('')
const detail = await load('/$taskId')
const actions = Object.fromEntries(
  await Promise.all(
    ['archive', 'assign', 'cancel', 'complete', 'follow-up', 'project', 'queue', 'review', 'start']
      .concat('dependencies')
      .map(async (name) => [name, await load(`/$taskId/${name}`)] as const)
  )
)

async function send(
  as: UserPrincipalRef,
  handlers: Handlers,
  method: string,
  params: Record<string, string>,
  body?: unknown,
  version?: number,
  key: string = crypto.randomUUID()
) {
  caller = as
  const response = await handlers[method]!({
    params,
    request: new Request('http://localhost:3000/api', {
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: {
        'content-type': 'application/json',
        'idempotency-key': key,
        'x-request-id': crypto.randomUUID(),
        ...(version ? { 'if-match': String(version) } : {}),
      },
      method,
    }),
  })
  return { body: await response.json(), status: response.status }
}

const act = (
  as: UserPrincipalRef,
  name: string,
  task: TaskSummary,
  body: unknown = {},
  version = task.version
) =>
  send(
    as,
    actions[name]!,
    'POST',
    { taskId: task.id, workspaceId: task.workspaceId },
    body,
    version
  )
const create = (as: UserPrincipalRef, workspaceId: string, projectId?: string) =>
  send(
    as,
    list,
    'POST',
    { workspaceId },
    { objective: 'Do it', title: 'New', ...(projectId ? { projectId } : {}) }
  )

const connectionUrl = process.env.DATABASE_URL

describe.skipIf(!connectionUrl)('changing the tasks of a shared project', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  async function fixture() {
    const { db } = connection
    const person = async () =>
      (
        await createTemporaryUserSession(db, {
          credentialDigest: `task-editor-${crypto.randomUUID()}`,
          expiresAt: new Date(Date.now() + 600_000),
        })
      ).principal
    const [owner, editor, viewer, unlisted, outsider] = await Promise.all(
      Array.from({ length: 5 }, person)
    )
    const { workspace } = await createWorkspaceWithOwner(db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Shared',
      owner: owner!,
    })
    for (const member of [editor!, viewer!, unlisted!])
      await addWorkspaceMembership(db, workspace.id, member, 'member')
    const project = async (name: string, visibility: 'members' | 'workspace') => {
      const created = await createProject(db, workspace.id, owner!, { iconKey: 'folder', name })
      return visibility === 'members'
        ? setProjectVisibility(db, workspace.id, created.id, owner!, 'members')
        : created
    }
    const share = (projectId: string, member: UserPrincipalRef, role: 'editor' | 'viewer') =>
      setProjectMember(db, workspace.id, projectId, owner!, { role, userId: member.userId })
    const edited = await project('Edited', 'members')
    const alsoEdited = await project('Also edited', 'members')
    const viewed = await project('Viewed', 'members')
    const open = await project('Open', 'workspace')
    await share(edited.id, editor!, 'editor')
    await share(alsoEdited.id, editor!, 'editor')
    await share(viewed.id, editor!, 'viewer')
    await share(edited.id, viewer!, 'viewer')
    const task = (projectId?: string) =>
      createTask(
        db,
        workspace.id,
        owner!,
        { objective: 'Do it', title: 'A task', ...(projectId ? { projectId } : {}) },
        { idempotencyKey: crypto.randomUUID(), requestId: crypto.randomUUID() }
      )
    return {
      alsoEdited,
      edited,
      editor: editor!,
      open,
      outsider: outsider!,
      owner: owner!,
      task,
      unlisted: unlisted!,
      viewed,
      viewer: viewer!,
      workspaceId: workspace.id,
    }
  }

  test('an editor creates, edits, runs, finishes and archives tasks in their project', async () => {
    const f = await fixture()
    const created = await create(f.editor, f.workspaceId, f.edited.id)
    expect(created.status).toBe(201)
    let { task } = created.body as { task: TaskSummary }
    const renamed = await send(
      f.editor,
      detail,
      'PATCH',
      { taskId: task.id, workspaceId: f.workspaceId },
      { title: 'Renamed' },
      task.version
    )
    expect(renamed.status).toBe(200)
    task = (renamed.body as { task: TaskSummary }).task
    for (const [name, body] of [
      ['queue', {}],
      ['start', {}],
      [
        'follow-up',
        { dueAt: new Date(Date.now() + 60_000).toISOString(), op: 'schedule', title: 'x' },
      ],
      ['dependencies', { dependencyIds: [(await f.task(f.edited.id)).id] }],
      ['assign', { agentId: null }],
      ['review', {}],
      ['complete', {}],
      ['archive', {}],
    ] as const) {
      const done = await act(f.editor, name, task, body)
      expect([name, done.status]).toEqual([name, 200])
      task = (done.body as { task: TaskSummary }).task
    }
    expect(task.lifecycleState).toBe('archived')
    // Read by its id it still answers, so a board that had it open can say it was archived.
    const read = await send(f.editor, detail, 'GET', {
      taskId: task.id,
      workspaceId: f.workspaceId,
    })
    expect(read).toMatchObject({ status: 200, body: { task: { lifecycleState: 'archived' } } })
  })

  test('a viewer, a member without the project and an outsider change nothing', async () => {
    const f = await fixture()
    const task = await f.task(f.edited.id)
    for (const [who, status] of [
      [f.viewer, 403],
      [f.unlisted, 404],
      [f.outsider, 404],
    ] as const) {
      expect((await act(who, 'start', task)).status).toBe(status)
      expect((await act(who, 'complete', task)).status).toBe(status)
      expect((await create(who, f.workspaceId, f.edited.id)).status).toBe(status)
    }
    expect((await act(f.owner, 'start', task)).status).toBe(200)
  })

  test('an editor changes nothing outside the projects they edit', async () => {
    const f = await fixture()
    expect((await act(f.editor, 'start', await f.task())).status).toBe(404)
    expect((await act(f.editor, 'start', await f.task(f.open.id))).status).toBe(404)
    expect((await act(f.editor, 'start', await f.task(f.viewed.id))).status).toBe(403)
    expect((await create(f.editor, f.workspaceId)).status).toBe(404)
    expect((await create(f.editor, f.workspaceId, f.open.id)).status).toBe(404)
    expect((await create(f.editor, f.workspaceId, f.viewed.id)).status).toBe(403)
  })

  test('an editor moves a task only between projects they edit', async () => {
    const f = await fixture()
    const task = await f.task(f.edited.id)
    for (const [projectId, status] of [
      [null, 404],
      [f.open.id, 404],
      [f.viewed.id, 403],
    ] as const)
      expect((await act(f.editor, 'project', task, { projectId })).status).toBe(status)
    const moved = await act(f.editor, 'project', task, { projectId: f.alsoEdited.id })
    expect(moved.status).toBe(200)
    expect((moved.body as { task: TaskSummary }).task.projectId).toBe(f.alsoEdited.id)
    for (const from of [undefined, f.open.id])
      expect(
        (await act(f.editor, 'project', await f.task(from), { projectId: f.edited.id })).status
      ).toBe(404)
  })

  test('a repeated request answers only someone who can still see the task', async () => {
    const f = await fixture()
    const body = { objective: 'Do it', projectId: f.edited.id, title: 'Hidden' }
    const make = (as: UserPrincipalRef, key: string) =>
      send(as, list, 'POST', { workspaceId: f.workspaceId }, body, undefined, key)
    const createKey = crypto.randomUUID()
    const { task } = (await make(f.editor, createKey)).body as { task: TaskSummary }
    const params = { taskId: task.id, workspaceId: f.workspaceId }
    const queueKey = crypto.randomUUID()
    const queue = (as: UserPrincipalRef) =>
      send(as, actions.queue!, 'POST', params, {}, task.version, queueKey)
    expect((await queue(f.editor)).status).toBe(200)

    for (const repeat of [(as: UserPrincipalRef) => make(as, createKey), queue]) {
      expect((await repeat(f.editor)).body).toMatchObject({ task: { id: task.id } })
      const refused = await repeat(f.unlisted)
      expect(refused.status).toBe(404)
      expect(JSON.stringify(refused.body)).not.toContain('Hidden')
    }
    const current = (await send(f.owner, detail, 'GET', params)).body as { task: TaskSummary }
    await act(f.owner, 'project', current.task, { projectId: f.viewed.id })
    expect((await queue(f.viewer)).status).toBe(404)
  })

  test('a follow-up says who scheduled it, whatever the request claims', async () => {
    const f = await fixture()
    const task = await f.task(f.edited.id)
    const done = await act(f.editor, 'follow-up', task, {
      author: 'person',
      dueAt: new Date(Date.now() + 60_000).toISOString(),
      op: 'schedule',
      scheduledByUserId: f.owner.userId,
      title: 'Look again',
    })
    expect((done.body as { task: TaskSummary }).task.followUps).toMatchObject([
      { author: 'person', scheduledByUserId: f.editor.userId },
    ])
  })

  test('a workspace waiting to be deleted takes no task changes from an editor', async () => {
    const f = await fixture()
    const task = await f.task(f.edited.id)
    await connection.db
      .update(workspaces)
      .set({ deletionRequestedAt: new Date() })
      .where(eq(workspaces.id, f.workspaceId))
    expect((await act(f.editor, 'start', task)).status).toBe(404)
  })

  test('reads say which tasks, projects and workspaces a person cannot change', async () => {
    const f = await fixture()
    const shared = await f.task(f.edited.id)
    const loose = await f.task()
    const readOnly = async (as: UserPrincipalRef) => {
      const tasks = (await send(as, list, 'GET', { workspaceId: f.workspaceId }))
        .body as TaskSummary[]
      const projects = await listProjectsForUser(connection.db, f.workspaceId, as)
      return {
        loose: tasks.find(({ id }) => id === loose.id)?.readOnly,
        project: projects.find(({ id }) => id === f.edited.id)?.tasksReadOnly,
        shared: tasks.find(({ id }) => id === shared.id)?.readOnly,
        workspace: (await getWorkspaceForUser(connection.db, f.workspaceId, as))?.tasksReadOnly,
      }
    }
    expect(await readOnly(f.owner)).toEqual({
      loose: undefined,
      project: undefined,
      shared: undefined,
      workspace: undefined,
    })
    expect(await readOnly(f.editor)).toEqual({
      loose: true,
      project: undefined,
      shared: undefined,
      workspace: true,
    })
    expect(await readOnly(f.viewer)).toEqual({
      loose: true,
      project: true,
      shared: true,
      workspace: true,
    })
  })
})
