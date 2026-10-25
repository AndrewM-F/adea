// Test-only registry provenance. A cache pathname is never sufficient evidence.
// Bun's documented global store: https://bun.com/docs/pm/global-store
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const sha512 = (bytes) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const escaped = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Read the consuming workspace's actual lock, without executing it or changing its install. */
export function registryConsumerContext(webManifestUrl) {
  const manifestPath =
    typeof webManifestUrl === 'string' ? resolve(webManifestUrl) : fileURLToPath(webManifestUrl)
  let root = dirname(manifestPath)
  while (!existsSync(join(root, 'bun.lock'))) {
    const parent = dirname(root)
    assert.notEqual(parent, root, 'CONSUMER_BUN_LOCK_REQUIRED')
    root = parent
  }
  assert.equal(lstatSync(join(root, 'bun.lock')).isFile(), true, 'REGULAR_CONSUMER_LOCK_REQUIRED')
  return {
    consumerRoot: realpathSync(root),
    lockfile: Bun.JSON5.parse(readFileSync(join(root, 'bun.lock'), 'utf8')),
  }
}

function archivePayload(archive, installedRoot, name, version, integrity) {
  assert.equal(sha512(readFileSync(archive)), integrity, 'REGISTRY_ARCHIVE_INTEGRITY_MISMATCH')
  const entries = execFileSync('tar', ['-tf', archive], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
    .split('\n')
    .filter(Boolean)
  for (const entry of entries)
    assert.ok(
      entry.startsWith('package/') && !entry.split('/').includes('..'),
      'UNSAFE_REGISTRY_ARCHIVE_PATH'
    )
  const typedEntries = execFileSync('tar', ['-tvf', archive], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
    .split('\n')
    .filter(Boolean)
  assert.equal(typedEntries.length, entries.length, 'AMBIGUOUS_REGISTRY_ARCHIVE_ENTRIES')
  for (const entry of typedEntries)
    assert.ok(entry.startsWith('-') || entry.startsWith('d'), 'NON_REGULAR_REGISTRY_ARCHIVE_ENTRY')
  const files = entries
    .filter((entry) => !entry.endsWith('/'))
    .map((entry) => entry.slice('package/'.length))
  assert.ok(
    files.length > 0 && files.includes('package.json'),
    'REGISTRY_PACKAGE_MANIFEST_REQUIRED'
  )
  assert.equal(new Set(files).size, files.length, 'DUPLICATE_REGISTRY_ARCHIVE_PATH')
  const actualFiles = []
  function walk(directory, prefix = '') {
    for (const item of readdirSync(directory)) {
      const path = join(directory, item)
      const relative = prefix ? `${prefix}/${item}` : item
      const stat = lstatSync(path)
      assert.equal(stat.isSymbolicLink(), false, 'LINKED_REGISTRY_PAYLOAD_REFUSED')
      if (stat.isDirectory()) walk(path, relative)
      else {
        assert.equal(stat.isFile(), true, 'NON_FILE_REGISTRY_PAYLOAD_REFUSED')
        actualFiles.push(relative)
      }
    }
  }
  walk(installedRoot)
  assert.deepEqual(actualFiles.toSorted(), files.toSorted(), 'REGISTRY_PAYLOAD_FILE_SET_MISMATCH')
  for (const file of files) {
    const expected = execFileSync('tar', ['-xOf', archive, `package/${file}`], {
      maxBuffer: 20 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    assert.equal(
      sha256(readFileSync(join(installedRoot, file))),
      sha256(expected),
      `REGISTRY_PAYLOAD_MISMATCH:${file}`
    )
  }
  const declared = JSON.parse(readFileSync(join(installedRoot, 'package.json'), 'utf8'))
  assert.equal(declared.name, name, 'REGISTRY_PACKAGE_NAME_MISMATCH')
  assert.equal(declared.version, version, 'REGISTRY_PACKAGE_VERSION_MISMATCH')
  return files.length
}

/**
 * Accept only the consumer's versioned Bun store entry, backed by its registry lock.
 * A global-store entry additionally needs the exact registry tarball locked by SHA-512.
 * Existing CP archive/source and payload checks still run after this origin proof.
 */
export function assertRegistryPackageOrigin({
  name,
  version,
  installedRoot,
  consumerRoot,
  lockfile,
  webManifest,
  cacheRoot,
  registryArchive,
}) {
  assert.match(name, /^@adea-ai\/(contracts|runtime-sdk|sdk)$/)
  assert.match(version, /^\d+\.\d+\.\d+$/)
  assert.ok(
    lockfile?.packages && Object.hasOwn(lockfile.packages, name),
    'LOCKED_REGISTRY_PACKAGE_REQUIRED'
  )
  const resolution = lockfile.packages[name]
  assert.ok(Array.isArray(resolution), 'LOCKED_REGISTRY_PACKAGE_REQUIRED')
  assert.equal(resolution[0], `${name}@${version}`, 'NON_REGISTRY_LOCK_RESOLUTION_REFUSED')
  if (resolution[1] !== '') {
    const registry = new URL(resolution[1])
    assert.equal(registry.origin, 'https://registry.npmjs.org', 'NON_OFFICIAL_REGISTRY_REFUSED')
    assert.equal(
      registry.username + registry.password + registry.search + registry.hash,
      '',
      'REGISTRY_URL_CLAIMS_REFUSED'
    )
  }
  const integrity = resolution[3]
  assert.equal(typeof integrity, 'string', 'LOCKED_REGISTRY_INTEGRITY_REQUIRED')
  assert.match(integrity, /^sha512-[A-Za-z0-9+/]+={0,2}$/)
  assert.equal(Buffer.from(integrity.slice(7), 'base64').length, 64, 'INVALID_REGISTRY_INTEGRITY')
  assert.equal(
    `sha512-${Buffer.from(integrity.slice(7), 'base64').toString('base64')}`,
    integrity,
    'NON_CANONICAL_REGISTRY_INTEGRITY'
  )
  if (name !== '@adea-ai/runtime-sdk')
    assert.equal(webManifest?.dependencies?.[name], version, 'EXACT_REGISTRY_MANIFEST_PIN_REQUIRED')

  const root = realpathSync(consumerRoot)
  const encoded = name.replaceAll('/', '+')
  const storeEntry = join(root, 'node_modules', '.bun', `${encoded}@${version}`)
  const installed = realpathSync(installedRoot)
  const projectPackage = join(storeEntry, 'node_modules', name)
  assert.equal(realpathSync(projectPackage), installed, 'CONSUMER_STORE_BINDING_MISMATCH')
  let layout
  if (lstatSync(storeEntry).isSymbolicLink()) {
    assert.ok(cacheRoot, 'BUN_CACHE_ROOT_REQUIRED')
    const links = join(realpathSync(cacheRoot), 'links')
    assert.equal(realpathSync(links), links, 'LINKED_CACHE_ROOT_REFUSED')
    const target = realpathSync(storeEntry)
    assert.equal(dirname(target), links, 'NON_BUN_GLOBAL_STORE_TARGET_REFUSED')
    assert.match(
      basename(target),
      new RegExp(`^${escaped(encoded)}@${escaped(version)}-[a-f0-9]{16}$`)
    )
    assert.equal(installed, join(target, 'node_modules', name), 'GLOBAL_PACKAGE_BINDING_MISMATCH')
    assert.equal(lstatSync(installed).isSymbolicLink(), false, 'LINKED_GLOBAL_PACKAGE_REFUSED')
    assert.ok(registryArchive, 'REGISTRY_ARCHIVE_REQUIRED_FOR_GLOBAL_STORE')
    layout = 'bun-global-store'
  } else {
    assert.equal(lstatSync(storeEntry).isDirectory(), true, 'REGULAR_PROJECT_STORE_REQUIRED')
    assert.equal(realpathSync(storeEntry), storeEntry, 'LINKED_PROJECT_STORE_REFUSED')
    assert.equal(installed, projectPackage, 'LINKED_PROJECT_PACKAGE_REFUSED')
    layout = 'project-store'
  }
  const registryComparedFiles = registryArchive
    ? archivePayload(registryArchive, installed, name, version, integrity)
    : undefined
  return {
    layout,
    registryResolution: resolution[0],
    registryIntegrity: integrity,
    ...(registryComparedFiles === undefined ? {} : { registryComparedFiles }),
  }
}

/** Bind the schemas loaded by each verified SDK to the verified contracts instance. */
export function assertContractsDependencyEdges({ sdkEntry, runtimeEntry, contractsEntry }) {
  const expected = realpathSync(contractsEntry)
  assert.equal(
    realpathSync(createRequire(sdkEntry).resolve('@adea-ai/contracts')),
    expected,
    'SDK_CONTRACTS_INSTANCE_MISMATCH'
  )
  assert.equal(
    realpathSync(createRequire(runtimeEntry).resolve('@adea-ai/contracts')),
    expected,
    'RUNTIME_SDK_CONTRACTS_INSTANCE_MISMATCH'
  )
}
