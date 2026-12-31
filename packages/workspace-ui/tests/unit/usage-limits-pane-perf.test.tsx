import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { UsageLimitsPane } = await import('../../src/usage-limits-pane')
type Account = import('../../src/platform').UsageLimitAccount
type MachineUsage = import('../../src/platform').MachineUsage
type Provider = import('../../src/platform').UsageLimitProvider
type Window = import('../../src/platform').UsageLimitWindow

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 4; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

const NOW = Date.now()
const PROVIDERS: readonly Provider[] = [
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
]
const LABELS: Record<Provider, string> = {
  claude: 'Claude',
  codex: 'ChatGPT',
  antigravity: 'Antigravity',
  grok: 'Grok Build',
  opencode: 'OpenCode Go',
  minimax: 'MiniMax',
  deepseek: 'DeepSeek',
  openrouter: 'OpenRouter',
  moonshot: 'Moonshot',
  kilo: 'Kilo',
}
const PROFILE_PROVIDERS: readonly Provider[] = ['claude', 'codex', 'antigravity', 'grok']
const KEY_PROVIDERS = new Set<Provider>([
  'opencode',
  'minimax',
  'deepseek',
  'openrouter',
  'moonshot',
  'kilo',
])

const keyFor = (index: number) => (index % 97).toString(16).padStart(2, '0').repeat(16).slice(0, 32)

type Counts = { windowReads: number }

const makeWindow = (
  id: string,
  label: string,
  usedPercent: number,
  resetsAt: string,
  modelFamily?: string
): Window => ({
  id,
  label,
  usedPercent,
  resetsAt,
  ...(modelFamily ? { modelFamily } : {}),
})

const counted = (windows: Window[], counts?: Counts): readonly Window[] => {
  if (!counts) return windows
  return new Proxy(windows, {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^0$|^[1-9]\d*$/.test(property)) {
        counts.windowReads += 1
      }
      return Reflect.get(target, property, receiver)
    },
  })
}

const windowsFor = (provider: Provider, index: number, counts?: Counts): readonly Window[] => {
  const base = (index * 17) % 100
  const min = (index * 7) % 60
  const resets = new Date(NOW + (2 + (index % 20)) * 3_600_000).toISOString()
  const far = new Date(NOW + 3 * 86_400_000 + index * 3_600_000).toISOString()
  if (provider === 'antigravity') {
    return counted(
      [
        makeWindow('gemini-5h', '5-hour', 10 + (base % 70), resets),
        makeWindow('gemini-week', 'Week', 20 + (base % 60), far),
        makeWindow('3p-5h', 'Claude/GPT 5-hour', 5 + min, resets, 'claude/gpt'),
        makeWindow('3p-week', 'Claude/GPT Week', 15 + (base % 80), far, 'claude/gpt'),
      ],
      counts
    )
  }
  return counted(
    [
      makeWindow('5h', '5-hour', 10 + (base % 80), resets),
      makeWindow('week', 'Week', 20 + (min % 60), far),
      makeWindow('week-opus', 'Opus week', 10 + (base % 70), far, 'opus'),
    ],
    counts
  )
}

const makeAccount = (
  provider: Provider,
  index: number,
  counts?: Counts,
  overrides: Partial<Account> = {}
): Account => {
  const profile = index >= PROVIDERS.length
  const verified = index % 4 !== 3
  const hasKey = KEY_PROVIDERS.has(provider)
  return {
    provider,
    label: LABELS[provider],
    source: `${LABELS[provider]} sign-in`,
    detected: true,
    connected: true,
    needsConsent: false,
    acceptsKey: hasKey,
    hasKey: hasKey && !profile,
    state: 'ok',
    plan: provider === 'antigravity' ? 'Pro' : hasKey ? 'API credits' : 'Max',
    ...(hasKey && !profile ? { balance: { remaining: 12.5, currency: 'USD', limit: 50 } } : {}),
    windows: windowsFor(provider, index, counts),
    fetchedAt: new Date(NOW - 5 * 60_000).toISOString(),
    basis: 'provider',
    identity: verified ? 'verified' : 'unverified',
    ...(verified ? { accountKey: keyFor(index) } : {}),
    ...(profile ? { profileId: `p-${provider}-${index}`, profileLabel: `Profile ${index}` } : {}),
    ...overrides,
  }
}

const localAccounts = (
  mutated: boolean,
  counts?: Counts
): { rows: readonly Account[]; windows: number } => {
  const rows: Account[] = []
  let windows = 0
  let index = 0
  for (const provider of PROVIDERS) {
    const row = makeAccount(provider, index, counts)
    if (provider === 'codex') {
      const base = windowsFor(provider, index, counts)
      const spent = mutated
        ? base.map((window, position) =>
            position === 0 ? { ...window, usedPercent: 100 } : window
          )
        : base
      rows.push({ ...row, windows: spent })
      windows += spent.length
    } else {
      rows.push(row)
      windows += row.windows.length
    }
    index += 1
  }
  for (let round = 0; round < 6; round += 1) {
    for (const provider of PROFILE_PROVIDERS) {
      const row = makeAccount(provider, index, counts)
      rows.push(row)
      windows += row.windows.length
      index += 1
    }
  }
  return { rows, windows }
}

const machineRows = (counts?: Counts): { machines: readonly MachineUsage[]; windows: number } => {
  const machines: MachineUsage[] = []
  let windows = 0
  for (let machine = 0; machine < 4; machine += 1) {
    const status = machine === 3 ? 'unsupported' : machine === 1 ? 'stale' : 'current'
    const accounts: Account[] = []
    if (status !== 'unsupported') {
      for (let slot = 0; slot < 8; slot += 1) {
        const provider = PROVIDERS[(machine * 3 + slot) % PROVIDERS.length]!
        const source = makeAccount(provider, machine * 8 + slot + 100, counts, {
          acceptsKey: false,
          hasKey: false,
          source: '',
          plan: 'Pro',
          balance: undefined,
          ...(slot < 4
            ? {
                label: LABELS[provider],
                profileLabel: undefined,
                profileId: undefined,
                identity: 'unverified' as const,
                accountKey: undefined,
              }
            : {
                label: `${LABELS[provider]} Remote`,
                profileLabel: `Remote ${machine}-${slot}`,
                identity: 'unverified' as const,
                accountKey: undefined,
              }),
        })
        accounts.push(source)
        windows += source.windows.length
      }
    }
    machines.push({
      machineId: `machine-${machine}`,
      name: `Machine ${machine}`,
      status,
      observedAt: new Date(NOW - 5 * 60_000).toISOString(),
      accounts,
    })
  }
  return { machines, windows }
}

test('a large pane keeps row DOM, focus, selection, and unchanged machine rows across refresh and updates', async () => {
  const counts: Counts = { windowReads: 0 }
  const initialLocal = localAccounts(false, counts)
  const initialMachines = machineRows(counts)
  const totalWindows = initialLocal.windows + initialMachines.windows
  let initial = true
  let phase: 'initial' | 'unchanged' | 'metric' = 'initial'
  const refreshedSnapshot = Promise.withResolvers<readonly Account[]>()
  const service = {
    read: (options?: Readonly<{ refresh?: boolean }>) => {
      if (options?.refresh) return refreshedSnapshot.promise
      if (initial) {
        initial = false
        return Promise.resolve(initialLocal.rows)
      }
      return Promise.resolve(
        phase === 'metric' ? localAccounts(true, counts).rows : localAccounts(false, counts).rows
      )
    },
    connect: async () => localAccounts(false, counts).rows,
    machines: async () => initialMachines.machines,
  }

  counts.windowReads = 0
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <UsageLimitsPane service={service} />, host)
  await settle()
  expect(counts.windowReads).toBeLessThanOrEqual(totalWindows * 3)

  const localRows = () => [...host.querySelectorAll<HTMLElement>('[data-usage-row]')]
  const machineHeaders = () => [
    ...host.querySelectorAll<HTMLElement>('[data-slot="usage-limit-machine"]'),
  ]
  const machineRowsInDom = () => [
    ...host.querySelectorAll<HTMLElement>('[data-slot="usage-limit-row"][data-machine-id]'),
  ]
  expect(localRows().length).toBe(34)
  expect(machineHeaders().length).toBe(4)
  expect(machineRowsInDom().length).toBeGreaterThan(0)
  const firstRow = localRows()[0]!
  const codexRowBefore = host.querySelector<HTMLElement>('[data-usage-row="codex"]')!
  const firstMachineHeader = machineHeaders()[0]!
  const firstMachineRow = machineRowsInDom()[0]!
  const firstSwitch = firstRow.querySelector<HTMLInputElement>('input[type="checkbox"]')!
  expect(firstSwitch).not.toBeNull()
  firstSwitch.focus()

  // Selection: open one key form, type into it, then open another provider's form.
  const keyButtons = () =>
    [...host.querySelectorAll<HTMLButtonElement>('button')].filter(
      (button) => button.textContent === 'Change key' || button.textContent === 'Add key'
    )
  expect(keyButtons().length).toBeGreaterThan(1)
  keyButtons()[0]!.click()
  await settle()
  const firstInput = host.querySelector<HTMLInputElement>('input[type="password"]')!
  expect(firstInput).not.toBeNull()
  firstInput.value = 'typed-key'
  firstInput.dispatchEvent(new Event('input', { bubbles: true }))
  firstInput.focus()
  await settle()
  expect(document.activeElement).toBe(firstInput)

  counts.windowReads = 0
  phase = 'unchanged'
  window.dispatchEvent(new Event('focus'))
  await settle()
  expect(host.querySelector('input[type="password"]')).toBe(firstInput)
  expect(firstInput.value).toBe('typed-key')
  expect(document.activeElement).toBe(firstInput)
  expect(localRows()[0]).toBe(firstRow)
  expect(counts.windowReads).toBeLessThanOrEqual(initialLocal.windows * 2)

  keyButtons()[1]!.click()
  await settle()
  expect(host.querySelector('input[type="password"]')).not.toBe(firstInput)
  expect(host.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe('')

  // The initial refresh's fresh rows are value-identical, so nothing redraws.
  counts.windowReads = 0
  refreshedSnapshot.resolve(localAccounts(false, counts).rows)
  await settle()
  expect(counts.windowReads).toBeLessThanOrEqual(initialLocal.windows * 2)
  expect(localRows()[0]).toBe(firstRow)
  expect(machineHeaders()[0]).toBe(firstMachineHeader)
  expect(machineRowsInDom()[0]).toBe(firstMachineRow)

  // A status/metric update changes only the rows whose values changed.
  counts.windowReads = 0
  phase = 'metric'
  window.dispatchEvent(new Event('focus'))
  await settle()
  const updatedFirstRow = localRows()[0]!
  const codexRow = host.querySelector<HTMLElement>('[data-usage-row="codex"]')!
  expect(updatedFirstRow).toBe(firstRow)
  expect(codexRow).toBe(codexRowBefore)
  expect(codexRow.textContent).toContain('Limit reached')
  expect(localRows()[0]).toBe(firstRow)
  expect(machineHeaders()[0]).toBe(firstMachineHeader)
  expect(machineRowsInDom()[0]).toBe(firstMachineRow)
  expect(host.querySelector('input[type="password"]')).not.toBeNull()
  expect(counts.windowReads).toBeLessThanOrEqual(initialLocal.windows * 2 + totalWindows * 2 + 64)

  // Selection itself never scans usage windows.
  counts.windowReads = 0
  keyButtons()[0]!.click()
  await settle()
  expect(counts.windowReads).toBe(0)
})
