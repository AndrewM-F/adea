// Warm App Library status and module loads must not re-read and re-parse the same package and source
// lists for every app or verification. These tests pin that work stays bounded and that a changed
// file, a failed save and source edits still win over the caches.
import { afterEach, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { createAppPackagesHost } from '../shell/src/app-packages/host'
import { createAppInstaller } from '../shell/src/app-packages/installer'
import { createAppSourceStore } from '../shell/src/app-packages/sources'
import type { VaultKeyStore } from '../shell/src/dev-runtime/vault'

const folders: string[] = []
afterEach(() => {
  for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true })
})

function folder(): string {
  const path = mkdtempSync(join(tmpdir(), 'app-packages-cache-'))
  folders.push(path)
  return path
}

const vault = {
  get: () => null,
  set: () => undefined,
  delete: () => undefined,
} as unknown as VaultKeyStore

const ID = 'dev.example.notes'
const OTHER = 'dev.example.clock'

function writeApp(dir: string, id = ID, version = '1.0.0'): string {
  const manifest = {
    schema: 'adea.app/v1',
    id,
    version,
    name: id,
    publisher: 'Example',
    description: 'A fixture app',
    kind: 'module',
    sdk: 1,
    module: { entry: 'app/main.js' },
    permissions: [],
    minAdea: '0.1.0',
  }
  for (const [path, text] of Object.entries({
    'adea-app.json': JSON.stringify(manifest),
    'app/main.js': `export default ${JSON.stringify(version)}\n`,
  })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  return dir
}

function hostAt(root: string, fetchMock?: typeof fetch) {
  return createAppPackagesHost({
    root,
    releaseBase: 'https://releases.example.dev/',
    vault,
    adeaVersion: '1.0.0',
    builtInSources: [],
    policyPath: null,
    sidecarSandbox: null,
    fetch: fetchMock ?? ((() => Promise.reject(new Error('offline'))) as typeof fetch),
  })
}

async function install(host: ReturnType<typeof hostAt>, dir: string) {
  const preview = await host.stageFolder(dir)
  await host.installStaged(preview.token, preview.app.permissions)
}

function catalogEntry(id: string, version: string, name: string) {
  return {
    id,
    version,
    name,
    publisher: 'Example',
    description: 'A catalog app',
    kind: 'module',
    permissions: [],
    minAdea: '0.1.0',
    url: `packages/${id}-${version}.tar.gz`,
    sha256: 'a'.repeat(64),
    bytes: 100,
    unpackedBytes: 200,
    manifestSha256: 'b'.repeat(64),
  }
}

function captureHostOps() {
  const reads: string[] = []
  const stats = new Map<string, number>()
  let parses = 0
  const readFileSyncOriginal = fs.readFileSync
  const statSyncOriginal = fs.statSync
  const parseOriginal = JSON.parse
  const readSpy = spyOn(fs, 'readFileSync').mockImplementation(((
    path: Parameters<typeof fs.readFileSync>[0],
    ...rest: unknown[]
  ) => {
    reads.push(String(path))
    return (readFileSyncOriginal as (...args: unknown[]) => unknown)(path, ...rest)
  }) as typeof fs.readFileSync)
  const statSpy = spyOn(fs, 'statSync').mockImplementation(((
    path: Parameters<typeof fs.statSync>[0],
    ...rest: unknown[]
  ) => {
    const key = String(path)
    stats.set(key, (stats.get(key) ?? 0) + 1)
    return (statSyncOriginal as (...args: unknown[]) => unknown)(path, ...rest)
  }) as typeof fs.statSync)
  const parseSpy = spyOn(JSON, 'parse').mockImplementation(((
    ...args: Parameters<typeof JSON.parse>
  ) => {
    parses += 1
    return parseOriginal(...args)
  }) as typeof JSON.parse)
  return {
    reads,
    stats,
    parses: () => parses,
    restore() {
      readSpy.mockRestore()
      statSpy.mockRestore()
      parseSpy.mockRestore()
    },
  }
}

test('warm status and module loads do not reread or reparse the package and source lists', async () => {
  const root = folder()
  const first = hostAt(root)
  first.addSource(
    {
      id: 'team',
      name: 'Team',
      kind: 'private',
      catalogUrl: 'https://team.example/catalog.json',
      keys: [],
    },
    null
  )
  await install(first, writeApp(folder(), ID))
  await install(first, writeApp(folder(), OTHER))

  const catalog = {
    schema: 'adea.app-catalog/v1',
    source: 'team',
    sequence: 1,
    issuedAt: '2026-12-11T00:00:00Z',
    apps: [
      catalogEntry('dev.example.catalog', '1.0.0', 'Catalog App'),
      catalogEntry('dev.example.catalog', '1.2.0', 'Catalog App'),
      catalogEntry('dev.example.catalog', '1.1.0', 'Catalog App'),
    ],
    revoked: [],
  }
  const host = hostAt(root, (async (url: string | URL | Request) =>
    String(url) === 'https://team.example/catalog.json'
      ? Response.json(catalog)
      : new Response(null, { status: 404 })) as typeof fetch)
  await host.refresh()
  expect(
    host.state().apps.find((app) => app.id === 'dev.example.catalog')?.available?.version
  ).toBe('1.2.0')

  // Warm the caches and parse the present packages once before measuring reuse.
  host.state()
  await host.loadable()
  const stateBefore = host.state()
  const loadableBefore = await host.loadable()
  const withoutFrame = (apps: Awaited<ReturnType<typeof host.loadable>>) =>
    apps.map(({ frame: _frame, ...app }) => app)

  const ops = captureHostOps()
  let state: ReturnType<typeof host.state>
  let loadable: Awaited<ReturnType<typeof host.loadable>>
  try {
    state = host.state()
    loadable = await host.loadable()
  } finally {
    ops.restore()
  }

  expect(state).toEqual(stateBefore)
  expect(withoutFrame(loadable)).toEqual(withoutFrame(loadableBefore))
  const installedFile = join(root, 'installed.json')
  const sourcesFile = join(root, 'sources.json')
  expect(ops.reads.filter((path) => path === installedFile || path === sourcesFile)).toEqual([])
  expect(ops.parses()).toBe(0)
  expect(ops.stats.get(installedFile) ?? 0).toBeLessThanOrEqual(5)
  expect(ops.stats.get(sourcesFile) ?? 0).toBeLessThanOrEqual(3)
})

test('a changed installed list is read again by the same host', async () => {
  const root = folder()
  const host = hostAt(root)
  await install(host, writeApp(folder(), ID))
  expect(host.state().apps.find((app) => app.id === ID)?.name).toBe(ID)

  const file = join(root, 'installed.json')
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  saved.apps[ID].manifest.name = 'Renamed by another writer'
  writeFileSync(file, `${JSON.stringify(saved, null, 2)}\n`)

  expect(host.state().apps.find((app) => app.id === ID)?.name).toBe('Renamed by another writer')
})

test('a failed save leaves the cached installed list at what is on disk', async () => {
  const root = folder()
  const host = hostAt(root)
  await install(host, writeApp(folder(), ID))
  host.state()

  const openSync = fs.openSync
  const full = spyOn(fs, 'openSync').mockImplementation(((
    path: Parameters<typeof fs.openSync>[0],
    flags: Parameters<typeof fs.openSync>[1],
    mode?: Parameters<typeof fs.openSync>[2]
  ) => {
    if (flags === 'wx' && String(path).includes('installed.json'))
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    return openSync(path, flags, mode)
  }) as typeof fs.openSync)
  try {
    expect(() => host.uninstall(ID, true)).toThrow('ENOSPC')
  } finally {
    full.mockRestore()
  }

  expect(host.state().apps.map((app) => app.id)).toEqual([ID])
  expect((await host.loadable()).map((app) => app.id)).toEqual([ID])
})

test('the source list cache reuses the parsed file and follows external edits and saves', () => {
  const root = folder()
  const file = join(root, 'sources.json')
  const source = (id: string, name = id) => ({
    id,
    name,
    kind: 'private' as const,
    catalogUrl: `https://${id}.example.dev/catalog.json`,
    keys: [],
  })
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, sources: [source('team', 'Team')] }))
  const store = createAppSourceStore({ root, builtIn: [], vault })
  expect(store.get('team')?.name).toBe('Team')

  const reads = spyOn(fs, 'readFileSync')
  const parses = spyOn(JSON, 'parse')
  try {
    for (let index = 0; index < 20; index += 1) {
      expect(store.get('team')?.id).toBe('team')
      expect(store.list()).toHaveLength(1)
    }
    expect(reads).not.toHaveBeenCalled()
    expect(parses).not.toHaveBeenCalled()
  } finally {
    reads.mockRestore()
    parses.mockRestore()
  }

  writeFileSync(file, JSON.stringify({ schemaVersion: 1, sources: [source('extra', 'Extra')] }))
  expect(store.list().map((item) => item.id)).toEqual(['extra'])
  store.add(source('added'), null)
  expect(store.get('added')).toBeDefined()
  store.remove('added')
  expect(store.get('added')).toBeUndefined()
})

test('a save replaced by another writer is read back instead of cached as stale', () => {
  const root = folder()
  const installer = createAppInstaller({ root })
  const config = 'fixture-config'
  installer.recordCatalogCheck('team', config, 100)
  expect(installer.lastCatalogCheck('team', config)).toBe(100)

  const file = join(root, 'installed.json')
  const replaced = JSON.parse(readFileSync(file, 'utf8'))
  replaced.catalogChecks.team.checkedAt = 200
  const secondWriter = join(root, 'second-writer.tmp')
  writeFileSync(secondWriter, `${JSON.stringify(replaced, null, 2)}\n`)

  const renameSync = fs.renameSync
  let replacedAfterRename = false
  const spy = spyOn(fs, 'renameSync').mockImplementation(((
    from: Parameters<typeof fs.renameSync>[0],
    to: Parameters<typeof fs.renameSync>[1]
  ) => {
    renameSync(from, to)
    if (!replacedAfterRename && String(to) === file) {
      replacedAfterRename = true
      renameSync(secondWriter, file)
    }
  }) as typeof fs.renameSync)
  try {
    installer.recordCatalogCheck('team', config, 100)
  } finally {
    spy.mockRestore()
  }

  expect(replacedAfterRename).toBe(true)
  expect(installer.lastCatalogCheck('team', config)).toBe(200)
  expect(installer.lastCatalogCheck('team', config)).toBe(200)
  installer.recordCatalogCheck('team', config, 300)
  expect(installer.lastCatalogCheck('team', config)).toBe(300)
})
