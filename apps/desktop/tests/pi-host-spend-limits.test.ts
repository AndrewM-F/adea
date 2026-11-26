// Isolated live-certification runs (adea #272): a test run on its own data directory may lower the
// Pi host's spend cap and alert so it can reach them without real spend. A normal install never
// honours the override, and no run can raise the limits.
import { describe, expect, test } from 'bun:test'

import {
  PI_HOST_SPEND_ALERT_USD,
  PI_HOST_SPEND_CAP_USD,
  piHostEnvironment,
  piHostSpendLimits,
  TEST_SPEND_ALERT_ENV,
  TEST_SPEND_CAP_ENV,
} from '../shell/src/pi-device/host'
import { defaultDesktopDataDir } from '../shell/src/desktop-profile'

const HOME = '/Users/a'
const DEFAULTS = { capUsd: '25', alertUsd: '10' }
const DEFAULT_DIR = defaultDesktopDataDir(HOME, process.platform, {})
const ISOLATED = { HOME, ADEA_DATA_DIR: '/private/tmp/adea-live-cert/data' }

function limits(env: Record<string, string | undefined>) {
  const lines: string[] = []
  return { limits: piHostSpendLimits(env, (line) => lines.push(line)), lines }
}

test('the default limits are unchanged', () => {
  expect(PI_HOST_SPEND_CAP_USD).toBe('25')
  expect(PI_HOST_SPEND_ALERT_USD).toBe('10')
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

  test('a cap below the default alert takes the alert down with it', () => {
    expect(limits({ ...ISOLATED, [TEST_SPEND_CAP_ENV]: '1' }).limits).toEqual({
      capUsd: '1',
      alertUsd: '1',
    })
    expect(limits({ ...ISOLATED, [TEST_SPEND_CAP_ENV]: '20' }).limits).toEqual({
      capUsd: '20',
      alertUsd: '10',
    })
  })

  test('the alert alone may be lowered', () => {
    expect(limits({ ...ISOLATED, [TEST_SPEND_ALERT_ENV]: '0.000001' }).limits).toEqual({
      capUsd: '25',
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
    [{ [TEST_SPEND_CAP_ENV]: '25.000001' }, 'may only be lowered'],
    [{ [TEST_SPEND_CAP_ENV]: '100' }, 'may only be lowered'],
    [{ [TEST_SPEND_ALERT_ENV]: '10.5' }, 'may only be lowered'],
    [{ [TEST_SPEND_CAP_ENV]: '1', [TEST_SPEND_ALERT_ENV]: '10.01' }, 'may only be lowered'],
  ])('%p', (override, reason) => {
    const run = limits({ ...ISOLATED, ...override })
    expect(run.limits).toEqual(DEFAULTS)
    expect(run.lines.join('\n')).toContain(reason)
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
