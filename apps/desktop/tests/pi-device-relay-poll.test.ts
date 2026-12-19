import { expect, test } from 'bun:test'
import { createRelayApprovalPoll } from '../shell/src/pi-device/relay-approval-poll'

test('idle and failed rounds back off to 30 seconds; activity restores five seconds', async () => {
  let now = 0
  let calls = 0
  let result: { approved: number; declined: number } | 'refused' = { approved: 0, declined: 0 }
  const poll = createRelayApprovalPoll({
    now: () => now,
    run: async () => {
      calls++
      return result
    },
  })
  for (now = 5_000; now <= 300_000; now += 5_000) await poll.tick()
  expect(calls).toBe(11)
  result = { approved: 1, declined: 0 }
  now = 335_000
  await poll.tick()
  now += 5_000
  await poll.tick()
  expect(calls).toBe(13)
  result = 'refused'
  now += 5_000
  await poll.tick()
  now += 5_000
  await poll.tick()
  expect(calls).toBe(14)
})

test('busy rounds do not overlap; stopped polls never restart after completion', async () => {
  let finish!: (result: { approved: number; declined: number }) => void
  let calls = 0
  const poll = createRelayApprovalPoll({
    now: () => 10_000,
    run: () => {
      calls++
      return new Promise((resolve) => {
        finish = resolve
      })
    },
  })
  const running = poll.tick()
  await poll.tick()
  expect(calls).toBe(1)
  poll.stop()
  finish({ approved: 0, declined: 0 })
  await running
  await poll.tick()
  expect(calls).toBe(1)
})

test('revocation exclusion delays the poll without touching its authority or cadence', async () => {
  let blocked = true
  let calls = 0
  const poll = createRelayApprovalPoll({
    blocked: () => blocked,
    run: async () => {
      calls++
      throw new Error('offline')
    },
  })
  await poll.tick()
  expect(calls).toBe(0)
  blocked = false
  await poll.tick()
  expect(calls).toBe(1)
  await poll.tick()
  expect(calls).toBe(1)
})

test('backoff is measured after completion and sampled by the five-second shell tick', async () => {
  let now = 5_000
  let calls = 0
  const poll = createRelayApprovalPoll({
    now: () => now,
    run: async () => {
      calls++
      now += 1
      return { approved: 0, declined: 0 }
    },
  })
  await poll.tick()
  now = 15_000
  await poll.tick()
  expect(calls).toBe(1)
  now = 20_000
  await poll.tick()
  expect(calls).toBe(2)
})

// adea#292: the person answers approvals in the app window, so idle rounds wait longer while it
// is in the background, and coming back to it runs a round at once.
test('idle rounds wait two minutes while nobody is at the window, and focus runs one at once', async () => {
  let now = 0
  let calls = 0
  let attended = false
  let result: { approved: number; declined: number } = { approved: 0, declined: 0 }
  const poll = createRelayApprovalPoll({
    now: () => now,
    attended: () => attended,
    run: async () => {
      calls++
      return result
    },
  })
  // The shell ticks every five seconds for ten minutes.
  for (now = 5_000; now <= 600_000; now += 5_000) await poll.tick()
  // 5 s, then every 120 s: was 23 rounds at the 30-second cap.
  expect(calls).toBe(5)
  // The person comes back: a round runs at once, and the attended cadence applies again.
  attended = true
  now = 601_000
  await poll.wake()
  expect(calls).toBe(6)
  // That round answers a session: the next one keeps the five-second pace even when the window is
  // left, since more may be waiting.
  result = { approved: 1, declined: 0 }
  now += 30_000
  await poll.tick()
  expect(calls).toBe(7)
  attended = false
  now += 5_000
  await poll.tick()
  expect(calls).toBe(8)
})

test('a wake while a round runs is kept for the next tick, never overlapping it', async () => {
  let finish!: (result: { approved: number; declined: number }) => void
  let calls = 0
  const poll = createRelayApprovalPoll({
    now: () => 10_000,
    attended: () => false,
    run: () => {
      calls++
      return new Promise((resolve) => {
        finish = resolve
      })
    },
  })
  const running = poll.tick()
  await poll.wake()
  expect(calls).toBe(1)
  finish({ approved: 0, declined: 0 })
  await running
  // The wake still counts: this tick runs at once, although an idle round just finished.
  void poll.tick()
  expect(calls).toBe(2)
  finish({ approved: 0, declined: 0 })
})

test('while this app window waits to be approved, rounds keep the active pace', async () => {
  let now = 0
  let calls = 0
  let eager = false
  const poll = createRelayApprovalPoll({
    now: () => now,
    attended: () => false,
    eager: () => eager,
    run: async () => {
      calls++
      return { approved: 0, declined: 0 }
    },
  })
  for (now = 5_000; now <= 60_000; now += 5_000) await poll.tick()
  const idleCalls = calls
  expect(idleCalls).toBeLessThan(5)
  // The window registered its own session: the next rounds run every five seconds again.
  eager = true
  for (now = 65_000; now <= 90_000; now += 5_000) await poll.tick()
  expect(calls - idleCalls).toBeGreaterThanOrEqual(5)
})
