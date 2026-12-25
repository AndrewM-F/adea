// Cancelling a task says its agent stops, so the turn working on it is stopped too.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { TaskSummary } from '@adea-ai/types'

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { cancelTaskAndTurn } = await import('../../src/stop-cancelled-task')
const { taskPrompt } = await import('../../src/task-agent-runner')
const { until } = await import('./until')

beforeEach(() => {
  // Another file's toast may still arrive after its own tests ended.
  clearRecordedToasts()
  GlobalRegistrator.register()
})
afterEach(async () => {
  clearRecordedToasts()
  await GlobalRegistrator.unregister()
})

const task = (over: Record<string, unknown> = {}) =>
  ({
    id: 't1',
    workspaceId: 'w',
    lifecycleState: 'in_progress',
    conversation: { channelId: 'c1' },
    ...over,
  }) as unknown as TaskSummary

function host(
  turns: readonly { intentId: string; state: string; messageId?: string }[],
  stop = async () => ({}),
  messages: readonly { id: string; bodyText: string }[] = []
) {
  const calls: string[] = []
  const client = {
    listMessages: async () => ({ messages }),
    getChannelLeadTurns: async () => {
      calls.push('read')
      return { leadTurns: turns }
    },
    cancelLeadTurn: async (_workspace: string, intentId: string) => {
      calls.push(`stop ${intentId}`)
      return stop()
    },
  } as never
  const cancel = (entry: TaskSummary) =>
    cancelTaskAndTurn(client, entry, async () => {
      calls.push('cancel')
    })
  return { calls, cancel }
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 5))

test('the task is cancelled first, then its running turn', async () => {
  const { calls, cancel } = host([
    { intentId: 'waiting', state: 'completed' },
    { intentId: 'running', state: 'running' },
  ])
  await cancel(task())
  await until(() => calls.length === 3, 'the stop')
  expect(calls).toEqual(['cancel', 'read', 'stop running'])
  expect(recordedTitles()).toEqual([])
})

test('the turn this device started for the task is the one stopped in a shared conversation', async () => {
  localStorage.setItem(
    'adea.task-runs.v1',
    JSON.stringify({ w: [{ taskId: 't1', channelId: 'c1', intentId: 'own' }] })
  )
  const { calls, cancel } = host([
    { intentId: 'other', state: 'running' },
    { intentId: 'own', state: 'running' },
  ])
  await cancel(task())
  await until(() => calls.length === 3, 'the stop')
  expect(calls.at(-1)).toBe('stop own')
})

test('on a device that did not start it, the task’s own turn is found among several', async () => {
  const turns = [
    { intentId: 'question', state: 'running', messageId: 'm2' },
    { intentId: 'work', state: 'running', messageId: 'm1' },
  ]
  const messages = [
    { id: 'm1', bodyText: taskPrompt(task({ title: 'Ship it' })) },
    { id: 'm2', bodyText: 'What is left?' },
  ]
  const found = host(turns, undefined, messages)
  await found.cancel(task({ title: 'Ship it' }))
  await until(() => found.calls.length === 3, 'the stop')
  expect(found.calls.at(-1)).toBe('stop work')
  const checked = host(turns)
  await checked.cancel(task({ followUps: [{ id: 'f', intentId: 'work', state: 'fired' }] }))
  await until(() => checked.calls.length === 3, 'the stop')
  expect(checked.calls.at(-1)).toBe('stop work')
  // None is known to be the task's: none is stopped in its place, and the person is told.
  const unknown = host(turns)
  await unknown.cancel(task({ title: 'Ship it' }))
  await until(() => recordedTitles().length === 1, 'the notice')
  expect(unknown.calls).toEqual(['cancel', 'read'])
})

test('another turn in a shared conversation is never stopped in place of the task’s own', async () => {
  localStorage.setItem(
    'adea.task-runs.v1',
    JSON.stringify({ w: [{ taskId: 't1', channelId: 'c1', intentId: 'own' }] })
  )
  const ended = host([
    { intentId: 'question', state: 'running' },
    { intentId: 'own', state: 'completed' },
  ])
  await ended.cancel(task())
  // Older than the newest turns read: asked for by its name.
  const older = host([{ intentId: 'question', state: 'running' }])
  await older.cancel(task())
  // Its own turn stopped before: what the person started since in its conversation is the work.
  localStorage.setItem(
    'adea.task-runs.v1',
    JSON.stringify({ w: [{ taskId: 't1', channelId: 'c1', intentId: 'own', stopped: true }] })
  )
  const resumed = host([
    { intentId: 'resumed', state: 'running' },
    { intentId: 'own', state: 'failed' },
  ])
  await resumed.cancel(task())
  await settled()
  expect(resumed.calls.at(-1)).toBe('stop resumed')
  expect(ended.calls).toEqual(['cancel', 'read'])
  expect(older.calls).toEqual(['cancel', 'read', 'stop own'])
})

test('nothing is stopped for a task that was not running, a job, or a finished turn', async () => {
  const running = host([{ intentId: 'running', state: 'running' }])
  await running.cancel(task({ lifecycleState: 'queued' }))
  await running.cancel(task({ conversation: {} }))
  await running.cancel(task({ job: { delegationId: 'd', role: 'Reviewer', state: 'running' } }))
  const ended = host([{ intentId: 'done', state: 'completed' }])
  await ended.cancel(task())
  await settled()
  expect(running.calls).toEqual(['cancel', 'cancel', 'cancel'])
  expect(ended.calls).toEqual(['cancel', 'read'])
})

test('a machine that cannot be asked keeps the task cancelled and says so', async () => {
  const { cancel } = host([{ intentId: 'running', state: 'running' }], async () => {
    throw new Error('offline')
  })
  await cancel(task())
  await until(() => recordedTitles().length === 1, 'the notice')
  expect(recordedTitles()[0]).toContain('may keep working until its machine is back online')
})
