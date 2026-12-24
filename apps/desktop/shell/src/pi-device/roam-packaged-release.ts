// Fixed product resource handoff. No installer resolution, renderer-supplied
// path, environment toggle, credential or release download at launch.
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

import { appBundleFromExecutable } from '../login-item.ts'
import type { RoamReadCompanionDescriptor } from './roam-native-reader.ts'
import { trustedRoamPackage } from './roam-package-trust.ts'
import { roamInventoryBytes, roamPayloadInventory } from './roam-payload-inventory.ts'
import { roamReleaseCommand, roamReleaseIdentity, type StagedRoamRelease } from './roam-release.ts'

export const ROAM_COMPANION_FILES = [
  'companion.ts',
  'native-identity.ts',
  'native-reader.ts',
  'package.json',
  'reader.ts',
] as const satisfies readonly (keyof RoamReadCompanionDescriptor['files'])[]
const companionDirectory = 'pi-roam/adea-session-reader'
const metadataNames = ['inventory.json', 'manifest.json', 'receipt.json']
const digest = /^[a-f0-9]{64}$/
const commit = /^[a-f0-9]{40}$/
const maxMetadata = 64 * 1024 * 1024
const maxSmallMetadata = 64 * 1024

export type RoamPackageTrust = Readonly<{
  receiptSha256: string
  companion: RoamReadCompanionDescriptor
}>

type PackagedRoamRelease = Readonly<{
  release: StagedRoamRelease
  companion: RoamReadCompanionDescriptor
}>

function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function object(value: unknown): Record<string, unknown> {
  requireValue(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    'Invalid Roam package metadata'
  )
  return value as Record<string, unknown>
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function ownedDirectory(path: string, uid: number): void {
  const stat = lstatSync(path)
  requireValue(
    isAbsolute(path) &&
      stat.isDirectory() &&
      stat.uid === uid &&
      (stat.mode & 0o7022) === 0 &&
      realpathSync(path) === path,
    'Unverified Roam package directory'
  )
}

function regularBytes(path: string, uid: number, limit = maxMetadata): Buffer {
  const stat = lstatSync(path)
  requireValue(
    stat.isFile() &&
      stat.nlink === 1 &&
      stat.uid === uid &&
      (stat.mode & 0o7022) === 0 &&
      stat.size > 0 &&
      stat.size <= limit &&
      realpathSync(path) === path,
    'Unverified Roam package metadata file'
  )
  const bytes = readFileSync(path)
  requireValue(bytes.length === stat.size, 'Roam package metadata changed while reading')
  return bytes
}

/** @public The protected build owner may verify its exact build input and later
 * assembled bundle against the same receipt. The public shell loader below
 * does not accept paths or receipts from callers. */
export async function verifyPackagedRoamRelease(
  resources: string,
  trust: RoamPackageTrust
): Promise<PackagedRoamRelease> {
  const uid = process.getuid?.()
  const receiptSha256 = trust.receiptSha256
  requireValue(uid !== undefined && digest.test(receiptSha256), 'Invalid Roam package trust')
  const companion = structuredClone(trust.companion)
  requireValue(
    commit.test(companion.sourceSha) &&
      Object.keys(companion.files).toSorted().join(',') === ROAM_COMPANION_FILES.join(',') &&
      ROAM_COMPANION_FILES.every((file) => digest.test(companion.files[file])),
    'Invalid Roam companion receipt'
  )
  ownedDirectory(resources, uid)
  const metadata = join(resources, 'roam-package')
  const root = join(resources, 'roam-runtime')
  ownedDirectory(metadata, uid)
  ownedDirectory(root, uid)
  requireValue(
    readdirSync(metadata).toSorted().join(',') === metadataNames.join(','),
    'Unexpected Roam package metadata layout'
  )
  const receiptBytes = regularBytes(join(metadata, 'receipt.json'), uid, maxSmallMetadata)
  requireValue(sha256(receiptBytes) === receiptSha256, 'Roam package receipt digest mismatch')
  const receipt = object(JSON.parse(receiptBytes.toString('utf8')))
  requireValue(
    receipt.schemaVersion === 1 &&
      receipt.layout === 'mac-payload' &&
      receipt.platform === 'darwin-arm64' &&
      receipt.channel === 'stable' &&
      typeof receipt.adeaSha === 'string' &&
      commit.test(receipt.adeaSha) &&
      typeof receipt.testSuiteSha === 'string' &&
      commit.test(receipt.testSuiteSha),
    'Unsupported Roam package receipt'
  )
  const manifestBytes = regularBytes(join(metadata, 'manifest.json'), uid)
  const inventoryBytes = regularBytes(join(metadata, 'inventory.json'), uid)
  const buildBytes = regularBytes(join(root, 'build.json'), uid, maxSmallMetadata)
  requireValue(
    sha256(manifestBytes) === receipt.manifestSha256 &&
      sha256(inventoryBytes) === receipt.runtimeInventorySha256 &&
      sha256(buildBytes) === receipt.buildMetadataSha256,
    'Roam packaged metadata digest mismatch'
  )

  // Scan every entry exactly once, including the companion. Only the six exact
  // companion records are partitioned out for independent verification. Any
  // other entry (even beneath this directory) remains in the vendor inventory
  // and must match the original vendor bytes. No blanket subtree exclusion.
  const entries = await roamPayloadInventory(root, uid)
  const companionPaths = new Set([
    companionDirectory,
    ...ROAM_COMPANION_FILES.map((name) => `${companionDirectory}/${name}`),
  ])
  const extra = entries.filter((entry) => companionPaths.has(entry.path))
  const vendor = entries.filter((entry) => !companionPaths.has(entry.path))
  const companionDir = extra.find((entry) => entry.path === companionDirectory)
  requireValue(
    extra.length === companionPaths.size &&
      companionDir?.type === 'directory' &&
      companionDir.mode === 0o755,
    'Missing or unsafe Roam companion directory'
  )
  for (const file of ROAM_COMPANION_FILES) {
    const entry = extra.find((candidate) => candidate.path === `${companionDirectory}/${file}`)
    requireValue(
      entry?.type === 'file' &&
        entry.mode === 0o644 &&
        entry.size > 0 &&
        entry.size <= 256 * 1024 &&
        entry.sha256 === companion.files[file],
      'Roam packaged companion inventory mismatch'
    )
  }
  requireValue(
    roamInventoryBytes(vendor).equals(inventoryBytes),
    'Roam packaged vendor inventory mismatch'
  )
  const vendorFiles = vendor.filter((entry) => entry.type === 'file')
  requireValue(
    vendorFiles.length === receipt.runtimeFileCount &&
      vendorFiles.reduce((total, entry) => total + entry.size, 0) === receipt.runtimeBytes,
    'Roam packaged vendor inventory totals mismatch'
  )
  const [node, cli] = roamReleaseCommand('darwin', root, 'mac-payload')
  const requiredFile = (path: string, executable = false) => {
    const file = vendorFiles.find((entry) => join(root, entry.path) === path)
    return !!file && file.size > 0 && (!executable || (file.mode & 0o100) !== 0)
  }
  requireValue(requiredFile(node, true) && requiredFile(cli), 'Missing Roam packaged runtime files')
  const payloadMetadata: unknown = JSON.parse(buildBytes.toString('utf8'))
  const packageMetadata: unknown = JSON.parse(
    regularBytes(join(dirname(dirname(cli)), 'package.json'), uid).toString('utf8')
  )
  const release = {
    releaseRoot: root,
    layout: 'mac-payload',
    manifest: JSON.parse(manifestBytes.toString('utf8')) as unknown,
    payloadMetadata,
    packageMetadata,
  } satisfies StagedRoamRelease
  const identity = roamReleaseIdentity(release)
  requireValue(
    identity.build === receipt.build &&
      identity.sha === receipt.sourceSha &&
      identity.node === receipt.node,
    'Roam packaged release identity mismatch'
  )
  return { release, companion }
}

/** @public A failed requested qualification must not fall back to another owner. */
export function packagedRoamQualificationRequested(): boolean {
  return trustedRoamPackage() !== undefined
}

/** @public Backend-only supplier. Only the current, explicitly qualified
 * arm64 macOS product bundle can be opened. Unqualified or changed bytes refuse. */
export async function loadPackagedRoamRelease(): Promise<PackagedRoamRelease | undefined> {
  const trust = trustedRoamPackage()
  const uid = process.getuid?.()
  if (!trust || uid === undefined || process.platform !== 'darwin' || process.arch !== 'arm64') {
    return undefined
  }
  try {
    const bundle = appBundleFromExecutable(process.execPath)
    if (!bundle || realpathSync(process.execPath) !== process.execPath) return undefined
    const contents = join(bundle, 'Contents')
    const resources = join(contents, 'Resources')
    for (const path of [bundle, contents, resources]) ownedDirectory(path, uid)
    return await verifyPackagedRoamRelease(join(resources, 'app'), trust)
  } catch {
    return undefined
  }
}
