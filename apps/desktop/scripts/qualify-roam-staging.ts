// Build-only handoff from the protected qualification owner. No installer, downloader,
// native launch, Electrobun copy stage or release publication is involved.
import { createHash } from 'node:crypto'
import {
  chmodSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { desktopArchiveResources } from '../../../scripts/desktop/package-layout.ts'
import {
  roamInventoryBytes,
  roamPayloadInventory,
  type RoamInventoryEntry,
} from '../shell/src/pi-device/roam-payload-inventory.ts'
import {
  roamReleaseCommand,
  roamReleaseIdentity,
  type StagedRoamRelease,
} from '../shell/src/pi-device/roam-release.ts'

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const commitShape = /^[a-f0-9]{40}$/
const digestShape = /^[a-f0-9]{64}$/
const maxMetadataBytes = 64 * 1024 * 1024
const maxBuildMetadataBytes = 64 * 1024

function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function regularBytes(path: string, limit = maxMetadataBytes): Buffer {
  const stat = lstatSync(path)
  requireValue(
    stat.isFile() && stat.nlink === 1 && stat.size <= limit,
    'Roam qualification metadata must be a bounded regular unlinked file'
  )
  const bytes = readFileSync(path)
  requireValue(bytes.length === stat.size, 'Roam metadata changed while reading')
  return bytes
}

function object(value: unknown): Record<string, unknown> {
  requireValue(
    typeof value === 'object' && value !== null && !Array.isArray(value),
    'invalid Roam staging receipt'
  )
  return value as Record<string, unknown>
}

function canonicalDirectory(path: string, privateParent = false): string {
  const stat = lstatSync(path)
  requireValue(
    isAbsolute(path) &&
      stat.isDirectory() &&
      (stat.mode & 0o7022) === 0 &&
      (!privateParent || (stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0)),
    'Roam qualification requires an explicit staging directory owned by its caller'
  )
  return realpathSync(path)
}

async function ensureInventory(root: string, expected: Uint8Array): Promise<RoamInventoryEntry[]> {
  const entries = await roamPayloadInventory(root)
  requireValue(roamInventoryBytes(entries).equals(expected), 'Roam payload inventory mismatch')
  return entries
}

function copyInventory(
  source: string,
  target: string,
  entries: readonly RoamInventoryEntry[]
): void {
  for (const entry of entries) {
    if (entry.type === 'directory') {
      mkdirSync(join(target, entry.path), { mode: 0o700 })
    } else {
      copyFileSync(join(source, entry.path), join(target, entry.path), constants.COPYFILE_EXCL)
      chmodSync(join(target, entry.path), entry.mode)
    }
  }
  // Set directory modes only after all children have been written.
  for (const entry of entries.toReversed()) {
    if (entry.type === 'directory') chmodSync(join(target, entry.path), entry.mode)
  }
}

/** @public Stage a verified qualification input, never an installed or shipping app.
 * The returned descriptor stays with the trusted in-process qualification caller. */
export async function qualifyRoamStaging(argv: readonly string[]) {
  const [
    runtimePath,
    manifestPath,
    receiptPath,
    inventoryPath,
    trustedReceiptSha256,
    expectedAdeaSha,
    expectedSuiteSha,
    stagingParentPath,
    ...flags
  ] = argv
  const desktopPackage = flags.length === 1 && flags[0] === '--desktop-package-layout'
  requireValue(
    runtimePath &&
      manifestPath &&
      receiptPath &&
      inventoryPath &&
      stagingParentPath &&
      (flags.length === 0 || desktopPackage) &&
      isAbsolute(runtimePath) &&
      isAbsolute(manifestPath) &&
      isAbsolute(receiptPath) &&
      isAbsolute(inventoryPath) &&
      isAbsolute(stagingParentPath) &&
      trustedReceiptSha256 &&
      digestShape.test(trustedReceiptSha256) &&
      expectedAdeaSha &&
      commitShape.test(expectedAdeaSha) &&
      expectedSuiteSha &&
      commitShape.test(expectedSuiteSha),
    'usage: qualify-roam-staging <runtime-root> <manifest> <receipt> <inventory> <trusted-receipt-sha256> <adea-sha> <suite-sha> <private-scratch-parent> [--desktop-package-layout]'
  )

  const source = canonicalDirectory(runtimePath)
  const stagingParent = canonicalDirectory(stagingParentPath, true)
  const parentRelative = relative(source, stagingParent)
  requireValue(
    parentRelative === '..' || parentRelative.startsWith(`..${sep}`),
    'staging may not enter source payload'
  )

  // A receipt beside a payload is not an authority. Its digest and the two exact candidate
  // revisions must be supplied independently by the protected assembly owner.
  const receiptBytes = regularBytes(receiptPath, maxBuildMetadataBytes)
  requireValue(
    sha256(receiptBytes) === trustedReceiptSha256,
    'Roam staging receipt digest mismatch'
  )
  const receipt = object(JSON.parse(receiptBytes.toString('utf8')))
  requireValue(
    receipt.schemaVersion === 1 &&
      receipt.layout === 'mac-payload' &&
      receipt.platform === 'darwin-arm64' &&
      receipt.channel === 'stable' &&
      receipt.adeaSha === expectedAdeaSha &&
      receipt.testSuiteSha === expectedSuiteSha &&
      typeof receipt.manifestSha256 === 'string' &&
      digestShape.test(receipt.manifestSha256) &&
      typeof receipt.buildMetadataSha256 === 'string' &&
      digestShape.test(receipt.buildMetadataSha256) &&
      typeof receipt.runtimeInventorySha256 === 'string' &&
      digestShape.test(receipt.runtimeInventorySha256),
    'unsupported or mismatched Roam staging receipt'
  )

  const manifestBytes = regularBytes(manifestPath)
  const expectedInventory = regularBytes(inventoryPath)
  const buildBytes = regularBytes(join(source, 'build.json'), maxBuildMetadataBytes)
  requireValue(
    sha256(manifestBytes) === receipt.manifestSha256 &&
      sha256(buildBytes) === receipt.buildMetadataSha256 &&
      sha256(expectedInventory) === receipt.runtimeInventorySha256,
    'Roam staging metadata digest mismatch'
  )
  const entries = await ensureInventory(source, expectedInventory)
  const files = entries.filter((entry) => entry.type === 'file')
  const bytes = files.reduce((sum, entry) => sum + entry.size, 0)
  requireValue(
    files.length === receipt.runtimeFileCount && bytes === receipt.runtimeBytes,
    'Roam staging inventory totals mismatch'
  )
  const [nodePath, cliPath] = roamReleaseCommand('darwin', source, 'mac-payload')
  const requiredFile = (path: string, executable = false) => {
    const entry = files.find((file) => file.path === path)
    requireValue(
      entry && entry.size > 0 && (!executable || (entry.mode & 0o100) !== 0),
      'Roam payload does not contain its required vendor runtime files'
    )
  }
  requiredFile(relative(source, nodePath), true)
  requiredFile('node/LICENSE')
  requiredFile(relative(source, cliPath))
  requiredFile('pi-roam/node_modules/@esbuild/darwin-arm64/bin/esbuild', true)
  const payloadMetadata = object(JSON.parse(buildBytes.toString('utf8')))
  requireValue(
    typeof payloadMetadata.committedAt === 'string' &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(payloadMetadata.committedAt),
    'invalid Roam vendor build metadata'
  )
  const manifest: unknown = JSON.parse(manifestBytes.toString('utf8'))
  const packageMetadata: unknown = JSON.parse(
    regularBytes(join(dirname(dirname(cliPath)), 'package.json')).toString('utf8')
  )
  const identity = roamReleaseIdentity({
    layout: 'mac-payload',
    manifest,
    packageMetadata,
    payloadMetadata,
  })
  requireValue(
    identity.build === receipt.build &&
      identity.sha === receipt.sourceSha &&
      identity.node === receipt.node,
    'Roam staging release identity mismatch'
  )

  // The package-layout qualification uses the same app Resources root the actual
  // release archive gate checks. This is only a fresh scratch resource subtree;
  // no Electrobun build, installer, signing, or normal build.copy entry is enabled.
  const packageResourcePath = `${desktopArchiveResources('macos-arm64')}/app/roam-runtime`
  const scratch = mkdtempSync(
    join(stagingParent, desktopPackage ? 'roam-qualified-package-' : 'roam-qualified-stage-')
  )
  const target = desktopPackage ? join(scratch, packageResourcePath) : scratch
  try {
    if (desktopPackage) mkdirSync(target, { recursive: true, mode: 0o700 })
    copyInventory(source, target, entries)
    await ensureInventory(target, expectedInventory)
  } catch (error) {
    // The sole cleanup target is the freshly created qualification scratch copy.
    rmSync(scratch, { recursive: true, force: true })
    throw error
  }

  const release = {
    releaseRoot: target,
    layout: 'mac-payload',
    manifest,
    packageMetadata,
    payloadMetadata,
  } satisfies StagedRoamRelease
  return {
    release,
    // The caller may verify a later product copy against this same trusted receipt.
    // It receives no new inventory authority and does not resolve or execute a runtime.
    async verifyCopy(path: string): Promise<void> {
      await ensureInventory(canonicalDirectory(path), expectedInventory)
    },
    summary: {
      build: identity.build,
      sourceSha: identity.sha,
      node: identity.node,
      layout: 'mac-payload',
      platform: 'darwin-arm64',
      receiptSha256: trustedReceiptSha256,
      inventorySha256: receipt.runtimeInventorySha256,
      files: files.length,
      bytes,
      staged: true,
      ...(desktopPackage ? { packageResourcePath } : {}),
    },
  }
}

// Let the runtime distinguish an entrypoint from imports, including aliased checkout paths.
if (import.meta.main) {
  console.log(JSON.stringify((await qualifyRoamStaging(process.argv.slice(2))).summary))
}
