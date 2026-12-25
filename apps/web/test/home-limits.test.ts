import { afterEach, expect, jest, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'
import type { UsageLimitAccount } from '@adea-ai/workspace-ui/platform'
import { createHomeLimits } from '../src/lib/home-limits'

const account = (provider: string) => ({ provider }) as unknown as UsageLimitAccount

/** Lets the reads that were answered land. */
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0))
  flush()
}

afterEach(() => {
  jest.useRealTimers()
})

function setup() {
  const answers: ((accounts: readonly UsageLimitAccount[]) => void)[] = []
  const service = {
    read: () => new Promise<readonly UsageLimitAccount[]>((resolve) => answers.push(resolve)),
  }
  const [settingsOpen, setSettingsOpen] = createSignal(false)
  const { limits, dispose } = createRoot((stop) => ({
    limits: createHomeLimits(() => service, settingsOpen),
    dispose: stop,
  }))
  flush()
  const showSettings = (open: boolean) => {
    setSettingsOpen(open)
    flush()
  }
  return { answers, limits, showSettings, dispose, shown: () => limits()?.map((a) => a.provider) }
}

test('a key removed in Settings leaves Usage left when Settings closes', async () => {
  const { answers, showSettings, shown, dispose } = setup()
  answers[0]!([account('claude'), account('deepseek')])
  await settle()
  expect(shown()).toEqual(['claude', 'deepseek'])

  showSettings(true)
  showSettings(false)
  expect(answers).toHaveLength(2)
  // What was read last stays while the new read is on its way.
  expect(shown()).toEqual(['claude', 'deepseek'])
  answers[1]!([account('claude')])
  await settle()
  expect(shown()).toEqual(['claude'])
  dispose()
})

test('a read from before Settings opened does not bring a removed key back', async () => {
  const { answers, showSettings, shown, dispose } = setup()
  showSettings(true)
  showSettings(false)
  answers[1]?.([account('claude')])
  await settle()
  answers[0]!([account('claude'), account('deepseek')])
  await settle()
  expect(shown()).toEqual(['claude'])
  dispose()
})

test('a first read that failed is a failure, not no accounts; a later one keeps what is shown', async () => {
  let fail = true
  const service = {
    read: () =>
      fail ? Promise.reject(new Error('offline')) : Promise.resolve([account('claude')]),
  }
  const [settingsOpen, setSettingsOpen] = createSignal(false)
  const { limits, dispose } = createRoot((stop) => ({
    limits: createHomeLimits(() => service, settingsOpen),
    dispose: stop,
  }))
  const again = async () => {
    setSettingsOpen(true)
    flush()
    setSettingsOpen(false)
    flush()
    await settle()
  }
  flush()
  await settle()
  expect(limits()).toBe('failed')
  fail = false
  await again()
  expect(limits()).toEqual([account('claude')])
  fail = true
  await again()
  expect(limits()).toEqual([account('claude')])
  dispose()
})

/** Lets answers land with the timers faked. */
const land = async () => {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
  flush()
}

test('a usage read that never answers does not end the polling', async () => {
  jest.useFakeTimers()
  const pass = async (ms: number) => {
    for (let past = 0; past < ms; past += 10_000) {
      jest.advanceTimersByTime(10_000)
      await land()
    }
  }
  const { answers, shown, dispose } = setup()
  await pass(90_000)
  expect(answers).toHaveLength(1)
  await pass(60_000)
  expect(answers).toHaveLength(2)
  answers[1]!([account('claude')])
  await land()
  // Older than what is shown.
  answers[0]!([account('deepseek')])
  await land()
  expect(shown()).toEqual(['claude'])
  dispose()
})
