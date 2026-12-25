// What an installed app, its sources and its own data survive: a damaged or unreadable file, a full
// disk, and an older or newer Adea's files.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createAppPackagesHost } from '../shell/src/app-packages/host'
import { createAppSourceStore } from '../shell/src/app-packages/sources'
import { createAppStorage } from '../shell/src/app-packages/storage'
import type { VaultKeyStore } from '../shell/src/dev-runtime/vault'

const ID = 'me.example.notes'

let base: string
let root: string
let vault: VaultKeyStore & { entries: Map<string, Buffer> }

function memoryVault() {
  const entries = new Map<string, Buffer>()
  return {
    entries,
    get: (service: string, account: string) => entries.get(`${service}|${account}`) ?? null,
    set: (service: string, account: string, value: Buffer) =>
      void entries.set(`${service}|${account}`, value),
    delete: (service: string, account: string) => entries.delete(`${service}|${account}`),
  } as unknown as VaultKeyStore & { entries: Map<string, Buffer> }
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'adea-kept-data-'))
  root = join(base, 'apps')
  mkdirSync(root)
  vault = memoryVault()
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

/** An app's folder as its owner keeps it. */
function appFolder(id = ID, version = '1.0.0', dir = join(base, `${id}-${version}`)): string {
  mkdirSync(join(dir, 'app'), { recursive: true })
  writeFileSync(join(dir, 'app', 'main.js'), `export default '${version}'\n`)
  writeFileSync(
    join(dir, 'adea-app.json'),
    JSON.stringify({
      schema: 'adea.app/v1',
      id,
      name: id,
      version,
      description: 'Notes',
      publisher: 'Me',
      kind: 'module',
      sdk: 1,
      minAdea: '0.1.0',
      module: { entry: 'app/main.js' },
      permissions: [],
    })
  )
  return dir
}

function open(extra: Partial<Parameters<typeof createAppPackagesHost>[0]> = {}) {
  return createAppPackagesHost({
    root,
    releaseBase: 'https://releases.example.dev/',
    vault,
    adeaVersion: '1.0.0',
    builtInSources: [],
    policyPath: null,
    sidecarSandbox: null,
    fetch: (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch,
    ...extra,
  })
}
type Host = ReturnType<typeof open>

async function installed(host: Host, dir: string): Promise<void> {
  const { token } = await host.stageFolder(dir)
  await host.installStaged(token, [])
}

const versions = (host: Host) =>
  Object.fromEntries(
    host
      .state()
      .apps.filter((app) => app.installed)
      .map((app) => [app.id, app.installed!.version])
  )
const aside = (dir: string, name: string) =>
  readdirSync(dir).filter((entry) => entry.startsWith(`${name}.corrupt-`))

describe("an app's own values", () => {
  const dir = () => join(base, 'data')
  const file = () => join(dir(), 'adea-storage.json')
  const store = () => createAppStorage(() => dir())
  beforeEach(() => mkdirSync(dir()))

  for (const text of ['', '{"app:note":"half', '["a list"]', 'null'])
    test(`damaged (${text || 'empty'}): the file is kept before the next save`, () => {
      writeFileSync(file(), text)
      expect(store().get(ID, 'app:note')).toBeNull()
      store().set(ID, 'app:new', 1)
      expect(store().get(ID, 'app:new')).toBe(1)
      const [kept] = aside(dir(), 'adea-storage.json')
      expect(readFileSync(join(dir(), kept!), 'utf8')).toBe(text)
    })

  test('what is not a regular file is never read, and is kept before the next save', () => {
    const elsewhere = join(base, 'elsewhere.json')
    writeFileSync(elsewhere, '{"app:note":"not the app\'s own"}')
    symlinkSync(elsewhere, file())
    expect(store().get(ID, 'app:note')).toBeNull()
    store().set(ID, 'app:new', 1)
    expect(store().get(ID, 'app:new')).toBe(1)
    expect(readFileSync(elsewhere, 'utf8')).toContain('not the app')
    expect(aside(dir(), 'adea-storage.json')).toHaveLength(1)
  })
})

describe('added sources', () => {
  const store = () => createAppSourceStore({ root, builtIn: [], vault })
  const source = (id: string, more: object = {}) => ({
    id,
    name: id,
    kind: 'private' as const,
    catalogUrl: `https://${id}.example.dev/catalog.json`,
    keys: [],
    ...more,
  })

  test('a refused save keeps the saved token', () => {
    store().add(source('team', { auth: 'bearer' }), 'kept')
    const blocked = spyOn(JSON, 'stringify').mockImplementation(() => {
      throw new Error('ENOSPC')
    })
    try {
      expect(() => store().add(source('team', { auth: 'bearer' }), 'new')).toThrow('ENOSPC')
    } finally {
      blocked.mockRestore()
    }
    expect([...vault.entries.values()].map(String)).toEqual(['kept'])
  })
})

test('an update whose old files cannot be removed is an update, not a failure', async () => {
  const host = open()
  await installed(host, appFolder())
  // Another program holds a file of the old version open, as Windows reports it.
  const fs = await import('node:fs')
  const remove = fs.rmSync
  const old = join(root, 'packages', ID, '1.0.0')
  const held = spyOn(fs, 'rmSync').mockImplementation(((path, options) => {
    if (path === old) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
    remove(path, options)
  }) as typeof remove)
  try {
    await installed(host, appFolder(ID, '1.1.0'))
    expect(held.mock.calls.some(([path]) => path === old)).toBe(true)
  } finally {
    held.mockRestore()
  }
  expect(versions(host)).toEqual({ [ID]: '1.1.0' })
  expect(versions(open())).toEqual({ [ID]: '1.1.0' })
  expect(existsSync(old)).toBe(false)
})

test('the same version installs again after its old files could not be removed once', async () => {
  const host = open()
  const dir = appFolder()
  await installed(host, dir)
  const fs = await import('node:fs')
  const remove = fs.rmSync
  const held = spyOn(fs, 'rmSync').mockImplementation(((path, options) => {
    if (String(path).endsWith('.previous') && existsSync(path))
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
    remove(path, options)
  }) as typeof remove)
  try {
    writeFileSync(join(dir, 'app', 'main.js'), 'export default 2\n')
    await installed(host, dir)
    expect(existsSync(join(root, 'packages', ID, '.1.0.0.previous'))).toBe(true)
  } finally {
    held.mockRestore()
  }
  writeFileSync(join(dir, 'app', 'main.js'), 'export default 3\n')
  await installed(host, dir)
  const main = join(root, 'packages', ID, '1.0.0', 'app', 'main.js')
  expect(readFileSync(main, 'utf8')).toBe('export default 3\n')
})

describe('personal apps', () => {
  const personalRoot = () => join(base, 'personal')

  test('a copy of an app takes over when the first folder is removed', async () => {
    const dir = appFolder(ID, '1.0.0', join(personalRoot(), 'notes'))
    appFolder(ID, '1.0.0', join(personalRoot(), 'notes-copy'))
    const host = open({ personalRoot: personalRoot() })
    await host.loadable()
    rmSync(dir, { recursive: true })
    for (let look = 0; look < 2; look += 1)
      expect((await host.loadable()).map((app) => app.id)).toEqual([ID])
  })
})

/** Runs `script` where no file can grow past 16 KB: a write there stops part-way, as on a full disk. */
function onFullDisk(script: string): string {
  const child = Bun.spawnSync(
    ['bash', '-c', `trap '' XFSZ; ulimit -f 16; exec "$0" -e "$1"`, process.execPath, script],
    { cwd: import.meta.dir }
  )
  return child.stdout.toString() + child.stderr.toString()
}

test.skipIf(process.platform === 'win32')(
  'a download the disk takes only part of is not reported as finished',
  () => {
    const part = join(base, 'file.part')
    const out = onFullDisk(`
      import { downloadPinnedFile } from '../shell/src/verified-download'
      const body = new Uint8Array(40000)
      await downloadPinnedFile('http://127.0.0.1/file', ${JSON.stringify(part)}, {
        label: 'the download', bytes: body.length, host: '127.0.0.1', timeoutMs: 5000,
        fetch: async () => new Response(new ReadableStream({
          start(controller) { controller.enqueue(body); controller.close() },
        })),
      }).then(() => console.log('finished'), (error) => console.log('refused', error.code))
    `)
    expect(out).toBe('refused EFBIG\n')
  }
)
