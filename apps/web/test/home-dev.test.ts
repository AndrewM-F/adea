import { afterEach, expect, jest, test } from 'bun:test'
import type { HomeDevAttention, HomeDevSnapshot } from '@adea-ai/dev-view/home-sources'
import { createRoot, createSignal, flush } from 'solid-js'
import { createHomeDev } from '../src/lib/home-dev'

const waits = (...ids: string[]): HomeDevSnapshot => ({
  targets: new Map(),
  attention: ids.map((id) => ({ id, runtimeSessionId: id }) as HomeDevAttention),
})

/** Lets the reads that were answered land. */
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0))
  flush()
}

afterEach(() => {
  jest.useRealTimers()
})

function setup(open: boolean) {
  const reads: {
    attentionOnly: boolean
    answer: (snapshot: HomeDevSnapshot) => void
    sessions: (snapshot: HomeDevSnapshot) => void
  }[] = []
  const [waiting, setWaiting] = createSignal('')
  const [notificationsOpen, setNotificationsOpen] = createSignal(false)
  const { dev, dispose } = createRoot((stop) => ({
    dev: createHomeDev({
      workspaceId: () => 'w1',
      homeOpen: () => open,
      notificationsOpen,
      waiting,
      runtimeStatus: () => 'ready',
      read: ({ attentionOnly, onSessions }) =>
        new Promise((answer) => reads.push({ attentionOnly, answer, sessions: onSessions })),
    }),
    dispose: stop,
  }))
  flush()
  const report = (ids: string) => {
    setWaiting(ids)
    flush()
  }
  const notifications = (shown: boolean) => {
    setNotificationsOpen(shown)
    flush()
  }
  return {
    reads,
    report,
    notifications,
    dispose,
    snapshot: dev.snapshot,
    shown: () => dev.snapshot()?.attention?.map((item) => item.id),
  }
}

/** Lets answers land with the timers faked. */
const land = async () => {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
  flush()
}

/** Time passes, with the answers and polls of each moment in turn. */
const pass = async (ms: number) => {
  for (let past = 0; past < ms; past += 10_000) {
    jest.advanceTimersByTime(10_000)
    await land()
  }
}

const pulls = (id: string): HomeDevSnapshot => ({
  targets: new Map(),
  pullRequests: { state: 'connected', rows: [{ id, title: id }] },
})

test('a session that stops waiting in Dev view leaves the notifications at once', async () => {
  const { reads, report, shown, dispose } = setup(false)
  report('s1')
  reads.at(-1)!.answer(waits('s1'))
  await settle()
  expect(shown()).toEqual(['s1'])

  // Removed, ended or answered there: the sidebar's dot goes, and the bell's with it.
  const before = reads.length
  report('')
  expect(reads).toHaveLength(before + 1)
  expect(reads.at(-1)!.attentionOnly).toBe(true)
  reads.at(-1)!.answer(waits())
  await settle()
  expect(shown()).toEqual([])
  dispose()
})

test('a read from before the session stopped waiting does not bring it back', async () => {
  const { reads, report, shown, dispose } = setup(false)
  report('s1')
  report('')
  reads.at(-1)!.answer(waits())
  await settle()
  reads.at(-2)!.answer(waits('s1'))
  await settle()
  expect(shown()).toEqual([])
  dispose()
})

test('with Home open a change of what waits asks no forge again', () => {
  const { reads, report, dispose } = setup(true)
  report('s1')
  expect(reads).toHaveLength(1)
  dispose()
})

test('a wait the person saw does not come back while its end is read', async () => {
  const { reads, report, shown, dispose } = setup(false)
  report('s1,s2')
  reads.at(-1)!.answer(waits('s1', 's2', 's3'))
  await settle()
  // Answered there. Dev view forgets that it was seen, so the last read's item would show again.
  report('s2')
  expect(shown()).toEqual(['s2', 's3'])

  // What waits could not be read: the wait that ended stays away.
  reads.at(-1)!.answer({ targets: new Map() })
  await settle()
  expect(shown()).toEqual(['s2', 's3'])

  // It waits again with Dev view closed: only the read knows.
  report('')
  reads.at(-1)!.answer(waits('s1'))
  await settle()
  expect(shown()).toEqual(['s1'])
  dispose()
})

test('a first read that throws is a failure, not nothing running', async () => {
  const { dev, dispose } = createRoot((stop) => ({
    dev: createHomeDev({
      workspaceId: () => 'w1',
      homeOpen: () => true,
      notificationsOpen: () => false,
      waiting: () => '',
      runtimeStatus: () => 'ready',
      read: () => Promise.reject(new Error('gone')),
    }),
    dispose: stop,
  }))
  flush()
  await settle()
  expect(dev.snapshot()).toMatchObject({
    sessionsFailed: true,
    pullRequests: { state: 'unread' },
  })
  expect(dev.sessionsRead()).toBe(true)
  dispose()
})

test('with Home open a wait that ended stays away when the pull requests land', async () => {
  const { reads, report, shown, dispose } = setup(true)
  report('s1,s2')
  reads[0]!.sessions(waits('s1', 's2'))
  flush()
  expect(shown()).toEqual(['s1', 's2'])
  report('s2')
  expect(shown()).toEqual(['s2'])
  // The forges answered; the waits beside them are from before s1 ended.
  reads[0]!.answer(waits('s1', 's2'))
  await settle()
  expect(shown()).toEqual(['s2'])
  dispose()
})

test('a read that never answers does not end the polling, and its late answer is not laid over a newer one', async () => {
  jest.useFakeTimers()
  const { reads, shown, snapshot, dispose } = setup(true)
  // The shell is slow, not gone: nothing is asked twice meanwhile.
  await pass(90_000)
  expect(reads).toHaveLength(1)
  await pass(60_000)
  expect(reads).toHaveLength(2)

  // Late, and still the newest there is.
  reads[0]!.answer(waits('s1'))
  await land()
  expect(shown()).toEqual(['s1'])
  reads[1]!.sessions(waits('s2'))
  await land()
  expect(shown()).toEqual(['s2'])
  reads[1]!.answer({ ...waits('s2'), ...pulls('new') })
  await land()
  expect(snapshot()?.pullRequests).toMatchObject({ rows: [{ id: 'new' }] })
  dispose()
})

test('late sessions do not replace newer ones, and the pull requests beside them still show', async () => {
  jest.useFakeTimers()
  const { reads, shown, snapshot, dispose } = setup(true)
  await pass(150_000)
  expect(reads).toHaveLength(2)
  reads[1]!.sessions(waits('s2'))
  await land()
  // Only the forges of the first read answered, and nothing newer is shown for them.
  reads[0]!.answer({ ...waits('s1'), ...pulls('first') })
  await land()
  expect(shown()).toEqual(['s2'])
  expect(snapshot()?.pullRequests).toMatchObject({ rows: [{ id: 'first' }] })
  dispose()
})

test('opening Notifications over Home reads once, and closing them reads nothing', async () => {
  const { reads, shown, notifications, dispose } = setup(true)
  reads[0]!.answer(waits('s1'))
  await settle()
  notifications(true)
  expect(reads).toHaveLength(2)
  // Closed before the forges answered: that read still lands.
  notifications(false)
  expect(reads).toHaveLength(2)
  reads[1]!.answer(waits('s1', 's2'))
  await settle()
  expect(shown()).toEqual(['s1', 's2'])
  notifications(true)
  expect(reads).toHaveLength(3)
  dispose()
})
