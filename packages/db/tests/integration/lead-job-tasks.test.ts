import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { ensureWorkspaceLead } from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createDirectAgentTopic, requireVisibleTask } from '../../src/conversations'
import { classifyWorkspaceEventsForUser } from '../../src/event-visibility'
import { listWorkspaceEventsAfter } from '../../src/event-log'
import { createTemporaryUserSession } from '../../src/identity'
import { createLeadTurn } from '../../src/lead-turns'
import { exportPortableWorkspace } from '../../src/portable-export'
import { workspaceEvents, workspaceMemberships } from '../../src/schema'
import { searchWorkspaceForUser } from '../../src/search'
import {
  completeTask,
  createTask,
  getTaskForUser,
  leadJobSealedNames,
  leadJobTaskId,
  listTasksForUser,
  recordLeadJobTasks,
  setTaskFollowUp,
  type LeadJobObservation,
} from '../../src/tasks'
import {
  formatSealedText,
  leadJobLifecycle,
  leadJobTitle,
  type SealedTextField,
} from '@adea-ai/types'
import { createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedPrompt } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL
const write = (version: number) => ({
  expectedVersion: version,
  idempotencyKey: crypto.randomUUID(),
  requestId: crypto.randomUUID(),
})
const delegation = (n: number) => `dlg_${String(n).padStart(26, '0')}`
const execution = (n: number) => `exe_${String(n).padStart(26, '0')}`
const seal = (field: SealedTextField, recordId: string) =>
  formatSealedText({
    field,
    recordId,
    ckv: 1,
    nonce: 'n'.repeat(16),
    ciphertext: 'Y'.repeat(40),
  })
const job = (
  n: number,
  state: LeadJobObservation['state'],
  title?: string
): LeadJobObservation => ({
  delegationId: delegation(n),
  childExecutionId: execution(n),
  role: 'reviewer',
  state,
  ...(title ? { title } : {}),
})

test('a job sits on the board by its state', () => {
  expect(leadJobLifecycle('requested')).toBe('queued')
  expect(leadJobLifecycle('running')).toBe('in_progress')
  expect(leadJobLifecycle('awaiting_input')).toBe('in_progress')
  expect(leadJobLifecycle('manual_intervention')).toBe('in_progress')
  expect(leadJobLifecycle('completed')).toBe('in_review')
  expect(leadJobLifecycle('failed')).toBe('cancelled')
  expect(leadJobTitle({ role: 'code_reviewer' })).toBe('Code reviewer job')
  expect(leadJobTitle({ role: 'r', title: '  Check   the\nexport  ' })).toBe('Check the export')
  expect(leadJobTitle({ role: 'r', title: 'x'.repeat(200) })).toHaveLength(120)
})

describe.skipIf(!connectionUrl)('every job the lead spins off is a Task', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  async function fixture() {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `lead-job-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      owner: owner.principal,
      name: 'Lead jobs',
      idempotencyKey: crypto.randomUUID(),
    })
    const lead = await ensureWorkspaceLead(connection.db, workspace.id, owner.principal)
    const topic = await createDirectAgentTopic(
      connection.db,
      workspace.id,
      lead.id,
      owner.principal,
      { title: 'Main chat', idempotencyKey: crypto.randomUUID() }
    )
    const admitted = await createLeadTurn(connection.db, workspace.id, topic.id, owner.principal, {
      ...sealedPrompt('Research the export bug'),
      idempotencyKey: crypto.randomUUID(),
    } as never)
    return { owner, workspace, topic, lead, intentId: admitted.leadTurn.intentId }
  }

  test('records each job once on the asking conversation and moves it as it runs', async () => {
    const f = await fixture()
    const record = async (jobs: readonly LeadJobObservation[]) =>
      (await recordLeadJobTasks(connection.db, f.workspace.id, f.owner.principal, f.intentId, jobs))
        .changed

    expect(
      await record([job(1, 'running', 'Find why Safari export fails'), job(2, 'requested')])
    ).toBe(2)
    // The same observation again changes nothing.
    expect(
      await record([job(1, 'running', 'Find why Safari export fails'), job(2, 'requested')])
    ).toBe(0)
    let listed = await listTasksForUser(connection.db, f.workspace.id, f.owner.principal)
    const first = listed.find((task) => task.job?.delegationId === delegation(1))!
    expect(first).toMatchObject({
      agentId: f.lead.id,
      conversation: { channelId: f.topic.id },
      controlPlaneExecutionRef: execution(1),
      job: { intentId: f.intentId, role: 'reviewer', state: 'running' },
      kind: 'chore',
      lifecycleState: 'in_progress',
      title: 'Find why Safari export fails',
    })
    expect(listed.find((task) => task.job?.delegationId === delegation(2))).toMatchObject({
      lifecycleState: 'queued',
      title: 'Reviewer job',
    })

    // Needs input keeps it in progress; a title that arrives later replaces the role's.
    expect(await record([job(1, 'awaiting_input'), job(2, 'running', 'Check the PDF path')])).toBe(
      2
    )
    listed = await listTasksForUser(connection.db, f.workspace.id, f.owner.principal)
    expect(listed.find((task) => task.job?.delegationId === delegation(1))).toMatchObject({
      job: { state: 'awaiting_input' },
      lifecycleState: 'in_progress',
    })
    expect(listed.find((task) => task.job?.delegationId === delegation(2))).toMatchObject({
      lifecycleState: 'in_progress',
      title: 'Check the PDF path',
    })

    // A finished job waits for review, a failed one is cancelled, and the board hears each move.
    expect(await record([job(1, 'completed'), job(2, 'failed')])).toBe(2)
    expect(
      (await getTaskForUser(connection.db, f.workspace.id, first.id, f.owner.principal))
        ?.lifecycleState
    ).toBe('in_review')
    const events = await connection.db
      .select({ eventType: workspaceEvents.eventType })
      .from(workspaceEvents)
      .where(eq(workspaceEvents.workspaceId, f.workspace.id))
    expect(events.map((event) => event.eventType)).toEqual(
      expect.arrayContaining([
        'task.created',
        'task.in_progress',
        'task.in_review',
        'task.cancelled',
      ])
    )

    // An answer read before the job ended and landing after it moves nothing back.
    expect(await record([job(1, 'running'), job(2, 'awaiting_input')])).toBe(0)
    expect(
      await getTaskForUser(connection.db, f.workspace.id, first.id, f.owner.principal)
    ).toMatchObject({ job: { state: 'completed' }, lifecycleState: 'in_review' })
  })

  test('a job is named as the person’s device sealed it, for that job alone', async () => {
    const f = await fixture()
    const namesFor = (n: number) => {
      const id = leadJobTaskId(f.workspace.id, delegation(n))
      return { title: seal('task-title', id), objective: seal('task-objective', id) }
    }
    const read = (n: number, value: unknown) =>
      leadJobSealedNames(f.workspace.id, delegation(n), value)
    expect(read(4, namesFor(4))).toEqual(namesFor(4))
    expect(read(4, namesFor(5))).toBeUndefined()
    expect(read(4, { title: 'Readable', objective: 'Readable' })).toBeUndefined()

    const record = (jobs: readonly LeadJobObservation[]) =>
      recordLeadJobTasks(connection.db, f.workspace.id, f.owner.principal, f.intentId, jobs)
    await record([{ ...job(4, 'running'), sealed: namesFor(4) }, job(5, 'running')])
    // Its title arrives with a later read.
    expect((await record([{ ...job(5, 'running'), sealed: namesFor(5) }])).changed).toBe(1)
    expect((await record([{ ...job(5, 'running'), sealed: namesFor(5) }])).changed).toBe(0)
    const listed = await listTasksForUser(connection.db, f.workspace.id, f.owner.principal)
    for (const n of [4, 5])
      expect(listed.find((task) => task.job?.delegationId === delegation(n))).toMatchObject({
        id: leadJobTaskId(f.workspace.id, delegation(n)),
        ...namesFor(n),
      })
  })

  test('a task the person finished keeps its place while the job reports on', async () => {
    const f = await fixture()
    await recordLeadJobTasks(connection.db, f.workspace.id, f.owner.principal, f.intentId, [
      job(3, 'running'),
    ])
    const [task] = await listTasksForUser(connection.db, f.workspace.id, f.owner.principal)
    await completeTask(connection.db, f.workspace.id, task!.id, f.owner.principal, {
      expectedVersion: task!.version,
      idempotencyKey: crypto.randomUUID(),
      requestId: crypto.randomUUID(),
    })
    await recordLeadJobTasks(connection.db, f.workspace.id, f.owner.principal, f.intentId, [
      job(3, 'awaiting_input'),
    ])
    expect(
      await getTaskForUser(connection.db, f.workspace.id, task!.id, f.owner.principal)
    ).toMatchObject({ lifecycleState: 'completed', job: { state: 'awaiting_input' } })
  })

  test('many jobs at once cost what one does, one event each, in the order observed', async () => {
    const f = await fixture()
    const record = async (jobs: readonly LeadJobObservation[]) =>
      (await recordLeadJobTasks(connection.db, f.workspace.id, f.owner.principal, f.intentId, jobs))
        .changed
    const statements: string[] = []
    connection.client.options.debug = (_connection, query) => {
      if (!query.includes('pg_catalog')) statements.push(query)
    }
    try {
      const numbers = [18, 11, 17, 12, 16, 13, 15, 14]
      // A job named twice in one observation is still one task, as it was first named.
      expect(await record([...numbers.map((n) => job(n, 'running')), job(11, 'completed')])).toBe(8)
      // The first look, begin, membership, turn, rows, insert, the events' three, commit.
      expect(statements).toHaveLength(10)
      const events = await connection.db
        .select({ payload: workspaceEvents.payload, type: workspaceEvents.eventType })
        .from(workspaceEvents)
        .where(eq(workspaceEvents.workspaceId, f.workspace.id))
        .orderBy(workspaceEvents.workspaceSequence)
      const listed = await listTasksForUser(connection.db, f.workspace.id, f.owner.principal)
      expect(listed.every((task) => task.lifecycleState === 'in_progress')).toBe(true)
      const ids = new Map(listed.map((task) => [task.job?.delegationId, task.id]))
      expect(
        events
          .filter(({ type }) => type === 'task.created')
          .map(({ payload }) => (payload as { taskId: string }).taskId)
      ).toEqual(numbers.map((n) => ids.get(delegation(n))!))
      // Two windows see the same turn's new jobs at once: still one task and one event a job.
      const seen = [21, 22, 23].map((n) => job(n, 'running'))
      const recorded = await Promise.all([record(seen), record(seen)])
      expect(recorded.toSorted()).toEqual([0, 3])
      expect(await listTasksForUser(connection.db, f.workspace.id, f.owner.principal)).toHaveLength(
        11
      )
    } finally {
      connection.client.options.debug = false
    }
  })

  test('ignores malformed jobs and refuses a turn from another workspace', async () => {
    const f = await fixture()
    const other = await fixture()
    expect(
      await recordLeadJobTasks(connection.db, f.workspace.id, f.owner.principal, f.intentId, [
        { ...job(4, 'running'), delegationId: 'nope' },
      ])
    ).toMatchObject({ changed: 0 })
    await expect(
      recordLeadJobTasks(connection.db, f.workspace.id, f.owner.principal, other.intentId, [
        job(5, 'running'),
      ])
    ).rejects.toThrow('Task unavailable')
  })
  test('a task schedules a follow-up, fires it once, and drops waiting ones when done', async () => {
    const f = await fixture()
    await recordLeadJobTasks(connection.db, f.workspace.id, f.owner.principal, f.intentId, [
      job(6, 'completed', 'Back up the tweet bot'),
    ])
    const [task] = await listTasksForUser(connection.db, f.workspace.id, f.owner.principal)
    const dueAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    const scheduled = await setTaskFollowUp(
      connection.db,
      f.workspace.id,
      task!.id,
      f.owner.principal,
      { op: 'schedule', title: 'Check the first backup in R2', dueAt, author: 'agent' },
      write(task!.version)
    )
    expect(scheduled).toMatchObject({
      lifecycleState: 'in_review',
      followUps: [{ title: 'Check the first backup in R2', dueAt, state: 'scheduled' }],
    })
    const followUpId = scheduled.followUps![0]!.id
    const fired = await setTaskFollowUp(
      connection.db,
      f.workspace.id,
      task!.id,
      f.owner.principal,
      { op: 'fire', followUpId },
      write(scheduled.version)
    )
    expect(fired.lifecycleState).toBe('in_progress')
    expect(fired.followUps![0]).toMatchObject({ state: 'fired' })
    // Fired once: a second runner's fire, on the version it read, is refused.
    await expect(
      setTaskFollowUp(
        connection.db,
        f.workspace.id,
        task!.id,
        f.owner.principal,
        { op: 'fire', followUpId },
        write(scheduled.version)
      )
    ).rejects.toThrow('Task version conflict')
    await expect(
      setTaskFollowUp(
        connection.db,
        f.workspace.id,
        task!.id,
        f.owner.principal,
        { op: 'fire', followUpId },
        write(fired.version)
      )
    ).rejects.toThrow('Task follow-up conflict')

    const again = await setTaskFollowUp(
      connection.db,
      f.workspace.id,
      task!.id,
      f.owner.principal,
      { op: 'schedule', title: 'Check again tomorrow', dueAt },
      write(fired.version)
    )
    const done = await completeTask(
      connection.db,
      f.workspace.id,
      task!.id,
      f.owner.principal,
      write(again.version)
    )
    expect(done.followUps?.map((entry) => entry.state)).toEqual(['fired', 'cancelled'])
  })

  test.each(['member', 'admin'] as const)(
    'a job is on the board only for people who can read its conversation (%s)',
    async (role) => {
      const f = await fixture()
      const other = await createTemporaryUserSession(connection.db, {
        credentialDigest: `lead-job-${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 60_000),
      })
      await connection.db
        .insert(workspaceMemberships)
        .values({ role, userId: other.principal.userId, workspaceId: f.workspace.id })
      await recordLeadJobTasks(connection.db, f.workspace.id, f.owner.principal, f.intentId, [
        job(7, 'running', 'Compare the quarterly forecast'),
      ])
      const [task] = await listTasksForUser(connection.db, f.workspace.id, f.owner.principal)
      const shared = await createTask(
        connection.db,
        f.workspace.id,
        f.owner.principal,
        { title: 'Publish the quarterly forecast', objective: 'For everyone' },
        { idempotencyKey: crypto.randomUUID(), requestId: crypto.randomUUID() }
      )
      const seen = async (principal: typeof f.owner.principal) => ({
        events: (await classifyWorkspaceEventsForUser(
          connection.db,
          f.workspace.id,
          principal.userId,
          (await listWorkspaceEventsAfter(connection.db, f.workspace.id, 0)).filter(
            (event) => event.aggregateType === 'task'
          )
        ))!.map((delivery) => delivery.kind),
        exported: JSON.stringify(
          await exportPortableWorkspace(connection.db, { principal, workspaceId: f.workspace.id })
        ).includes('Compare the quarterly forecast'),
        found: (
          await searchWorkspaceForUser(connection.db, f.workspace.id, principal, 'quarterly')
        ).results.map((result) => result.id),
        listed: (await listTasksForUser(connection.db, f.workspace.id, principal)).map(
          (entry) => entry.id
        ),
        read: (await getTaskForUser(connection.db, f.workspace.id, task!.id, principal))?.id,
      })

      const own = await seen(f.owner.principal)
      expect(own.events).toEqual(['deliver', 'deliver'])
      expect(own.exported).toBe(true)
      expect(own.found.toSorted()).toEqual([task!.id, shared.id].toSorted())
      expect(own.listed).toEqual([task!.id, shared.id])
      expect(own.read).toBe(task!.id)

      expect(await seen(other.principal)).toEqual({
        events: ['withheld', 'deliver'],
        exported: false,
        found: [shared.id],
        listed: [shared.id],
        read: undefined,
      })
      await expect(
        completeTask(connection.db, f.workspace.id, task!.id, other.principal, write(task!.version))
      ).rejects.toThrow('Task unavailable')
      await expect(
        requireVisibleTask(connection.db, f.workspace.id, task!.id, other.principal)
      ).rejects.toThrow('Task unavailable')
    }
  )
})
