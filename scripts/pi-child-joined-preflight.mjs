import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/** Offline source/registry verification must complete before any database provisioning. */
// Optional dependencies are an in-process test boundary, never read from the
// environment or runner arguments. Production calls supply only environment and
// always load the actual strict package verifier and installed SDK port.
export async function verifyChildJoinedPackages(environment = process.env, testProofDependencies) {
  const pinFile = environment.PI_FACTORY_SOURCE_PIN
  assert.match(pinFile ?? '', /^source[a-z-]*\.json$/, 'EXPLICIT_CHILD_JOINED_SOURCE_PIN_REQUIRED')
  for (const name of [
    'PI_FACTORY_MANIFEST',
    'ADEA_CONTROL_PLANE_SOURCE',
    'PI_FACTORY_BUN',
    'PI_FACTORY_REGISTRY_ARCHIVES',
  ])
    assert.ok(environment[name], `CHILD_JOINED_${name}_REQUIRED`)
  const pin = JSON.parse(
    readFileSync(
      new URL(`../apps/web/test/control-plane-child-joined/${pinFile}`, import.meta.url),
      'utf8'
    )
  )
  assert.ok(pin.registryPackages, 'CHILD_JOINED_REGISTRY_TUPLE_REQUIRED')
  const { verifyInstalledPackages } =
    testProofDependencies ??
    (await import('../apps/web/test/control-plane-child-joined/installed-packages.mjs'))
  const { installedLeadSdkPort } =
    testProofDependencies ?? (await import('../apps/web/src/server/lead-turn-sdk-port.ts'))
  const result = await verifyInstalledPackages({
    manifestPath: environment.PI_FACTORY_MANIFEST,
    expectedHead: pin.revision,
    cpRoot: environment.ADEA_CONTROL_PLANE_SOURCE,
    port: installedLeadSdkPort,
    registryArchiveDirectory: environment.PI_FACTORY_REGISTRY_ARCHIVES,
  })
  assert.deepEqual(
    Object.fromEntries(result.packages.map(({ name, version }) => [name, version])),
    pin.registryPackages,
    'CHILD_JOINED_REGISTRY_TUPLE_MISMATCH'
  )
  return result
}
