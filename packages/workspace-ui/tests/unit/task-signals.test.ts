import { expect, test } from 'bun:test'
import type { TaskSummary } from '@adea-ai/types'

import {
  readTaskSignals,
  type SettledTaskSignals,
  type TaskSignalsPort,
} from '../../src/task-signals'

const task = (channelId: string, extra: Partial<TaskSummary> = {}) =>
  ({
    id: `task-${channelId}`,
    lifecycleState: 'in_progress',
    conversation: { channelId },
    version: 1,
    ...extra,
  }) as TaskSummary

const turns = (channels: string[] = []) => ({
  leadTurns: channels.map((channelId) => ({ channelId })),
})

function port(input: { awaiting?: string[]; active?: string[]; latest?: Record<string, string> }) {
  const read: string[] = []
  const client = {
    getAwaitingLeadTurns: async () => turns(input.awaiting),
    getActiveLeadTurns: async () => turns([...(input.active ?? []), ...(input.awaiting ?? [])]),
    getChannelLeadTurns: async (_workspace: string, channelId: string) => {
      read.push(channelId)
      const state = input.latest?.[channelId]
      if (state === 'refused') throw new Error('offline')
      return { leadTurns: state ? [{ state }] : [] }
    },
  } as unknown as TaskSignalsPort
  return { client, read }
}

test('two workspace reads name waiting and live turns; only the rest are read one by one', async () => {
  const { client, read } = port({
    awaiting: ['asks'],
    active: ['runs'],
    latest: { ended: 'completed', broke: 'failed' },
  })
  const tasks = ['asks', 'runs', 'ended', 'broke'].map((channel) => task(channel))
  const signals = await readTaskSignals(client, 'w', tasks)
  expect(Object.fromEntries(signals)).toEqual({
    asks: 'awaiting_input',
    runs: 'running',
    ended: 'completed',
    broke: 'stopped',
  })
  expect(read.toSorted()).toEqual(['broke', 'ended'])
})

test('nothing in progress reads nothing', async () => {
  const client = new Proxy({} as TaskSignalsPort, {
    get: () => {
      throw new Error('no read expected')
    },
  })
  const tasks = [
    task('a', { lifecycleState: 'queued' }),
    task('b', { job: { state: 'running' } as TaskSummary['job'] }),
  ]
  expect((await readTaskSignals(client, 'w', tasks)).size).toBe(0)
})

test('an ended turn is read once, until its task moves or its turn runs again', async () => {
  const settled: SettledTaskSignals = new Map()
  const { client, read } = port({ latest: { a: 'completed' } })
  await readTaskSignals(client, 'w', [task('a')], settled)
  await readTaskSignals(client, 'w', [task('a')], settled)
  expect(read).toEqual(['a'])
  await readTaskSignals(client, 'w', [task('a', { version: 2 })], settled)
  expect(read).toEqual(['a', 'a'])
  const again = await readTaskSignals(port({ active: ['a'] }).client, 'w', [task('a')], settled)
  expect(again.get('a')).toBe('running')
  expect(settled.has('a')).toBe(false)
})

test('a conversation that cannot be read leaves its task to its own record', async () => {
  const { client } = port({ latest: { a: 'refused' } })
  expect((await readTaskSignals(client, 'w', [task('a')])).has('a')).toBe(false)
})
