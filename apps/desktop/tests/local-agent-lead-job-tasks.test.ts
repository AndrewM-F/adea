// Every job the lead spins off is a Task on this machine's board too: recorded once on the
// conversation that asked for it, moved as it runs, and left in place once the person finished it.
import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  localTaskRequest,
  recordLocalLeadJobTasks,
  taskProjectionWorkspace,
  type LocalLeadJob,
} from '../shell/src/local-agent/tasks'
import { openLocalAgentStore, type LocalAgentStore } from '../shell/src/local-agent/store'

const WORKSPACE = 'wrk_personal'
const stores: LocalAgentStore[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
})

const job = (n: number, state: LocalLeadJob['state'], title?: string): LocalLeadJob => ({
  delegationId: `dlg_${String(n).padStart(26, '0')}`,
  childExecutionId: `exe_${String(n).padStart(26, '0')}`,
  role: 'researcher',
  state,
  ...(title ? { title } : {}),
})
const turn = { intentId: 'intent-1', channelId: 'chat-1', messageId: 'msg-1', agentId: 'lead' }
const scope = { workspaceId: WORKSPACE, userId: 'me', now: () => '2026-12-19T00:00:00.000Z' }

const byJob = (store: LocalAgentStore, n: number) =>
  store
    .listTasks(WORKSPACE)
    .find((task) => task.job?.delegationId === job(n, 'running').delegationId)

function record(store: LocalAgentStore, jobs: readonly LocalLeadJob[]) {
  return recordLocalLeadJobTasks(store, scope, turn, jobs)
}

test('a persisted app binding is kept only for its original paired owner', () => {
  const binding = { taskWorkspaceId: 'app-workspace', taskWorkspaceOwnerId: 'owner-at-admission' }
  expect(taskProjectionWorkspace(binding, 'paired-workspace', 'owner-at-admission')).toBe(
    'app-workspace'
  )
  expect(
    taskProjectionWorkspace(binding, 'new-paired-workspace', 'different-owner')
  ).toBeUndefined()
  expect(
    taskProjectionWorkspace({ taskWorkspaceId: 'app-workspace' }, 'paired-workspace', 'me')
  ).toBeUndefined()
  expect(taskProjectionWorkspace(null, 'paired-workspace', 'me')).toBe('paired-workspace')
})

test('records each job once and moves it along the board as it runs', () => {
  const store = openLocalAgentStore(':memory:')
  stores.push(store)
  expect(record(store, [job(1, 'requested'), job(2, 'running', 'Compare PDF libraries')])).toBe(2)
  expect(record(store, [job(1, 'requested'), job(2, 'running', 'Compare PDF libraries')])).toBe(0)
  let [first, second] = [byJob(store, 1), byJob(store, 2)]
  expect(first).toMatchObject({
    agentId: 'lead',
    conversation: { channelId: 'chat-1', messageId: 'msg-1' },
    job: { intentId: 'intent-1', role: 'researcher', state: 'requested' },
    kind: 'chore',
    lifecycleState: 'queued',
    title: 'Researcher job',
  })
  expect(second).toMatchObject({ lifecycleState: 'in_progress', title: 'Compare PDF libraries' })

  expect(
    record(store, [job(1, 'awaiting_input', 'Find the export bug'), job(2, 'completed')])
  ).toBe(2)
  ;[first, second] = [byJob(store, 1), byJob(store, 2)]
  expect(first).toMatchObject({
    job: { state: 'awaiting_input' },
    lifecycleState: 'in_progress',
    title: 'Find the export bug',
    version: 2,
  })
  expect(second).toMatchObject({ lifecycleState: 'in_review', version: 2 })
})

test('a task the person finished keeps its place; malformed jobs are ignored', () => {
  const store = openLocalAgentStore(':memory:')
  stores.push(store)
  record(store, [job(3, 'running')])
  const [task] = store.listTasks(WORKSPACE)
  store.saveTask({ ...task!, lifecycleState: 'completed', version: 2 }, 1)
  expect(
    record(store, [job(3, 'awaiting_input'), { ...job(4, 'running'), delegationId: 'x' }])
  ).toBe(1)
  expect(store.listTasks(WORKSPACE)).toHaveLength(1)
  expect(store.listTasks(WORKSPACE)[0]).toMatchObject({
    job: { state: 'awaiting_input' },
    lifecycleState: 'completed',
  })
})

test('a task schedules a follow-up, fires it once, and drops waiting ones when done', () => {
  const store = openLocalAgentStore(':memory:')
  stores.push(store)
  record(store, [job(7, 'completed', 'Back up the tweet bot')])
  const context = {
    store,
    workspaceId: WORKSPACE,
    userId: 'me',
    agentIds: () => ['lead'],
    projectIds: () => [],
    channelExists: () => true,
    now: () => '2026-12-19T00:00:00.000Z',
  }
  const write = (action: string, version: number, body: unknown) =>
    localTaskRequest(context, [byJob(store, 7)!.id, action], 'POST', body, {
      'If-Match': String(version),
      'Idempotency-Key': crypto.randomUUID(),
    })
  const dueAt = '2026-12-19T03:30:00.000Z'
  const scheduled = write('follow-up', 1, { op: 'schedule', title: 'Check R2', dueAt })
  expect(scheduled.status).toBe(200)
  const followUpId = byJob(store, 7)!.followUps![0]!.id
  expect(byJob(store, 7)).toMatchObject({
    lifecycleState: 'in_review',
    followUps: [{ title: 'Check R2', dueAt, state: 'scheduled', author: 'person' }],
  })
  expect(write('follow-up', 2, { op: 'fire', followUpId }).status).toBe(200)
  expect(byJob(store, 7)).toMatchObject({
    lifecycleState: 'in_progress',
    followUps: [{ state: 'fired', firedAt: '2026-12-19T00:00:00.000Z' }],
  })
  expect(write('follow-up', 3, { op: 'fire', followUpId }).status).toBe(409)
  expect(write('follow-up', 3, { op: 'nope' }).status).toBe(400)
  write('follow-up', 3, { op: 'schedule', title: 'Check again', dueAt })
  expect(write('complete', 4, {}).status).toBe(200)
  expect(byJob(store, 7)!.followUps!.map((entry) => entry.state)).toEqual(['fired', 'cancelled'])
})

const boardOf = (store: LocalAgentStore) => ({
  store,
  workspaceId: WORKSPACE,
  userId: 'me',
  agentIds: () => ['lead'],
  projectIds: () => [],
  channelExists: () => true,
  now: () => '2026-12-19T00:00:00.000Z',
})

test('a job read again after it ended leaves its task where the person or a follow-up put it', () => {
  const store = openLocalAgentStore(':memory:')
  stores.push(store)
  const write = (n: number, action: string, body: unknown = {}) => {
    const task = byJob(store, n)!
    return localTaskRequest(boardOf(store), [task.id, action], 'POST', body, {
      'If-Match': String(task.version),
    }).status
  }
  record(store, [job(1, 'failed'), job(2, 'completed')])
  expect(byJob(store, 1)!.lifecycleState).toBe('cancelled')
  expect(write(1, 'review')).toBe(200)
  expect(
    write(2, 'follow-up', { op: 'schedule', title: 'Check R2', dueAt: '2026-12-19T03:30:00.000Z' })
  ).toBe(200)
  const followUpId = byJob(store, 2)!.followUps![0]!.id
  expect(write(2, 'follow-up', { op: 'fire', followUpId })).toBe(200)

  expect(record(store, [job(1, 'failed'), job(2, 'completed')])).toBe(0)
  expect(byJob(store, 1)!.lifecycleState).toBe('in_review')
  expect(byJob(store, 2)!.lifecycleState).toBe('in_progress')
})

test('a job titled as its role is written once, not on every read', () => {
  const store = openLocalAgentStore(':memory:')
  stores.push(store)
  record(store, [job(1, 'running', 'Researcher job')])
  expect(record(store, [job(1, 'running', 'Researcher job')])).toBe(0)
  expect(byJob(store, 1)!.version).toBe(1)
})

test('a job whose task is damaged leaves the record as it is', () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-damaged-job-'))
  const store = openLocalAgentStore(join(dir, 'store.sqlite'))
  const file = new Database(join(dir, 'store.sqlite'))
  try {
    record(store, [job(1, 'running', 'Compare PDF libraries')])
    file.run('UPDATE tasks SET summary = substr(summary, 1, 200)')
    const kept = file.query('SELECT summary FROM tasks').get()
    // The job goes on; nobody asked for its task to be replaced by a placeholder.
    expect(record(store, [job(1, 'completed', 'Compare PDF libraries'), job(2, 'running')])).toBe(1)
    expect(file.query('SELECT summary FROM tasks ORDER BY rowid LIMIT 1').get()).toEqual(kept)
  } finally {
    file.close()
    store.close()
    stores.splice(0)
    rmSync(dir, { recursive: true, force: true })
  }
})
