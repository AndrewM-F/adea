import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  assertRegistryPackageOrigin,
  assertContractsDependencyEdges,
} from './control-plane-child-joined/installed-package-origin.mjs'

const packageName = '@adea-ai/contracts'
const version = '1.23.1'
const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function packageFiles(overrides: Record<string, string> = {}) {
  return {
    'package.json': JSON.stringify({
      name: packageName,
      version,
      type: 'module',
      exports: './dist/index.js',
    }),
    'dist/index.js': 'export const contractVersion = "1.23.1"\n',
    ...overrides,
  }
}

function writePackage(root: string, files: Record<string, string>) {
  mkdirSync(root, { recursive: true })
  for (const [file, contents] of Object.entries(files)) {
    const path = join(root, file)
    mkdirSync(resolve(path, '..'), { recursive: true })
    writeFileSync(path, contents)
  }
}

function archivePackage(files: Record<string, string>, archivePath: string) {
  const staging = join(archivePath, '..', 'staging')
  writePackage(join(staging, 'package'), files)
  execFileSync('tar', ['-czf', archivePath, '-C', staging, 'package'])
  return sha512File(archivePath)
}

function sha512File(path: string) {
  return `sha512-${createHash('sha512').update(readFileSync(path)).digest('base64')}`
}

function fixture(layout: 'project-store' | 'bun-global-store' = 'project-store') {
  const root = mkdtempSync(join(tmpdir(), 'package-origin-'))
  directories.push(root)
  const consumerRoot = join(root, 'consumer')
  const cacheRoot = join(root, 'bun-cache')
  const archiveRoot = join(root, 'archives')
  const archivePath = join(archiveRoot, 'contracts.tgz')
  const files = packageFiles()
  const integrity = archivePackage(files, archivePath)
  const storeEntry = join(consumerRoot, 'node_modules', '.bun', `@adea-ai+contracts@${version}`)
  const versionedStore = join(storeEntry, 'node_modules', '@adea-ai', 'contracts')
  mkdirSync(resolve(storeEntry, '..'), { recursive: true })

  let storeTarget = versionedStore
  let cacheEntry: string | undefined
  if (layout === 'project-store') {
    writePackage(versionedStore, files)
  } else {
    cacheEntry = join(cacheRoot, 'links', `@adea-ai+contracts@${version}-7177d9645622a4f0`)
    const linkedPackage = join(cacheEntry, 'node_modules', '@adea-ai', 'contracts')
    writePackage(linkedPackage, files)
    symlinkSync(cacheEntry, storeEntry, 'dir')
    storeTarget = linkedPackage
  }

  const direct = join(consumerRoot, 'node_modules', '@adea-ai', 'contracts')
  mkdirSync(resolve(direct, '..'), { recursive: true })
  symlinkSync(versionedStore, direct, 'dir')
  const lockfile = {
    packages: {
      [packageName]: [`${packageName}@${version}`, '', {}, integrity],
    },
  }
  const webManifest = { dependencies: { [packageName]: version } }
  return {
    root,
    consumerRoot,
    cacheRoot,
    archivePath,
    storeEntry,
    storeTarget,
    versionedStore,
    cacheEntry,
    files,
    integrity,
    lockfile,
    webManifest,
    args(overrides: Record<string, unknown> = {}) {
      return {
        name: packageName,
        version,
        installedRoot: realpathSync(storeTarget),
        consumerRoot,
        lockfile,
        webManifest,
        cacheRoot,
        registryArchive: archivePath,
        ...overrides,
      }
    },
  }
}

function rejectsOrigin(args: Parameters<typeof assertRegistryPackageOrigin>[0]) {
  expect(() => assertRegistryPackageOrigin(args)).toThrow()
}

test('accepts a registry package physically in the consuming project store', () => {
  const f = fixture()
  expect(assertRegistryPackageOrigin(f.args())).toMatchObject({
    layout: 'project-store',
    registryResolution: `${packageName}@${version}`,
    registryIntegrity: f.integrity,
    registryComparedFiles: 2,
  })
})

test('accepts the documented Bun global links layout only when its registry archive matches', () => {
  const f = fixture('bun-global-store')
  expect(assertRegistryPackageOrigin(f.args())).toMatchObject({
    layout: 'bun-global-store',
    registryResolution: `${packageName}@${version}`,
    registryIntegrity: f.integrity,
    registryComparedFiles: 2,
  })
})

test('rejects a cache lookalike whose package is not at the documented links package path', () => {
  const f = fixture('bun-global-store')
  const fakeEntry = join(
    f.cacheRoot,
    'links',
    `@adea-ai+contracts@${version}-7177d9645622a4f0`,
    'contracts'
  )
  cpSync(f.storeTarget, fakeEntry, { recursive: true, dereference: true })
  rmSync(f.storeEntry, { recursive: true })
  symlinkSync(fakeEntry, f.storeEntry, 'dir')
  rejectsOrigin(f.args({ installedRoot: realpathSync(fakeEntry) }))
})

test('rejects an identical package symlinked from outside the direct Bun cache links root', () => {
  const f = fixture()
  const outside = join(f.root, 'lookalike')
  cpSync(f.versionedStore, outside, { recursive: true, dereference: true })
  rmSync(f.versionedStore, { recursive: true })
  symlinkSync(outside, f.versionedStore, 'dir')
  rejectsOrigin(f.args({ installedRoot: realpathSync(f.versionedStore) }))
})

test('rejects an identical workspace package reached through the project Bun store path', () => {
  const f = fixture()
  const workspacePackage = join(f.consumerRoot, 'packages', 'contracts')
  writePackage(workspacePackage, f.files)
  rmSync(f.versionedStore, { recursive: true })
  symlinkSync(workspacePackage, f.versionedStore, 'dir')
  rejectsOrigin(f.args({ installedRoot: realpathSync(f.versionedStore) }))
})

test('rejects workspace and non-registry manifest or lock resolutions despite matching bytes', () => {
  const resolutions = [
    'workspace:*',
    'file:../contracts',
    'link:../contracts',
    'github:adea/contracts',
  ]
  for (const resolution of resolutions) {
    const f = fixture()
    const badLockfile = structuredClone(f.lockfile)
    badLockfile.packages[packageName] = [`${packageName}@${resolution}`, '', {}, f.integrity]
    rejectsOrigin(f.args({ lockfile: badLockfile }))
    rejectsOrigin(f.args({ webManifest: { dependencies: { [packageName]: resolution } } }))
  }
})

test('rejects missing lock integrity and a global-store link without the registry archive', () => {
  const f = fixture()
  const missingIntegrity = structuredClone(f.lockfile)
  missingIntegrity.packages[packageName] = [`${packageName}@${version}`, '', {}]
  rejectsOrigin(f.args({ lockfile: missingIntegrity }))
  const global = fixture('bun-global-store')
  rejectsOrigin(global.args({ registryArchive: undefined }))
})

test('rejects a registry archive whose SHA-512 does not match the lockfile', () => {
  const f = fixture()
  const badLockfile = structuredClone(f.lockfile)
  badLockfile.packages[packageName][3] = 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
  rejectsOrigin(f.args({ lockfile: badLockfile }))
})

test('rejects altered, extra and symlinked installed payload files', () => {
  const tampered = fixture()
  writeFileSync(join(tampered.versionedStore, 'dist', 'index.js'), 'export const tampered = true\n')
  rejectsOrigin(tampered.args())

  const extra = fixture()
  writeFileSync(join(extra.versionedStore, 'dist', 'extra.js'), 'export const extra = true\n')
  rejectsOrigin(extra.args())

  const linked = fixture()
  const outside = join(linked.root, 'linked-payload.js')
  writeFileSync(outside, 'export const linked = true\n')
  symlinkSync(outside, join(linked.versionedStore, 'dist', 'linked.js'))
  rejectsOrigin(linked.args())
})

test('rejects a linked registry archive payload even if installed bytes mirror the link target', () => {
  const f = fixture()
  const staging = join(f.root, 'linked-archive-staging')
  writePackage(join(staging, 'package'), f.files)
  symlinkSync('index.js', join(staging, 'package', 'dist', 'linked.js'))
  const archive = join(f.root, 'linked-archive.tgz')
  execFileSync('tar', ['-czf', archive, '-C', staging, 'package'])
  // The installed package is ordinary files with matching extracted bytes; tar entry type differs.
  // tar -xOf returns no payload for a symlink; mirror those exact empty bytes to
  // ensure the rejection depends on entry type, not a coincidental content mismatch.
  writeFileSync(join(f.versionedStore, 'dist', 'linked.js'), '')
  const lockfile = structuredClone(f.lockfile)
  lockfile.packages[packageName][3] = sha512File(archive)
  rejectsOrigin(f.args({ registryArchive: archive, lockfile }))
})

test('rejects archive package identity and payload disagreement with the selected package', () => {
  const f = fixture()
  const archive = join(f.root, 'wrong-identity.tgz')
  const wrongIntegrity = archivePackage(
    {
      ...f.files,
      'package.json': JSON.stringify({ name: '@adea-ai/other', version: '9.9.9' }),
    },
    archive
  )
  const lockfile = structuredClone(f.lockfile)
  lockfile.packages[packageName][3] = wrongIntegrity
  rejectsOrigin(f.args({ registryArchive: archive, lockfile }))
})

function contractsEdges() {
  const f = fixture()
  const sdk = join(
    f.consumerRoot,
    'node_modules',
    '.bun',
    '@adea-ai+sdk@1.22.1',
    'node_modules',
    '@adea-ai',
    'sdk'
  )
  const runtime = join(
    f.consumerRoot,
    'node_modules',
    '.bun',
    '@adea-ai+runtime-sdk@1.17.2',
    'node_modules',
    '@adea-ai',
    'runtime-sdk'
  )
  for (const [root, name] of [
    [sdk, '@adea-ai/sdk'],
    [runtime, '@adea-ai/runtime-sdk'],
  ]) {
    writePackage(root!, {
      'package.json': JSON.stringify({ name, main: './dist/index.js' }),
      'dist/index.js': 'export const fixture = true',
    })
    symlinkSync(f.versionedStore, join(root!, '..', 'contracts'), 'dir')
  }
  return {
    f,
    sdk,
    runtime,
    args: {
      sdkEntry: join(sdk, 'dist/index.js'),
      runtimeEntry: join(runtime, 'dist/index.js'),
      contractsEntry: join(f.versionedStore, 'dist/index.js'),
    },
  }
}

test('SDK and runtime must resolve the verified contracts instance, not only matching package payloads', () => {
  const { args } = contractsEdges()
  expect(() => assertContractsDependencyEdges(args)).not.toThrow()
})

for (const edge of ['sdk', 'runtime'] as const)
  test(`rejects a substituted ${edge} contracts sibling outside its package payload`, () => {
    const state = contractsEdges()
    const substitute = join(state.f.root, 'substitute-contracts')
    writePackage(substitute, state.f.files)
    const sibling = join(state[edge], '..', 'contracts')
    rmSync(sibling)
    symlinkSync(substitute, sibling, 'dir')
    expect(() => assertContractsDependencyEdges(state.args)).toThrow(
      edge === 'sdk' ? 'SDK_CONTRACTS_INSTANCE_MISMATCH' : 'RUNTIME_SDK_CONTRACTS_INSTANCE_MISMATCH'
    )
  })
