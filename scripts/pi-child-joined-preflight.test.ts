import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { verifyChildJoinedPackages } from './pi-child-joined-preflight.mjs'

const required = [
  'PI_FACTORY_MANIFEST',
  'ADEA_CONTROL_PLANE_SOURCE',
  'PI_FACTORY_BUN',
  'PI_FACTORY_REGISTRY_ARCHIVES',
] as const
const configured = {
  PI_FACTORY_SOURCE_PIN: 'source-forward.json',
  PI_FACTORY_MANIFEST: '/not-opened/manifest.json',
  ADEA_CONTROL_PLANE_SOURCE: '/not-opened/cp',
  PI_FACTORY_BUN: '/not-opened/bun',
  PI_FACTORY_REGISTRY_ARCHIVES: '/not-opened/registry',
}

test('package preflight requires an explicit bounded source pin before loading proof dependencies', async () => {
  for (const pin of [undefined, '../source-forward.json', 'source-forward.json/other'])
    await expect(
      verifyChildJoinedPackages({ ...configured, PI_FACTORY_SOURCE_PIN: pin })
    ).rejects.toThrow('EXPLICIT_CHILD_JOINED_SOURCE_PIN_REQUIRED')
})

test('package preflight rejects every missing required input before source or package work', async () => {
  for (const name of required)
    await expect(verifyChildJoinedPackages({ ...configured, [name]: undefined })).rejects.toThrow(
      `CHILD_JOINED_${name}_REQUIRED`
    )
})

test('historical pins do not silently become an explicit forward registry tuple', async () => {
  await expect(
    verifyChildJoinedPackages({ ...configured, PI_FACTORY_SOURCE_PIN: 'source-journey.json' })
  ).rejects.toThrow('CHILD_JOINED_REGISTRY_TUPLE_REQUIRED')
})

// These are preflight orchestration tests. The injected in-process verifier models
// an already verified package result; real registry/source proof remains covered
// by the installed-package controls and normal owned-runner integration commands.
const forwardPin = JSON.parse(
  readFileSync(
    new URL('../apps/web/test/control-plane-child-joined/source-forward.json', import.meta.url),
    'utf8'
  )
) as { revision: string; registryPackages: Record<string, string> }
const packageResult = () => ({
  packages: Object.entries(forwardPin.registryPackages).map(([name, version]) => ({
    name,
    version,
  })),
})

test('successful preflight passes every explicit pin and the installed SDK port to strict verification', async () => {
  const port = Object.freeze({ identity: 'isolated SDK port' })
  const result = packageResult()
  const calls: unknown[] = []
  const verified = await verifyChildJoinedPackages(configured, {
    installedLeadSdkPort: port,
    async verifyInstalledPackages(options: unknown) {
      calls.push(options)
      return result
    },
  })
  expect(calls).toEqual([
    {
      manifestPath: configured.PI_FACTORY_MANIFEST,
      expectedHead: forwardPin.revision,
      cpRoot: configured.ADEA_CONTROL_PLANE_SOURCE,
      port,
      registryArchiveDirectory: configured.PI_FACTORY_REGISTRY_ARCHIVES,
    },
  ])
  expect(verified).toBe(result)
})

test('a verified package tuple must still match the explicit forward pin', async () => {
  const result = packageResult()
  result.packages[0]!.version = '0.0.0-substituted'
  let calls = 0
  await expect(
    verifyChildJoinedPackages(configured, {
      installedLeadSdkPort: {},
      async verifyInstalledPackages() {
        calls++
        return result
      },
    })
  ).rejects.toThrow('CHILD_JOINED_REGISTRY_TUPLE_MISMATCH')
  expect(calls).toBe(1)
})

test('strict verifier rejection propagates unchanged instead of being normalized or accepted', async () => {
  const failure = new Error('REGISTRY_PAYLOAD_BYTES_MISMATCH')
  await expect(
    verifyChildJoinedPackages(configured, {
      installedLeadSdkPort: {},
      async verifyInstalledPackages() {
        throw failure
      },
    })
  ).rejects.toBe(failure)
})

test('injected proof dependencies cannot bypass preflight input admission', async () => {
  let calls = 0
  await expect(
    verifyChildJoinedPackages(
      { ...configured, PI_FACTORY_MANIFEST: undefined },
      {
        installedLeadSdkPort: {},
        async verifyInstalledPackages() {
          calls++
          return packageResult()
        },
      }
    )
  ).rejects.toThrow('CHILD_JOINED_PI_FACTORY_MANIFEST_REQUIRED')
  expect(calls).toBe(0)
})
