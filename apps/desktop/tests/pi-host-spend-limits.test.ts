// Isolated live-certification runs (adea #272): a test run on its own data directory may lower the
// Pi host's spend cap and alert so it can reach them without real spend. A normal install never
// honours the override, and no run can raise the limits.
import { describe, expect, test } from 'bun:test'

import {
  piHostEnvironment,
  piHostSpendLimits,
  TEST_SPEND_ALERT_ENV,
  TEST_SPEND_CAP_ENV,
} from '../shell/src/pi-device/host'
import { defaultDesktopDataDir } from '../shell/src/desktop-profile'

const HOME = '/Users/a'
/** What the host is told when no cap was picked: an amount no workspace reaches. */
const DEFAULTS = { capUsd: '1000000', alertUsd: '1000000' }
const DEFAULT_DIR = defaultDesktopDataDir(HOME, process.platform, {})
const ISOLATED = { HOME, ADEA_DATA_DIR: '/private/tmp/adea-live-cert/data' }

function limits(env: Record<string, string | undefined>) {
  const lines: string[] = []
  return { limits: piHostSpendLimits(env, (line) => lines.push(line)), lines }
}

test('without a picked cap nothing the host does reaches its limits', () => {
  expect(TEST_SPEND_CAP_ENV).toBe('ADEA_TEST_SPEND_CAP_USD')
  expect(TEST_SPEND_ALERT_ENV).toBe('ADEA_TEST_SPEND_ALERT_USD')
  expect(limits({ HOME })).toEqual({ limits: DEFAULTS, lines: [] })
  expect(limits(ISOLATED)).toEqual({ limits: DEFAULTS, lines: [] })
})

describe('a normal install ignores the override, and says so', () => {
  test.each([
    ['no data directory', { HOME }],
    ['an empty data directory', { HOME, ADEA_DATA_DIR: '' }],
    // The default directory is this host platform's (desktop-profile.ts).
    ['the default data directory', { HOME, ADEA_DATA_DIR: DEFAULT_DIR }],
    ['the default data directory, spelled differently', { HOME, ADEA_DATA_DIR: `${DEFAULT_DIR}/` }],
  ])('%s', (_name, env) => {
    const run = limits({ ...env, [TEST_SPEND_CAP_ENV]: '0.05', [TEST_SPEND_ALERT_ENV]: '0.02' })
    expect(run.limits).toEqual(DEFAULTS)
    expect(run.lines).toHaveLength(1)
    expect(run.lines[0]).toContain('ignoring ADEA_TEST_SPEND_CAP_USD/ADEA_TEST_SPEND_ALERT_USD')
    expect(run.lines[0]).toContain('own ADEA_DATA_DIR')
  })
})

describe('an isolated data directory honours a lower override', () => {
  test('both limits lowered', () => {
    const run = limits({
      ...ISOLATED,
      [TEST_SPEND_CAP_ENV]: '0.05',
      [TEST_SPEND_ALERT_ENV]: '0.02',
    })
    expect(run.limits).toEqual({ capUsd: '0.05', alertUsd: '0.02' })
    expect(run.lines).toEqual([
      'pi-host: test run on its own ADEA_DATA_DIR: spend cap $0.05, alert $0.02',
    ])
  })

  test('a cap below the picked alert takes the alert down with it', () => {
    const picked = (cap: string) =>
      piHostSpendLimits({ ...ISOLATED, [TEST_SPEND_CAP_ENV]: cap }, () => undefined, '50')
    expect(picked('1')).toEqual({ capUsd: '1', alertUsd: '1' })
    expect(picked('40')).toEqual({ capUsd: '40', alertUsd: '20' })
    expect(limits({ ...ISOLATED, [TEST_SPEND_CAP_ENV]: '40' }).limits).toEqual({
      capUsd: '40',
      alertUsd: '40',
    })
  })

  test('the alert alone may be lowered', () => {
    expect(limits({ ...ISOLATED, [TEST_SPEND_ALERT_ENV]: '0.000001' }).limits).toEqual({
      capUsd: '1000000',
      alertUsd: '0.000001',
    })
  })

  test('the limits reach the host environment', () => {
    const env = piHostEnvironment({
      dataDir: '/private/tmp/adea-live-cert/data/pi-host',
      port: 3210,
      pairing: {
        controlPlaneWorkspaceId: 'ws_cert',
        assertionIssuer: 'https://runtime-nodes.adea.invalid/nodes/rn_cert',
      } as never,
      localServicePublicKey: 'public-key',
      inherited: { ...ISOLATED, [TEST_SPEND_CAP_ENV]: '0.05', [TEST_SPEND_ALERT_ENV]: '0.02' },
      log: () => undefined,
    })
    expect(env.PI_HOST_SPEND_CAP_USD).toBe('0.05')
    expect(env.PI_HOST_SPEND_ALERT_USD).toBe('0.02')
    // The override itself never reaches the host.
    expect(env[TEST_SPEND_CAP_ENV]).toBeUndefined()
    expect(env[TEST_SPEND_ALERT_ENV]).toBeUndefined()
  })
})

describe('raising the limits is refused', () => {
  test.each([
    [{ [TEST_SPEND_CAP_ENV]: '50.000001' }, 'may only be lowered'],
    [{ [TEST_SPEND_CAP_ENV]: '100' }, 'may only be lowered'],
    [{ [TEST_SPEND_ALERT_ENV]: '20.5' }, 'may only be lowered'],
    [{ [TEST_SPEND_CAP_ENV]: '1', [TEST_SPEND_ALERT_ENV]: '20.01' }, 'may only be lowered'],
  ])('%p', (override, reason) => {
    const lines: string[] = []
    const log = (line: string) => lines.push(line)
    expect(piHostSpendLimits({ ...ISOLATED, ...override }, log, '50')).toEqual({
      capUsd: '50',
      alertUsd: '20',
    })
    expect(lines.join('\n')).toContain(reason)
  })
})

describe('an invalid override is refused whole', () => {
  test.each([
    '0',
    '0.0',
    '-1',
    '1e1',
    ' 1',
    '1.',
    '.5',
    '01',
    '0.0000001',
    'NaN',
    'Infinity',
    '$1',
  ])('the amount %p', (value) => {
    for (const name of [TEST_SPEND_CAP_ENV, TEST_SPEND_ALERT_ENV]) {
      const run = limits({ ...ISOLATED, [name]: value })
      expect(run.limits).toEqual(DEFAULTS)
      expect(run.lines.join('\n')).toContain('is not a positive dollar amount')
    }
  })

  test('an alert above the cap', () => {
    const run = limits({ ...ISOLATED, [TEST_SPEND_CAP_ENV]: '1', [TEST_SPEND_ALERT_ENV]: '2' })
    expect(run.limits).toEqual(DEFAULTS)
    expect(run.lines.join('\n')).toContain('the alert must not exceed the cap')
  })
})

describe('the cap the workspace picked in Settings › Octy', () => {
  test('sets the cap, with its alert at 40%', () => {
    const lines: string[] = []
    const log = (line: string) => lines.push(line)
    expect(piHostSpendLimits({ HOME }, log, '25')).toEqual({ capUsd: '25', alertUsd: '10' })
    expect(piHostSpendLimits({ HOME }, log, '100')).toEqual({ capUsd: '100', alertUsd: '40' })
    expect(piHostSpendLimits({ HOME }, log, '500')).toEqual({ capUsd: '500', alertUsd: '200' })
    expect(lines).toEqual([])
  })

  test('a test run may still only lower it', () => {
    const lines: string[] = []
    const log = (line: string) => lines.push(line)
    expect(piHostSpendLimits({ ...ISOLATED, [TEST_SPEND_CAP_ENV]: '0.05' }, log, '100')).toEqual({
      capUsd: '0.05',
      alertUsd: '0.05',
    })
    expect(piHostSpendLimits({ ...ISOLATED, [TEST_SPEND_CAP_ENV]: '250' }, log, '100')).toEqual({
      capUsd: '100',
      alertUsd: '40',
    })
    expect(lines.at(-1)).toContain('may only be lowered (at most $100)')
  })

  test('reaches the host environment', () => {
    const env = piHostEnvironment({
      dataDir: '/tmp/pi-host',
      port: 3210,
      pairing: {
        controlPlaneWorkspaceId: 'ws_cap',
        assertionIssuer: 'https://runtime-nodes.adea.invalid/nodes/rn_cap',
      } as never,
      localServicePublicKey: 'public-key',
      inherited: { HOME },
      spendCapUsd: '250',
      log: () => undefined,
    })
    expect(env.PI_HOST_SPEND_CAP_USD).toBe('250')
    expect(env.PI_HOST_SPEND_ALERT_USD).toBe('100')
  })
})
