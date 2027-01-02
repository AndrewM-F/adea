// platform.ts is mostly the workspace platform contract; its runtime hot paths are usage-balance
// formatting and tightest-window selection during repeated account projections. These tests keep
// the formatting cache bounded and equivalent to the direct derivation, count formatting/scan/parse
// work across load, refresh, update and reset, and report warm median/p95 for the large fixture.
import { expect, test } from 'bun:test'

import {
  WINDOW_CAPTURE_SHORTCUTS,
  defaultWorkspacePreferences,
  formatUsageBalance,
  tightestUsageWindow,
  windowCaptureOutcomeText,
  type UsageLimitAccount,
  type UsageLimitBalance,
  type UsageLimitWindow,
  type WindowCaptureOutcome,
} from '../../src/platform'

const PROVIDERS = [
  'claude',
  'codex',
  'antigravity',
  'grok',
  'opencode',
  'minimax',
  'deepseek',
  'openrouter',
  'moonshot',
  'kilo',
] as const

const BALANCES = [
  { remaining: 20012.5, currency: 'USD', limit: 20050 },
  { remaining: 20004, currency: 'USD', limit: 20020 },
  { remaining: 20019.99, currency: 'EUR', limit: 20100 },
  { remaining: 20042.5, currency: 'CNY', limit: 20200 },
  { remaining: 20008, currency: 'GBP', limit: 20030 },
  { remaining: 20120, currency: 'JPY', limit: 20500 },
  { remaining: -20000.5, currency: 'ZCH', limit: 20010 },
  { remaining: 20007.25, currency: 'CAD' },
  { remaining: 20099.995, currency: 'usd', limit: 20150 },
  { remaining: 21234.5, currency: 'RMB' },
] as const

const RESET_BALANCES = [
  { remaining: 30012.5, currency: 'USD', limit: 30050 },
  { remaining: 30004, currency: 'USD', limit: 30020 },
  { remaining: 30019.99, currency: 'EUR', limit: 30100 },
  { remaining: 30042.5, currency: 'CNY', limit: 30200 },
  { remaining: 30008, currency: 'GBP', limit: 30030 },
  { remaining: 30120, currency: 'JPY', limit: 30500 },
  { remaining: 30000, currency: 'ZCH', limit: 30010 },
  { remaining: 30007.25, currency: 'CAD' },
  { remaining: 30099.995, currency: 'usd', limit: 30150 },
  { remaining: 31234.5, currency: 'RMB' },
] as const

const ACCOUNTS = 1200

function windowsFor(index: number): UsageLimitWindow[] {
  const base = (index * 17) % 100
  return [
    {
      id: '5h',
      label: '5-hour',
      usedPercent: 10 + (base % 80),
      resetsAt: '2027-01-02T12:00:00Z',
    },
    {
      id: 'week',
      label: 'Week',
      usedPercent: 20 + ((index * 7) % 60),
      resetsAt: '2027-01-08T12:00:00Z',
    },
    {
      id: 'opus',
      label: 'Opus week',
      usedPercent: 10 + ((index * 11) % 70),
      resetsAt: '2027-01-08T12:00:00Z',
      modelFamily: 'opus',
    },
  ]
}

type BalanceFixture = Readonly<{ remaining: number; currency: string; limit?: number }>

function makeAccounts(balances: readonly BalanceFixture[] = BALANCES): UsageLimitAccount[] {
  const accounts: UsageLimitAccount[] = []
  for (let index = 0; index < ACCOUNTS; index += 1) {
    const provider = PROVIDERS[index % PROVIDERS.length]!
    accounts.push({
      provider,
      label: provider,
      source: `${provider} sign-in`,
      detected: true,
      connected: true,
      needsConsent: false,
      acceptsKey: true,
      hasKey: index % 2 === 0,
      state: index % 17 === 0 ? 'error' : index % 23 === 0 ? 'expired' : 'ok',
      stale: index % 17 === 0,
      plan: 'Pro',
      windows: windowsFor(index),
      balance: balances[index % balances.length]!,
      fetchedAt: '2027-01-02T03:00:00Z',
      ...(index % 5 === 0
        ? { profileId: `p-${index}`, profileLabel: `Profile ${index % 97}` }
        : {}),
    })
  }
  return accounts
}

function freshAccounts(accounts: readonly UsageLimitAccount[]): UsageLimitAccount[] {
  return accounts.map((account) => ({
    ...account,
    windows: account.windows.map((window) => ({ ...window })),
    ...(account.balance ? { balance: { ...account.balance } } : {}),
  }))
}

function updatedAccounts(accounts: readonly UsageLimitAccount[]): UsageLimitAccount[] {
  return accounts.map((account, index) => {
    if (index % 20 !== 0) return account
    const changed = account.balance
      ? { ...account.balance, remaining: 50000 + index * 0.25 }
      : undefined
    return {
      ...account,
      windows: account.windows.map((window, position) =>
        position === index % 3
          ? { ...window, usedPercent: (window.usedPercent + 13) % 101 }
          : window
      ),
      ...(changed ? { balance: changed } : {}),
    }
  })
}

/** The pre-optimization formatter, kept only as the correctness oracle for the cache. */
function referenceFormatUsageBalance(balance: UsageLimitBalance): string {
  const amount = Math.max(0, balance.remaining)
  const currency = balance.currency.toUpperCase()
  const decimals = amount >= 100 ? 0 : 2
  if (currency === 'USD') return `$${amount.toFixed(decimals)}`
  if (currency === 'CNY' || currency === 'RMB') return `¥${amount.toFixed(decimals)}`
  if (currency === 'EUR') return `€${amount.toFixed(decimals)}`
  if (currency === 'GBP') return `£${amount.toFixed(decimals)}`
  return `${amount.toFixed(decimals)} ${balance.currency}`
}

function referenceTightest(windows: readonly UsageLimitWindow[]): UsageLimitWindow | undefined {
  let low: UsageLimitWindow | undefined
  for (const window of windows) if (!low || window.usedPercent > low.usedPercent) low = window
  return low
}

function spyFormattingAndParsing() {
  const counts = { dateParse: 0, jsonParse: 0, toFixed: 0, toUpperCase: 0 }
  const numberProto = Number.prototype as unknown as Record<string, unknown>
  const stringProto = String.prototype as unknown as Record<string, unknown>
  const originalToFixed = Number.prototype.toFixed
  const originalUpperCase = String.prototype.toUpperCase
  const originalDateParse = Date.parse
  const originalJsonParse = JSON.parse
  numberProto.toFixed = function (this: number, digits?: number) {
    counts.toFixed += 1
    return originalToFixed.call(this, digits)
  }
  stringProto.toUpperCase = function (this: string) {
    counts.toUpperCase += 1
    return originalUpperCase.call(this)
  }
  Date.parse = ((...args: Parameters<typeof Date.parse>) => {
    counts.dateParse += 1
    return originalDateParse(...args)
  }) as typeof Date.parse
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    counts.jsonParse += 1
    return originalJsonParse(...args)
  }) as typeof JSON.parse
  return {
    counts,
    reset() {
      counts.dateParse = 0
      counts.jsonParse = 0
      counts.toFixed = 0
      counts.toUpperCase = 0
    },
    restore() {
      numberProto.toFixed = originalToFixed
      stringProto.toUpperCase = originalUpperCase
      Date.parse = originalDateParse
      JSON.parse = originalJsonParse
    },
  }
}

function projectAccounts(accounts: readonly UsageLimitAccount[]): number {
  let total = 0
  for (let index = 0; index < accounts.length; index += 1) {
    const account = accounts[index]!
    const tightest = tightestUsageWindow(account.windows)
    if (tightest) total += tightest.usedPercent
    const balance = account.balance
    if (balance) {
      total += formatUsageBalance(balance).length
      if (balance.limit !== undefined && balance.limit > 0) {
        total += formatUsageBalance({ remaining: balance.limit, currency: balance.currency }).length
      }
    }
  }
  return total
}

function selectTightest(accounts: readonly UsageLimitAccount[]): number {
  let total = 0
  for (const account of accounts) total += tightestUsageWindow(account.windows)?.usedPercent ?? 0
  return total
}

const CAPTURE_OUTCOMES = [
  'captured',
  'cancelled',
  'permission_denied',
  'unsupported',
  'busy',
  'timeout',
  'failed',
  'empty',
  'too_large',
  'no_workspace',
] as const

function actionTexts(rounds: number): number {
  let total = 0
  for (let round = 0; round < rounds; round += 1) {
    for (const status of CAPTURE_OUTCOMES) {
      total += (windowCaptureOutcomeText({ status }) ?? '').length
    }
    for (const shortcut of WINDOW_CAPTURE_SHORTCUTS) total += shortcut.length
  }
  return total
}

test('formatUsageBalance matches the reference across values, currencies, fallbacks and errors', () => {
  const amounts = [
    -Infinity,
    -100,
    -0,
    0,
    0.004,
    0.005,
    1.005,
    4,
    7.25,
    8,
    12.5,
    19.99,
    42.5,
    99.995,
    100,
    120,
    999.99,
    1234.5,
    1e21,
    Infinity,
    Number.NaN,
  ]
  const currencies = ['USD', 'usd', 'EUR', 'CNY', 'RMB', 'GBP', 'JPY', 'CHF', 'CAD', 'credits', '']
  for (const remaining of amounts) {
    for (const currency of currencies) {
      const balance = Object.freeze({ remaining, currency, limit: 50 })
      expect(formatUsageBalance(balance)).toBe(referenceFormatUsageBalance(balance))
      expect(balance).toEqual({ remaining, currency, limit: 50 })
    }
  }

  // Non-string currency objects keep the original method lookup and side effect on every call; they
  // are never cached. Missing currencies still throw the same way.
  let upperCalls = 0
  const currency = {
    toUpperCase() {
      upperCalls += 1
      return 'USD'
    },
  } as unknown as string
  const dynamic = { remaining: 5, currency }
  expect(formatUsageBalance(dynamic)).toBe('$5.00')
  expect(formatUsageBalance(dynamic)).toBe('$5.00')
  expect(upperCalls).toBe(2)
  expect(() => formatUsageBalance({ remaining: 1, currency: undefined as never })).toThrow()
  expect(() => formatUsageBalance({ remaining: 1, currency: null as never })).toThrow()
})

test('usage balance formatting reuses rendered values across load, refresh, update and reset', () => {
  const accounts = makeAccounts()
  const refreshed = freshAccounts(accounts)
  const updated = updatedAccounts(accounts)
  const reset = makeAccounts(RESET_BALANCES)
  const spies = spyFormattingAndParsing()
  try {
    // Cold load: 2160 formatting calls collapse to 18 distinct amount/currency pairs.
    const loadChecksum = projectAccounts(accounts)
    expect(spies.counts.toFixed).toBe(18)
    expect(spies.counts.toUpperCase).toBe(18)
    expect(spies.counts.dateParse).toBe(0)
    expect(spies.counts.jsonParse).toBe(0)

    // Unchanged refresh with fresh equal objects does no formatting work.
    spies.reset()
    expect(projectAccounts(refreshed)).toBe(loadChecksum)
    expect(spies.counts.toFixed).toBe(0)
    expect(spies.counts.toUpperCase).toBe(0)

    // Updating 60 accounts formats only those 60 new balances.
    spies.reset()
    const updateChecksum = projectAccounts(updated)
    expect(updateChecksum).not.toBe(loadChecksum)
    expect(spies.counts.toFixed).toBe(60)
    expect(spies.counts.toUpperCase).toBe(60)

    // A reset to a new account generation formats each of its 18 distinct pairs once.
    spies.reset()
    const resetChecksum = projectAccounts(reset)
    expect(spies.counts.toFixed).toBe(18)
    expect(spies.counts.toUpperCase).toBe(18)
    expect(resetChecksum).not.toBe(loadChecksum)

    // Tightest-window selection and outcome labels do no formatting or parsing either.
    spies.reset()
    expect(selectTightest(accounts)).toBeGreaterThan(0)
    expect(actionTexts(20)).toBeGreaterThan(0)
    expect(spies.counts.toFixed).toBe(0)
    expect(spies.counts.toUpperCase).toBe(0)
    expect(spies.counts.dateParse).toBe(0)
    expect(spies.counts.jsonParse).toBe(0)

    // The cache stays bounded: after 1024 fresh distinct pairs the earliest are evicted and the
    // latest remain reusable, with exact reference output.
    spies.reset()
    for (let index = 0; index < 1024; index += 1) {
      formatUsageBalance({ remaining: 900000 + index * 0.5, currency: 'USD' })
    }
    expect(spies.counts.toFixed).toBe(1024)
    const oldest = { remaining: 900000.5, currency: 'USD' }
    const oldestExpected = referenceFormatUsageBalance(oldest)
    spies.reset()
    expect(formatUsageBalance(oldest)).toBe(oldestExpected)
    expect(spies.counts.toFixed).toBe(1)
    const newest = { remaining: 900000 + 1023 * 0.5, currency: 'USD' }
    const newestExpected = referenceFormatUsageBalance(newest)
    spies.reset()
    expect(formatUsageBalance(newest)).toBe(newestExpected)
    expect(spies.counts.toFixed).toBe(0)
  } finally {
    spies.restore()
  }
})

test('tightestUsageWindow scans once without array passes and keeps first-tie order', () => {
  const accounts = makeAccounts()
  const fixture = accounts.map((account) => account.windows)
  let indexReads = 0
  let usedPercentReads = 0
  let arrayMethodReads = 0
  const tracked = fixture.map(
    (windows) =>
      new Proxy(
        windows.map(
          (window) =>
            new Proxy(window, {
              get(target, property, receiver) {
                if (property === 'usedPercent') usedPercentReads += 1
                return Reflect.get(target, property, receiver)
              },
            }) as UsageLimitWindow
        ),
        {
          get(target, property, receiver) {
            if (typeof property === 'string' && /^\d+$/.test(property)) indexReads += 1
            if (
              property === 'filter' ||
              property === 'map' ||
              property === 'sort' ||
              property === 'toSorted' ||
              property === 'reduce'
            ) {
              arrayMethodReads += 1
            }
            return Reflect.get(target, property, receiver)
          },
        }
      ) as readonly UsageLimitWindow[]
  )

  for (let index = 0; index < fixture.length; index += 1) {
    const expected = referenceTightest(fixture[index]!)
    expect(tightestUsageWindow(tracked[index]!)?.id).toBe(expected?.id)
  }
  const totalWindows = fixture.length * 3
  expect(indexReads).toBe(totalWindows)
  expect(usedPercentReads).toBeLessThanOrEqual(totalWindows * 2)
  expect(arrayMethodReads).toBe(0)

  const first = { id: 'first', label: 'First', usedPercent: 50 }
  const second = { id: 'second', label: 'Second', usedPercent: 50 }
  const lower = { id: 'lower', label: 'Lower', usedPercent: 25 }
  expect(tightestUsageWindow([])).toBeUndefined()
  expect(tightestUsageWindow([first])).toBe(first)
  expect(tightestUsageWindow([first, second])).toBe(first)
  expect(tightestUsageWindow([first, lower, second])).toBe(first)
})

test('window capture outcomes keep exact labels, order and fixed fallback', () => {
  const outcomes: readonly (readonly [WindowCaptureOutcome['status'], string | undefined])[] = [
    ['captured', undefined],
    ['cancelled', undefined],
    ['permission_denied', 'Screen Recording is not allowed for ADEA.'],
    ['unsupported', 'The window could not be captured.'],
    ['busy', 'A window is already being picked.'],
    ['timeout', 'No window was picked in time.'],
    ['failed', 'The window could not be captured.'],
    ['empty', 'No image was captured.'],
    ['too_large', 'That capture is too large.'],
    ['no_workspace', 'Open a workspace first.'],
  ]
  for (const [status, text] of outcomes) {
    expect(windowCaptureOutcomeText(Object.freeze({ status }))).toBe(text)
  }
  expect(windowCaptureOutcomeText({ status: 'future_status' as never })).toBe(
    'The window could not be captured.'
  )
  expect(() => windowCaptureOutcomeText(null as never)).toThrow()
  expect([...WINDOW_CAPTURE_SHORTCUTS]).toEqual([
    'CommandOrControl+Shift+2',
    'CommandOrControl+Alt+Shift+C',
    'CommandOrControl+Shift+Semicolon',
  ])

  const spies = spyFormattingAndParsing()
  try {
    expect(actionTexts(100)).toBeGreaterThan(0)
    expect(spies.counts.toFixed).toBe(0)
    expect(spies.counts.toUpperCase).toBe(0)
    expect(spies.counts.dateParse).toBe(0)
    expect(spies.counts.jsonParse).toBe(0)
  } finally {
    spies.restore()
  }
})

test('default workspace preferences keep the same frozen defaults', () => {
  expect(Object.isFrozen(defaultWorkspacePreferences)).toBe(true)
  expect(Object.isFrozen(defaultWorkspacePreferences.sandboxHarnesses)).toBe(true)
  expect(defaultWorkspacePreferences.sandboxHarnesses.length).toBeGreaterThan(0)
  expect(Object.isFrozen(defaultWorkspacePreferences.agentNotifications)).toBe(true)
  expect(Object.isFrozen(defaultWorkspacePreferences.quietHours)).toBe(true)
  expect(defaultWorkspacePreferences.version).toBe(1)
  expect(defaultWorkspacePreferences.worktrees).toBe('auto')
  expect(defaultWorkspacePreferences.sandboxSource).toBe('clone')
  expect(() => {
    ;(defaultWorkspacePreferences as unknown as { appIcon: string }).appIcon = 'black'
  }).toThrow()
})

function quantile(samples: readonly number[], quantileValue: number): number {
  return samples[
    Math.min(samples.length - 1, Math.max(0, Math.ceil(samples.length * quantileValue) - 1))
  ]!
}

function measure(
  label: string,
  iterations: number,
  run: () => number,
  repeat = 3
): { label: string; median: number; p95: number } {
  for (let warmup = 0; warmup < 8; warmup += 1) run()
  const samples: number[] = []
  for (let sample = 0; sample < iterations; sample += 1) {
    const started = performance.now()
    for (let round = 0; round < repeat; round += 1) run()
    samples.push((performance.now() - started) / repeat)
  }
  samples.sort((left, right) => left - right)
  return {
    label,
    median: samples[Math.floor(samples.length / 2)]!,
    p95: quantile(samples, 0.95),
  }
}

test('warm median and p95 stay bounded across load, refresh, update, selection, action and reset', () => {
  const accounts = makeAccounts()
  const refreshed = freshAccounts(accounts)
  const updated = updatedAccounts(accounts)
  const reset = makeAccounts(RESET_BALANCES)
  const results = [
    measure('load', 25, () => projectAccounts(accounts)),
    measure('unchanged refresh', 25, () => projectAccounts(refreshed)),
    measure('update', 25, () => projectAccounts(updated)),
    measure('selection', 25, () => selectTightest(accounts)),
    measure('action', 25, () => actionTexts(200)),
    measure('reset', 25, () => projectAccounts(reset)),
  ]
  for (const result of results) {
    console.log(
      `platform ${result.label}: median=${result.median.toFixed(4)}ms p95=${result.p95.toFixed(4)}ms`
    )
    expect(Number.isFinite(result.median)).toBe(true)
    expect(Number.isFinite(result.p95)).toBe(true)
    expect(result.p95).toBeLessThan(100)
  }
})
