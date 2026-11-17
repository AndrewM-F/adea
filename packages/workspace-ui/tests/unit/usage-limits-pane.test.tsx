import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { UsageLimitsPane, usageLimitSummary } = await import('../../src/usage-limits-pane')
type Account = import('../../src/platform').UsageLimitAccount

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const account = (overrides: Partial<Account>): Account => ({
  provider: 'claude',
  label: 'Claude',
  source: 'Claude Code sign-in',
  detected: true,
  connected: false,
  needsConsent: true,
  acceptsKey: false,
  hasKey: false,
  state: 'off',
  windows: [],
  ...overrides,
})

test('the summary names the plan and what each window has left, or why there is nothing', () => {
  expect(
    usageLimitSummary(
      account({
        state: 'ok',
        plan: 'Max',
        windows: [
          { id: '5h', label: '5-hour', usedPercent: 25 },
          { id: 'week', label: 'Week', usedPercent: 60 },
        ],
      })
    )
  ).toBe('Max · 5-hour 75% left · Week 40% left')
  expect(
    usageLimitSummary(account({ state: 'expired', message: 'Open Claude Code to renew' }))
  ).toBe('Open Claude Code to renew')
})

const buttons = () => [...document.querySelectorAll('button')]

test('Claude connects with one click; OpenCode takes a pasted key', async () => {
  const calls: unknown[][] = []
  let accounts: readonly Account[] = [
    account({}),
    account({
      provider: 'opencode',
      label: 'OpenCode Go',
      source: 'OpenCode sign-in',
      detected: false,
      needsConsent: false,
      acceptsKey: true,
      state: 'missing',
      message: 'Add an OpenCode key',
    }),
  ]
  const service = {
    read: async () => accounts,
    connect: async (provider: Account['provider'], connected: boolean, key?: string | null) => {
      calls.push([provider, connected, key])
      accounts = accounts.map((entry) =>
        entry.provider === provider
          ? {
              ...entry,
              connected,
              detected: true,
              state: 'ok' as const,
              hasKey: key ? true : entry.hasKey,
            }
          : entry
      )
      return accounts
    },
  }
  dispose = render(() => <UsageLimitsPane service={service} />, document.body)
  await settle()
  buttons()
    .find((button) => button.textContent === 'Connect')!
    .click()
  await settle()
  expect(calls[0]).toEqual(['claude', true, undefined])
  expect(document.querySelector('input[aria-label="Show Claude on Home"]')).toBeTruthy()

  buttons()
    .find((button) => button.textContent === 'Add key')!
    .click()
  await settle()
  const input = document.querySelector<HTMLInputElement>('input[aria-label="OpenCode API key"]')!
  input.value = 'oc-123'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  input.form!.requestSubmit()
  await settle()
  expect(calls[1]).toEqual(['opencode', true, 'oc-123'])
})
