// What an installed app, its sources and its own data survive: a damaged or unreadable file, a full
// disk, and an older or newer Adea's files.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createAppPackagesHost } from '../shell/src/app-packages/host'
import { createAppSourceStore } from '../shell/src/app-packages/sources'
import { createAppStorage } from '../shell/src/app-packages/storage'
import { createAppTrustStore } from '../shell/src/app-packages/trust'
import type { VaultKeyStore } from '../shell/src/dev-runtime/vault'

const ID = 'me.example.notes'
const OTHER = 'me.example.clock'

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

describe('the installed list', () => {
  const list = () => join(root, 'installed.json')

  for (const [name, text] of [
    ['empty', ''],
    ['cut off', '{"schemaVersion":1,"apps":{"me.exa'],
    ['another shape', '[]'],
  ] as const)
    test(`${name}: ADEA starts, and the file, the apps and their data are kept`, async () => {
      const first = open()
      await installed(first, appFolder())
      first.storage.set(ID, 'app:note', 'written by a person')
      writeFileSync(list(), text)

      const host = open()
      expect(versions(host)).toEqual({})
      expect(host.takeLostList()).toBe(true)
      expect(host.takeLostList()).toBe(false)
      expect(open().takeLostList()).toBe(false)
      expect(readFileSync(`${list()}.damaged`, 'utf8')).toBe(text)
      // Later starts keep the packages the damaged list named too.
      await installed(host, appFolder(OTHER))
      expect(versions(open())).toEqual({ [OTHER]: '1.0.0' })
      expect(existsSync(join(root, 'packages', ID, '1.0.0', 'app', 'main.js'))).toBe(true)

      await installed(host, appFolder())
      expect(host.storage.get(ID, 'app:note')).toBe('written by a person')
    })

  test('a list that can be read, or named no app, is not reported lost', async () => {
    const first = open()
    expect(first.takeLostList()).toBe(false)
    writeFileSync(list(), 'cut')
    expect(open().takeLostList()).toBe(false)
  })

  test('one damaged record leaves the other apps installed', async () => {
    const first = open()
    await installed(first, appFolder())
    await installed(first, appFolder(OTHER))
    const saved = JSON.parse(readFileSync(list(), 'utf8'))
    saved.apps[ID] = { id: ID }
    writeFileSync(list(), JSON.stringify(saved))

    const host = open()
    expect(versions(host)).toEqual({ [OTHER]: '1.0.0' })
    expect((await host.loadable()).map((app) => app.id)).toEqual([OTHER])
    // The next save keeps the record as it was, and no later start drops the app's files.
    await installed(host, appFolder(OTHER, '1.1.0'))
    expect(JSON.parse(readFileSync(list(), 'utf8')).apps[ID]).toEqual({ id: ID })
    expect(versions(open())).toEqual({ [OTHER]: '1.1.0' })
    expect(existsSync(join(root, 'packages', ID, '1.0.0', 'app', 'main.js'))).toBe(true)
    // Installing the app again replaces it.
    await installed(host, appFolder())
    expect(versions(open())).toEqual({ [ID]: '1.0.0', [OTHER]: '1.1.0' })
  })

  test('one that cannot be read is never written over, and ADEA still starts', async () => {
    await installed(open(), appFolder())
    rmSync(list())
    mkdirSync(list())

    const host = open()
    await expect(
      host.stageFolder(appFolder(OTHER)).then(({ token }) => host.installStaged(token, []))
    ).rejects.toThrow('EISDIR')
    expect(existsSync(join(root, 'packages', ID, '1.0.0', 'app', 'main.js'))).toBe(true)
  })
})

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
  const file = () => join(root, 'sources.json')
  const store = () => createAppSourceStore({ root, builtIn: [], vault })
  const source = (id: string, more: object = {}) => ({
    id,
    name: id,
    kind: 'private' as const,
    catalogUrl: `https://${id}.example.dev/catalog.json`,
    keys: [],
    ...more,
  })

  test('a damaged file is kept before the next save', () => {
    writeFileSync(file(), '{"schemaVersion":1,"sources":[{"id":"te')
    expect(store().list()).toEqual([])
    store().add(source('team'), null)
    expect(store().list()).toHaveLength(1)
    expect(aside(root, 'sources.json')).toHaveLength(1)
  })

  test("a newer ADEA's file is neither read as empty nor saved over", () => {
    const text = JSON.stringify({ schemaVersion: 2, sources: [source('team')] })
    writeFileSync(file(), text)
    expect(store().list()).toEqual([])
    expect(() => store().add(source('mine'), null)).toThrow('newer version')
    expect(() => store().remove('team')).toThrow('newer version')
    expect(readFileSync(file(), 'utf8')).toBe(text)
  })

  test('a source this ADEA does not understand stays when another is added or removed', () => {
    const later = source('later', { kind: 'team' })
    writeFileSync(file(), JSON.stringify({ schemaVersion: 1, sources: [later, source('team')] }))
    store().add(source('mine'), null)
    store().remove('team')
    expect(JSON.parse(readFileSync(file(), 'utf8')).sources).toEqual([later, source('mine')])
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

  test('a token is never left for a new address, also when it cannot be deleted', () => {
    const at = (host: string) =>
      source('team', { auth: 'bearer', catalogUrl: `https://${host}.example.dev/catalog.json` })
    store().add(at('old'), 'old-token')
    const move = () => {
      const locked = spyOn(vault, 'delete').mockImplementation(() => {
        throw new Error('locked')
      })
      try {
        expect(() => store().add(at('new'), null)).toThrow('locked')
        expect(locked).toHaveBeenCalled()
      } finally {
        locked.mockRestore()
      }
    }
    move()
    expect(store().get('team')?.catalogUrl).toBe('https://old.example.dev/catalog.json')
    // The same when the entry itself was lost with a damaged file.
    writeFileSync(file(), '')
    move()
    expect(store().get('team')).toBeUndefined()
    store().add(at('new'), null)
    expect(store().auth(store().get('team')!)).toBeNull()
  })
})

describe('trusted publishers', () => {
  const file = () => join(root, 'app-trust.json')

  test('a damaged file is kept before the next save, and trusts nothing', () => {
    writeFileSync(file(), '{"publishers":["link:https://a.exam')
    const trust = createAppTrustStore(root)
    expect(trust.publisherTrusted('link:https://a.example.dev')).toBe(false)
    trust.trustPublisher('link:https://b.example.dev')
    expect(aside(root, 'app-trust.json')).toHaveLength(1)
  })

  test('a refused save changes nothing', () => {
    mkdirSync(file())
    const trust = createAppTrustStore(root)
    expect(() => trust.trustPublisher('a')).toThrow()
    expect(trust.publisherTrusted('a')).toBe(false)
    expect(() => trust.setFullAccess(ID, true)).toThrow()
    expect(trust.fullAccess(ID)).toBe(false)
  })
})

test('apps turned off: a damaged file is kept before the next save', async () => {
  await installed(open(), appFolder())
  writeFileSync(join(root, 'apps-off.json'), '["me.exam')
  open().setEnabled(ID, false)
  expect(JSON.parse(readFileSync(join(root, 'apps-off.json'), 'utf8'))).toEqual([ID])
  expect(aside(root, 'apps-off.json')).toHaveLength(1)
})

test('installed apps still load while the disk refuses every save', async () => {
  const source = {
    id: 'team',
    name: 'Team',
    kind: 'private',
    catalogUrl: 'https://team.example.dev/catalog.json',
  }
  const first = open()
  first.addSource(source, null)
  await installed(first, appFolder())
  // An app of that source, so loading rereads its catalog for revocations.
  const list = join(root, 'installed.json')
  const saved = JSON.parse(readFileSync(list, 'utf8'))
  saved.apps[ID].source = 'team'
  saved.catalogChecks = {}
  writeFileSync(list, JSON.stringify(saved))
  const host = open()
  // The write of a new list fails the way a full disk does: its temporary file cannot be made.
  const fs = await import('node:fs')
  const openSync = fs.openSync
  const full = spyOn(fs, 'openSync').mockImplementation(((path, flags, mode) => {
    if (flags === 'wx') throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
    return openSync(path, flags, mode)
  }) as typeof openSync)
  try {
    expect((await host.loadable()).map((app) => app.id)).toEqual([ID])
    expect(full.mock.calls.some(([, flags]) => flags === 'wx')).toBe(true)
  } finally {
    full.mockRestore()
  }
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

test('an uninstall the disk refuses keeps the data, also when a stopping sidecar saved meanwhile', async () => {
  const host = open()
  await installed(host, appFolder())
  host.storage.set(ID, 'app:note', 'written by a person')
  const fs = await import('node:fs')
  const openSync = fs.openSync
  const full = spyOn(fs, 'openSync').mockImplementation(((path, flags, mode) => {
    if (flags === 'wx' && String(path).includes('installed.json')) {
      mkdirSync(join(root, 'data', ID), { recursive: true })
      writeFileSync(join(root, 'data', ID, 'sidecar.log'), 'stopping')
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
    }
    return openSync(path, flags, mode)
  }) as typeof openSync)
  try {
    expect(() => host.uninstall(ID, false)).toThrow('ENOSPC')
  } finally {
    full.mockRestore()
  }
  const next = open()
  expect(versions(next)).toEqual({ [ID]: '1.0.0' })
  expect(next.storage.get(ID, 'app:note')).toBe('written by a person')
})

describe('personal apps', () => {
  const personalRoot = () => join(base, 'personal')

  test('renaming its folder keeps an app and its off switch', async () => {
    appFolder(ID, '1.0.0', join(personalRoot(), 'notes'))
    const host = open({ personalRoot: personalRoot() })
    await host.loadable()
    host.setEnabled(ID, false)
    renameSync(join(personalRoot(), 'notes'), join(personalRoot(), 'my-notes'))
    for (let look = 0; look < 2; look += 1)
      expect((await host.loadable()).map((app) => app.id)).toEqual([ID])
    expect(JSON.parse(readFileSync(join(root, 'apps-off.json'), 'utf8'))).toEqual([ID])
  })

  test('a copy of an app takes over when the first folder is removed', async () => {
    const dir = appFolder(ID, '1.0.0', join(personalRoot(), 'notes'))
    appFolder(ID, '1.0.0', join(personalRoot(), 'notes-copy'))
    const host = open({ personalRoot: personalRoot() })
    await host.loadable()
    rmSync(dir, { recursive: true })
    for (let look = 0; look < 2; look += 1)
      expect((await host.loadable()).map((app) => app.id)).toEqual([ID])
  })

  test('a folder that cannot be listed keeps the installed apps', async () => {
    appFolder(ID, '1.0.0', join(personalRoot(), 'notes'))
    const host = open({ personalRoot: personalRoot() })
    expect((await host.loadable()).map((app) => app.id)).toEqual([ID])
    host.setEnabled(ID, false)

    // A file in the folder's place: it cannot be listed, as with a folder that refuses reads.
    cpSync(personalRoot(), join(base, 'moved'), { recursive: true })
    rmSync(personalRoot(), { recursive: true })
    writeFileSync(personalRoot(), '')
    expect((await host.loadable()).map((app) => app.id)).toEqual([ID])

    // The folder gone is the owner removing the app.
    rmSync(personalRoot())
    expect(await host.loadable()).toEqual([])
  })

  test('a folder whose manifest is missing for a moment keeps the app and its off switch', async () => {
    const dir = appFolder(ID, '1.0.0', join(personalRoot(), 'notes'))
    const host = open({ personalRoot: personalRoot() })
    await host.loadable()
    host.setEnabled(ID, false)
    rmSync(join(dir, 'adea-app.json'))
    expect((await host.loadable()).map((app) => app.id)).toEqual([ID])
    appFolder(ID, '1.1.0', dir)
    await host.loadable()
    expect(versions(host)).toEqual({ [ID]: '1.1.0' })
    expect(JSON.parse(readFileSync(join(root, 'apps-off.json'), 'utf8'))).toEqual([ID])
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

test.skipIf(process.platform === 'win32')(
  'an app export the disk has no room for leaves no cut-off archive behind',
  async () => {
    const dir = appFolder()
    // Each file fits; the archive of all of them does not.
    for (let index = 0; index < 4; index += 1)
      writeFileSync(join(dir, 'app', `${index}.js`), `// ${randomBytes(5000).toString('hex')}\n`)
    await installed(open(), dir)
    const out = join(base, 'exports')
    mkdirSync(out)
    const said = onFullDisk(`
      import { createAppPackagesHost } from '../shell/src/app-packages/host'
      const host = createAppPackagesHost({
        root: ${JSON.stringify(root)}, releaseBase: 'https://releases.example.dev/',
        adeaVersion: '1.0.0', builtInSources: [], policyPath: null, sidecarSandbox: null,
        vault: { get: () => null, set: () => undefined, delete: () => true },
        fetch: () => Promise.reject(new Error('offline')),
      })
      try { host.exportPackage(${JSON.stringify(ID)}, ${JSON.stringify(out)}); console.log('exported') }
      catch (error) { console.log(error.message, error.cause?.code) }
      process.exit(0)
    `)
    expect(said).toBe('export_failed EFBIG\n')
    expect(readdirSync(out)).toEqual([])
  }
)
