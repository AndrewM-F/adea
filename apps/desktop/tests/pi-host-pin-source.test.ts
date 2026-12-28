import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { piHostBundleLeadProfile, piHostBundleRuntime } from '../shell/src/pi-device/pi-runtime'

test('a bundle names its Pi runtime and Octy profile, or nothing when it is not clear', () => {
  expect(piHostBundleRuntime('var PI_DURABLE_RUNTIME_VERSION = "1.5.2";\n')).toBe('1.5.2')
  expect(piHostBundleRuntime('var PI_DURABLE_RUNTIME_VERSION = "1.6.0-rc.1";\n')).toBe(undefined)
  expect(
    piHostBundleRuntime(
      'PI_DURABLE_RUNTIME_VERSION = "1.5.2"; PI_DURABLE_RUNTIME_VERSION = "1.6.0"'
    )
  ).toBe(undefined)
  expect(piHostBundleRuntime('nothing here')).toBe(undefined)
  // The version the host serves, beside the earlier ones it lists and an example of another.
  const octy = (version: string) =>
    `profileId: "prf_01K8Z0CTYEAD0000000000000A",\n  profileVersionId: "${version}",\n`
  const [older, served] = ['D', 'E'].map((letter) => `pfv_01K8Z0CTYEAD0000000000000${letter}`)
  const example =
    'profileId: "prf_01JABCDEF0123456789ABCDEFG", profileVersionId: "pfv_01JABCDEF0123456789ABCDEFG"'
  expect(piHostBundleLeadProfile(`${example}\n${octy(served!)}[\n  "${older}"\n]`)).toBe(served)
  expect(piHostBundleLeadProfile(octy(served!) + octy(older!))).toBe(undefined)
  expect(piHostBundleLeadProfile('nothing here')).toBe(undefined)
})

test('the committed pin names a Pi runtime, which installed versions from before Pi Roam ask for', () => {
  const committed = JSON.parse(
    readFileSync(join(import.meta.dir, '../shell/src/pi-device/pi-host-pin.json'), 'utf8')
  )
  expect(committed.piRuntime).toBe('1.10.0')
})
