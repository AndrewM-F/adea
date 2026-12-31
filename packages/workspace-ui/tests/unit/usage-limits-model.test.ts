import { expect, test } from 'bun:test'

import { mergeMachineUsage } from '../../src/machine-usage'
import {
  reconcileUsageAccounts,
  reconcileUsageView,
  sameUsageLimitAccount,
  sameUsageProviderSet,
  usageConnectedElsewhere,
  usageLimitDetail,
  usageLimitOtherModels,
  usageLimitSummary,
  usageRowProjection,
} from '../../src/usage-limits-model'
import { tightestUsageWindow } from '../../src/platform'
import type {
  MachineUsage,
  UsageLimitAccount,
  UsageLimitProvider,
  UsageLimitWindow,
} from '../../src/platform'

const NOW = Date.parse('2026-12-15T12:00:00Z')

const account = (overrides: Partial<UsageLimitAccount> = {}): UsageLimitAccount => ({
  provider: 'claude',
  label: 'Claude',
  source: 'Claude Code sign-in',
  detected: true,
  connected: true,
  needsConsent: false,
  acceptsKey: false,
  hasKey: false,
  state: 'ok',
  windows: [],
  ...overrides,
})

const limitWindow = (overrides: Partial<UsageLimitWindow> & { id: string }): UsageLimitWindow => ({
  label: overrides.id,
  usedPercent: 10,
  ...overrides,
})

const antigravity = account({
  provider: 'antigravity',
  label: 'Antigravity',
  connected: true,
  state: 'ok',
  plan: 'Pro',
  windows: [
    limitWindow({
      id: 'gemini-5h',
      label: '5-hour',
      usedPercent: 10,
      resetsAt: '2026-12-15T14:00:00Z',
    }),
    limitWindow({
      id: 'gemini-week',
      label: 'Week',
      usedPercent: 40,
      resetsAt: '2026-12-18T09:00:00Z',
    }),
    limitWindow({
      id: '3p-5h',
      label: 'Claude/GPT 5-hour',
      usedPercent: 100,
      resetsAt: '2026-12-15T15:00:00Z',
      modelFamily: 'claude/gpt',
    }),
    limitWindow({
      id: '3p-week',
      label: 'Claude/GPT Week',
      usedPercent: 70,
      resetsAt: '2026-12-18T09:00:00Z',
      modelFamily: 'claude/gpt',
    }),
  ],
})

const projectionCases: readonly UsageLimitAccount[] = [
  account({
    plan: 'Max',
    fetchedAt: '2026-12-15T11:55:00Z',
    basis: 'provider',
    windows: [
      limitWindow({ id: '5h', label: '5-hour', usedPercent: 25, resetsAt: '2026-12-15T14:00:00Z' }),
      limitWindow({ id: 'week', label: 'Week', usedPercent: 60, resetsAt: '2026-12-18T09:00:00Z' }),
    ],
  }),
  account({
    plan: 'Max',
    fetchedAt: '2026-12-15T11:58:00Z',
    basis: 'provider',
    windows: [
      limitWindow({
        id: '5h',
        label: '5-hour',
        usedPercent: 100,
        resetsAt: '2026-12-15T14:00:00Z',
      }),
      limitWindow({ id: 'week', label: 'Week', usedPercent: 40, resetsAt: '2026-12-18T09:00:00Z' }),
    ],
  }),
  account({
    state: 'ok',
    windows: [limitWindow({ id: '5h', label: '5-hour', usedPercent: 100 })],
  }),
  account({
    state: 'expired',
    stale: true,
    plan: 'Pro',
    message: 'Sign-in expired',
    fetchedAt: '2026-12-15T11:00:00Z',
    basis: 'session_log',
    windows: [
      limitWindow({ id: '5h', label: '5-hour', usedPercent: 30, resetsAt: '2026-12-15T14:00:00Z' }),
      limitWindow({ id: 'week-opus', label: 'Opus week', usedPercent: 100, modelFamily: 'opus' }),
    ],
  }),
  antigravity,
  account({
    ...antigravity,
    windows: antigravity.windows.slice(2),
  }),
  account({
    provider: 'deepseek',
    label: 'DeepSeek',
    state: 'error',
    stale: true,
    message: "Couldn't reach the provider",
    basis: 'provider',
    fetchedAt: '2026-12-12T12:00:00Z',
    balance: { remaining: 4, currency: 'USD', limit: 20 },
  }),
  account({
    provider: 'openrouter',
    label: 'OpenRouter',
    state: 'ok',
    balance: { remaining: 12.5, currency: 'EUR' },
  }),
  account({ state: 'off', needsConsent: true, source: 'macOS Keychain' }),
  account({ state: 'off', source: 'Claude Code sign-in' }),
  account({ state: 'missing', message: 'Install Claude Code to sign in' }),
  account({
    state: 'ok',
    plan: 'Pro',
    sameAccountAs: 'Claude',
    fetchedAt: '2026-12-15T11:59:00Z',
    windows: [limitWindow({ id: '5h', label: '5-hour', usedPercent: 20 })],
  }),
  account({
    state: 'ok',
    profileId: 'p1',
    profileLabel: 'Work',
    identity: 'unverified',
    alsoOn: ['Studio', 'Laptop'],
    fetchedAt: '2026-12-15T11:59:00Z',
    windows: [],
  }),
  account({
    state: 'stale',
    stale: true,
    profileId: 'p2',
    profileLabel: 'Play',
    identity: 'verified',
    alsoOn: ['Studio'],
    readOn: 'Studio',
    fetchedAt: '2026-12-15T11:00:00Z',
    basis: 'provider',
    windows: [limitWindow({ id: '5h', label: '5-hour', usedPercent: 20 })],
  }),
]

test('the row projection matches each exported projection for every account shape', () => {
  const elsewhere = usageConnectedElsewhere([
    { harnessId: 'claude-code', displayName: 'Claude Code', accountHosts: [], auth: 'ready' },
    { harnessId: 'codex', displayName: 'Codex', accountHosts: [], auth: 'expired' },
    { harnessId: 'cursor', displayName: 'Cursor', accountHosts: [], auth: 'ready' },
  ])
  for (const row of projectionCases) {
    const projection = usageRowProjection(row, elsewhere, NOW)
    expect(projection.summary).toBe(usageLimitSummary(row, elsewhere, NOW))
    expect(projection.otherModels).toBe(usageLimitOtherModels(row))
    expect(projection.detail).toBe(usageLimitDetail(row, NOW))
    expect(projection.barWindow).toBe(
      row.state === 'ok' || row.stale ? tightestUsageWindow(row.windows) : undefined
    )
    expect(projection.title).toBe([row.label, row.profileLabel].filter(Boolean).join(' · '))
    expect(projection.fetchedTitle).toBe(
      row.fetchedAt ? `Read ${new Date(row.fetchedAt).toLocaleString()}` : undefined
    )
  }
  // The connected-elsewhere hint is the same on every call, and say no usage read when detected.
  expect(usageConnectedElsewhere(undefined).size).toBe(0)
  expect([...elsewhere]).toEqual(['claude'])
  expect(sameUsageProviderSet(elsewhere, new Set<UsageLimitProvider>(['claude']))).toBe(true)
  expect(sameUsageProviderSet(elsewhere, new Set<UsageLimitProvider>(['codex']))).toBe(false)
  const missing = account({ state: 'missing', detected: false, message: 'Install Claude Code' })
  expect(usageLimitSummary(missing, elsewhere)).toBe('No usage limits read')
})

test('a row projection reads each window at most three times without array-method scans', () => {
  let windowReads = 0
  let arrayMethodReads = 0
  let totalWindows = 0
  const rows: UsageLimitAccount[] = []
  for (let index = 0; index < 24; index += 1) {
    const provider: UsageLimitProvider = index % 3 === 0 ? 'antigravity' : 'claude'
    const base =
      provider === 'antigravity'
        ? [
            limitWindow({ id: 'gemini-5h', label: '5-hour', usedPercent: index % 90 }),
            limitWindow({ id: 'gemini-week', label: 'Week', usedPercent: (index * 7) % 90 }),
            limitWindow({
              id: '3p-5h',
              label: 'Claude/GPT 5-hour',
              usedPercent: (index * 11) % 130,
              modelFamily: 'claude/gpt',
            }),
            limitWindow({
              id: '3p-week',
              label: 'Claude/GPT Week',
              usedPercent: index % 100,
              modelFamily: 'claude/gpt',
            }),
          ]
        : [
            limitWindow({
              id: '5h',
              label: '5-hour',
              usedPercent: (index * 13) % 100,
              resetsAt: '2026-12-15T14:00:00Z',
            }),
            limitWindow({
              id: 'week',
              label: 'Week',
              usedPercent: (index * 17) % 100,
              resetsAt: '2026-12-18T09:00:00Z',
            }),
            limitWindow({
              id: 'week-opus',
              label: 'Opus week',
              usedPercent: (index * 19) % 100,
              modelFamily: 'opus',
              resetsAt: '2026-12-18T09:00:00Z',
            }),
          ]
    totalWindows += base.length
    const windows = new Proxy(base, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^0$|^[1-9]\d*$/.test(property)) {
          windowReads += 1
        }
        if (property === 'filter' || property === 'map' || property === 'toSorted') {
          arrayMethodReads += 1
        }
        return Reflect.get(target, property, receiver)
      },
    })
    rows.push(
      account({
        provider,
        label: provider === 'antigravity' ? 'Antigravity' : 'Claude',
        plan: 'Pro',
        fetchedAt: '2026-12-15T11:55:00Z',
        windows,
        ...(index % 4 === 0 ? { identity: 'unverified' as const, profileId: `p${index}` } : {}),
      })
    )
  }
  for (const row of rows) usageRowProjection(row, undefined, NOW)
  expect(windowReads).toBeLessThanOrEqual(totalWindows * 3)
  expect(arrayMethodReads).toBe(0)
})

const cloneAccount = (row: UsageLimitAccount): UsageLimitAccount => ({
  ...row,
  windows: row.windows.map((entry) => ({ ...entry })),
  ...(row.balance ? { balance: { ...row.balance } } : {}),
  ...(row.alsoOn ? { alsoOn: [...row.alsoOn] } : {}),
})

const cloneMachine = (machine: MachineUsage): MachineUsage => ({
  ...machine,
  accounts: machine.accounts.map(cloneAccount),
})

test('reconciliation keeps unchanged account rows and merged views, and only swaps changed rows', () => {
  const local = [
    account({
      windows: [limitWindow({ id: '5h', label: '5-hour', usedPercent: 20 })],
      identity: 'verified',
      accountKey: 'a'.repeat(32),
    }),
    account({
      provider: 'codex',
      label: 'ChatGPT',
      windows: [limitWindow({ id: 'week', label: 'Week', usedPercent: 30 })],
      identity: 'verified',
      accountKey: 'b'.repeat(32),
    }),
  ]
  const machines: readonly MachineUsage[] = [
    {
      machineId: 'studio',
      name: 'Studio',
      status: 'current',
      observedAt: '2026-12-15T11:59:00Z',
      accounts: [
        account({
          windows: [limitWindow({ id: '5h', label: '5-hour', usedPercent: 22 })],
          identity: 'verified',
          accountKey: 'a'.repeat(32),
        }),
        account({
          provider: 'grok',
          label: 'Grok Build',
          windows: [limitWindow({ id: 'week', label: 'Week', usedPercent: 12 })],
          identity: 'unverified',
        }),
      ],
    },
  ]
  const previousView = mergeMachineUsage(local, machines)
  const unchangedLocal = local.map(cloneAccount)
  const unchangedMachines = machines.map(cloneMachine)
  expect(reconcileUsageAccounts(local, unchangedLocal)).toBe(local)
  expect(sameUsageLimitAccount(local[0]!, cloneAccount(local[0]!))).toBe(true)
  const unchangedNextView = mergeMachineUsage(unchangedLocal, unchangedMachines)
  const unchanged = reconcileUsageView(previousView, unchangedNextView)
  expect(unchanged).toBe(previousView)

  const changedLocal = local.map(cloneAccount)
  changedLocal[1] = {
    ...changedLocal[1]!,
    windows: [limitWindow({ id: 'week', label: 'Week', usedPercent: 85 })],
  }
  const reconciledRows = reconcileUsageAccounts(local, changedLocal)
  expect(reconciledRows).not.toBe(local)
  expect(reconciledRows[0]).toBe(local[0])
  expect(reconciledRows[1]).toBe(changedLocal[1])

  const changedNextView = mergeMachineUsage(changedLocal, unchangedMachines)
  const changedView = reconcileUsageView(previousView, changedNextView)
  expect(changedView).not.toBe(previousView)
  expect(changedView.accounts[0]).toBe(previousView.accounts[0])
  expect(changedView.accounts[1]).toBe(changedNextView.accounts[1])
  expect(changedView.machines[0]).toBe(previousView.machines[0])

  // Reordered machines follow the new order while reusing their objects.
  const laptop: MachineUsage = {
    machineId: 'laptop',
    name: 'Laptop',
    status: 'current',
    observedAt: '2026-12-15T11:58:00Z',
    accounts: [],
  }
  const previousBoth = mergeMachineUsage(local, [machines[0]!, laptop])
  const reorderedView = mergeMachineUsage(local, [laptop, machines[0]!])
  const reordered = reconcileUsageView(previousBoth, reorderedView)
  expect(reordered.machines.map((machine) => machine.machineId)).toEqual(['laptop', 'studio'])
  expect(reordered.machines[0]).toBe(previousBoth.machines[1])
  expect(reordered.machines[1]).toBe(previousBoth.machines[0])
})
