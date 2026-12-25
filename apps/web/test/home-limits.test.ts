import { expect, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'
import type { UsageLimitAccount } from '@adea-ai/workspace-ui/platform'
import { createHomeLimits } from '../src/lib/home-limits'

const account = (provider: string) => ({ provider }) as unknown as UsageLimitAccount

/** Lets the reads that were answered land. */
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0))
  flush()
}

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
