import { expect, test } from 'bun:test'

import {
  createMachineUsageReader,
  mergeMachineUsage,
  type UsagePeer,
} from '../../src/machine-usage'
import type { MachineUsage, UsageLimitAccount } from '../../src/platform'

const KEY_A = 'a'.repeat(32)
const KEY_B = 'b'.repeat(32)
const T0 = Date.parse('2026-12-18T10:00:00.000Z')

const local = (overrides: Partial<UsageLimitAccount> = {}): UsageLimitAccount => ({
  provider: 'claude',
  label: 'Claude',
  source: 'Claude Code sign-in',
  detected: true,
  connected: true,
  needsConsent: false,
  acceptsKey: false,
  hasKey: false,
  state: 'ok',
  windows: [{ id: '5h', label: '5-hour', usedPercent: 20 }],
  fetchedAt: '2026-12-18T09:59:00.000Z',
  identity: 'verified',
  accountKey: KEY_A,
  ...overrides,
})

const peer = (id: string, overrides: Partial<UsagePeer> = {}): UsagePeer => ({
  machineId: id,
  name: id,
  grant: 'live',
  state: 'reachable',
  usageLimits: true,
  ...overrides,
})

const answer = (accounts: unknown[], observedAt = new Date(T0).toISOString()) => ({
  v: 1,
  observedAt,
  accounts,
})
const remote = (overrides: Record<string, unknown> = {}) => ({
  provider: 'claude',
  kind: 'subscription',
  family: 'anthropic',
  label: 'Claude',
  state: 'ok',
  windows: [{ id: '5h', label: '5-hour', usedPercent: 60 }],
  fetchedAt: new Date(T0).toISOString(),
  identity: 'verified',
  accountKey: KEY_A,
  ...overrides,
})

test('reads each capable machine once a minute, and never one that cannot answer', async () => {
  let clock = T0
  const asked: string[] = []
  const read = createMachineUsageReader({
    now: () => clock,
    list: async () => [
      peer('studio'),
      peer('old', { usageLimits: undefined }),
      peer('away', { state: 'unreachable' }),
      peer('gone', { grant: 'revoked' }),
    ],
    ask: async (id) => {
      asked.push(id)
      return answer([remote()])
    },
  })
  const first = await read()
  expect(asked).toEqual(['studio'])
  expect(first.map((machine) => [machine.machineId, machine.status])).toEqual([
    ['studio', 'current'],
    ['old', 'unsupported'],
    ['away', 'unavailable'],
  ])
  clock += 30_000
  await read()
  expect(asked).toEqual(['studio'])
  clock += 31_000
  await read()
  expect(asked).toEqual(['studio', 'studio'])
  // Opening the pane twice at once shares one round.
  clock += 61_000
  await Promise.all([read(), read()])
  expect(asked).toHaveLength(3)
})

test('a machine that stops answering keeps its last reading as stale, and is not retried at once', async () => {
  let clock = T0
  let up = true
  let asks = 0
  const read = createMachineUsageReader({
    now: () => clock,
    timeoutMs: 20,
    list: async () => [peer('studio')],
    ask: async () => {
      asks += 1
      if (!up) return new Promise(() => undefined)
      return answer([remote()])
    },
  })
  expect((await read())[0]?.status).toBe('current')
  up = false
  clock += 61_000
  const stale = (await read())[0]
  expect(stale?.status).toBe('stale')
  expect(stale?.accounts).toHaveLength(1)
  clock += 10_000
  await read()
  expect(asks).toBe(2)
  // A malformed answer counts as no answer.
  const broken = createMachineUsageReader({
    now: () => clock,
    list: async () => [peer('studio')],
    ask: async () => ({ v: 9 }),
  })
  expect((await broken())[0]?.status).toBe('unavailable')
})

test('a machine that revoked this app is forgotten with what it said', async () => {
  let grant: UsagePeer['grant'] = 'live'
  const read = createMachineUsageReader({
    now: () => T0,
    list: async () => [peer('studio', { grant })],
    ask: async () => answer([remote()]),
  })
  expect(await read()).toHaveLength(1)
  grant = 'revoked'
  expect(await read()).toEqual([])
})

const machine = (
  name: string,
  accounts: readonly UsageLimitAccount[],
  status: MachineUsage['status'] = 'current'
): MachineUsage => ({
  machineId: name,
  name,
  status,
  observedAt: new Date(T0).toISOString(),
  accounts,
})

test('one verified account on two machines is shown once, on this machine’s row', () => {
  const view = mergeMachineUsage(
    [local()],
    [machine('Studio', [local({ source: '', windows: [], accountKey: KEY_A })])]
  )
  expect(view.accounts).toHaveLength(1)
  expect(view.accounts[0]?.alsoOn).toEqual(['Studio'])
  // This machine's own figures stay.
  expect(view.accounts[0]?.windows[0]?.usedPercent).toBe(20)
  expect(view.machines[0]?.accounts).toEqual([])
  expect(view.machines[0]?.merged).toBe(1)
})

test('rows without a verified key, or with another key, are listed per machine', () => {
  const view = mergeMachineUsage(
    [
      local(),
      local({ provider: 'cursor', label: 'Cursor', identity: undefined, accountKey: undefined }),
    ],
    [
      machine('Studio', [
        local({ accountKey: KEY_B }),
        // Same name and plan, but no proven identity: never merged.
        local({ identity: 'unverified', accountKey: undefined }),
        local({ provider: 'cursor', label: 'Cursor', identity: undefined, accountKey: undefined }),
      ]),
    ]
  )
  expect(view.accounts.every((account) => account.alsoOn === undefined)).toBe(true)
  expect(view.machines[0]?.accounts).toHaveLength(3)
  expect(view.machines[0]?.merged).toBe(0)
})

test('a row with no figures here shows the freshest figures another machine read', () => {
  const failed = local({ state: 'expired', windows: [], message: 'Renew', fetchedAt: undefined })
  const view = mergeMachineUsage(
    [failed],
    [
      machine('Studio', [local({ fetchedAt: '2026-12-18T09:50:00.000Z' })]),
      machine('Laptop', [
        local({
          fetchedAt: '2026-12-18T09:58:00.000Z',
          windows: [{ id: '5h', label: '5-hour', usedPercent: 70 }],
        }),
      ]),
    ]
  )
  expect(view.accounts[0]).toMatchObject({
    state: 'ok',
    readOn: 'Laptop',
    alsoOn: ['Studio', 'Laptop'],
    fetchedAt: '2026-12-18T09:58:00.000Z',
  })
  expect(view.accounts[0]?.message).toBeUndefined()
  // A row turned off here stays off, still naming where else it is signed in.
  const off = mergeMachineUsage(
    [local({ state: 'off', windows: [] })],
    [machine('Studio', [local()])]
  )
  expect(off.accounts[0]).toMatchObject({ state: 'off', alsoOn: ['Studio'] })
})

test('the same account on two other machines is listed once, under the first', () => {
  const view = mergeMachineUsage(
    [],
    [machine('Studio', [local()]), machine('Laptop', [local()], 'stale')]
  )
  expect(view.machines[0]?.accounts[0]?.alsoOn).toEqual(['Laptop'])
  expect(view.machines[1]?.accounts).toEqual([])
  expect(view.machines[1]?.merged).toBe(1)
})

test('an offline machine’s window that has reset since shows unused, with no reset time', async () => {
  let clock = T0
  let state: UsagePeer['state'] = 'reachable'
  const read = createMachineUsageReader({
    now: () => clock,
    list: async () => [peer('studio', { state })],
    ask: async () =>
      answer([
        remote({
          windows: [
            {
              id: '5h',
              label: '5-hour',
              usedPercent: 100,
              resetsAt: new Date(T0 + 3_600_000).toISOString(),
            },
            {
              id: 'week',
              label: 'Week',
              usedPercent: 30,
              resetsAt: new Date(T0 + 86_400_000).toISOString(),
            },
          ],
        }),
      ]),
  })
  await read()
  state = 'unreachable'
  clock += 2 * 3_600_000
  expect((await read())[0]!.accounts[0]!.windows).toEqual([
    { id: '5h', label: '5-hour', usedPercent: 0 },
    {
      id: 'week',
      label: 'Week',
      usedPercent: 30,
      resetsAt: new Date(T0 + 86_400_000).toISOString(),
    },
  ])
})
