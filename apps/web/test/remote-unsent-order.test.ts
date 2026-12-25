// Messages written without a network keep their order (adea#432).
import { afterAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { UnsentMessage } from '../src/lib/offline/store'

GlobalRegistrator.register({ url: 'http://localhost/agents/ws-1/ch-1' })

let kept: UnsentMessage[] = []
void mock.module('../src/lib/offline/current', () => ({
  outboxChanges: () => 0,
  offlineStore: () => ({
    unsent: async () => [...kept],
    queue: async (message: UnsentMessage) => {
      kept.push(message)
      return true
    },
    dequeue: async (id: string) => {
      kept = kept.filter(({ submission }) => submission.idempotencyKey !== id)
    },
  }),
}))
const { createRoot, flush } = await import('solid-js')
const { publishMachineSelection } = await import('@adea-ai/workspace-ui/machine-selection')
const { reportOffline, reportOnline } = await import('../src/lib/offline/status')
const { useUnsentMessages } = await import('../src/components/remote/offline/unsent-messages')

afterAll(() => GlobalRegistrator.unregister())

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 5))
  flush()
}
const typed = (id: string) => ({
  submission: { artifactIds: [], bodyText: id, idempotencyKey: id, mentions: [] },
})

test('a message typed while others wait goes behind them', async () => {
  let unsent!: ReturnType<typeof useUnsentMessages>
  const dispose = createRoot((stop) => {
    unsent = useUnsentMessages({ workspaceId: 'ws-1', channelId: 'ch-1' }, () => true)
    return stop
  })
  flush()
  await settle()
  // Nothing waits: it goes out at once, as always.
  expect(await unsent.hold(typed('first'))).toBe(false)
  reportOffline()
  flush()
  expect(await unsent.keep(typed('first'), new TypeError('No network'))).toBe(true)
  await settle()
  expect(await unsent.hold(typed('second'))).toBe(true)
  reportOnline()
  await settle()
  const sent: (string | undefined)[] = []
  for (let turn = 0; turn < 2; turn += 1) {
    sent.push(unsent.submission()?.submission.idempotencyKey)
    unsent.settled()
    await settle()
  }
  expect(sent).toEqual(['first', 'second'])
  expect(await unsent.hold(typed('third'))).toBe(false)
  dispose()
})

test('a message waits until the machine Octy runs on is known', async () => {
  // Reaching the machine failed on this page load, which says nothing about where Octy runs.
  const message = {
    ...typed('late'),
    workspaceId: 'ws-1',
    channelId: 'ch-1',
    machineId: 'mac',
    queuedAt: Date.now(),
  }
  kept = [message]
  let unsent!: ReturnType<typeof useUnsentMessages>
  const dispose = createRoot((stop) => {
    unsent = useUnsentMessages({ workspaceId: 'ws-1', channelId: 'ch-1' }, () => true)
    return stop
  })
  flush()
  await settle()
  await settle()
  expect(kept).toEqual([message])
  expect(unsent.submission()).toBeUndefined()
  publishMachineSelection('ws-1', {
    machines: [],
    choice: { machine: { deviceId: 'mac' } },
  } as never)
  await settle()
  expect(unsent.submission()?.submission.idempotencyKey).toBe('late')
  dispose()
})
