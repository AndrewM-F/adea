// Installing, updating and removing App Library apps when something on disk or in the app itself
// gets in the way: a damaged record, a folder that can't be deleted yet, a full disk, a sidecar
// that is still saving.
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { afterEach, describe, expect, spyOn, test } from 'bun:test'

import {
  appPackagesCommands,
  createAppPackagesHost,
  type AppLibraryState,
} from '../shell/src/app-packages/host'
import type { AppPermissionGrant } from '../shell/src/app-packages/manifest'
import { packTarGz } from '../shell/src/app-packages/pack'

const folders: string[] = []
afterEach(() => {
  for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true })
})

function folder(): string {
  const path = mkdtempSync(join(tmpdir(), 'adea-installer-'))
  folders.push(path)
  return path
}

type HostOptions = Partial<Parameters<typeof createAppPackagesHost>[0]>

function hostAt(root: string, options: HostOptions = {}) {
  const secrets = new Map<string, Buffer>()
  const key = (service: string, account: string) => `${service}/${account}`
  return createAppPackagesHost({
    root,
    releaseBase: 'https://releases.example.dev/',
    builtInSources: [],
    vault: {
      get: (service, account) => secrets.get(key(service, account)),
      set: (service, account, value) => void secrets.set(key(service, account), value),
      delete: (service, account) => void secrets.delete(key(service, account)),
    } as Parameters<typeof createAppPackagesHost>[0]['vault'],
    adeaVersion: '1.0.0',
    policyPath: null,
    sidecarSandbox: null,
    ...options,
  })
}

type AppInput = Readonly<{
  id?: string
  version?: string
  permissions?: readonly AppPermissionGrant[]
  sidecar?: boolean
}>

/** The files of a small app's package. */
function appFiles(input: AppInput = {}): Record<string, string> {
  return {
    'adea-app.json': JSON.stringify({
      schema: 'adea.app/v1',
      id: input.id ?? 'dev.example.notes',
      version: input.version ?? '1.0.0',
      name: 'Notes',
      publisher: 'Example',
      description: 'Notes',
      kind: 'module',
      sdk: 1,
      module: { entry: 'app/main.js' },
      permissions: input.permissions ?? [],
      minAdea: '0.1.0',
      ...(input.sidecar ? { sidecar: { command: ['side.js'], runtime: 'bun', scope: 'app' } } : {}),
    }),
    'app/main.js': `export default ${JSON.stringify(input.version ?? '1.0.0')}`,
    ...(input.sidecar ? { 'side.js': '' } : {}),
  }
}

/** The same package as an archive; `view` is what one of its views says. */
function archiveOf(input: AppInput = {}, view = ''): Buffer {
  return packTarGz(
    Object.entries({ ...appFiles(input), 'app/view.js': view }).map(([path, text]) => ({
      path,
      data: Buffer.from(text),
    }))
  )
}

/** Writes a package folder for a small app into `dir`. */
function writeApp(dir: string, input: AppInput = {}): string {
  for (const [path, text] of Object.entries(appFiles(input))) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  return dir
}

const ID = 'dev.example.notes'

async function installFolder(host: ReturnType<typeof hostAt>, dir: string) {
  const preview = await host.stageFolder(dir)
  return host.installStaged(preview.token, preview.app.permissions)
}

const versionOf = (state: AppLibraryState, id = ID) =>
  state.apps.find((app) => app.id === id)?.installed?.version

/** Makes deleting `path`, or a folder around it, fail as Windows does while a process uses it. */
function lock(path: string) {
  const real = rmSync
  return spyOn(fs, 'rmSync').mockImplementation((target, options) => {
    if (path === target || path.startsWith(`${String(target)}/`))
      throw Object.assign(new Error(`EBUSY: resource busy or locked, rm '${path}'`), {
        code: 'EBUSY',
      })
    real(target, options)
  })
}

describe('starting with a damaged app folder', () => {
  test('a cut-off installed.json is set aside, and the app installs again with its data', async () => {
    const root = folder()
    const app = writeApp(folder())
    const before = hostAt(root)
    await installFolder(before, app)
    before.storage.set(ID, 'app:draft', 'kept')
    const state = join(root, 'installed.json')
    const text = fs.readFileSync(state, 'utf8')
    writeFileSync(state, text.slice(0, text.length / 2))

    const host = hostAt(root)
    expect(host.state().apps).toEqual([])
    expect(existsSync(`${state}.damaged`)).toBe(true)
    expect(versionOf(await installFolder(host, app))).toBe('1.0.0')
    expect(host.storage.get(ID, 'app:draft')).toBe('kept')
  })

  test('a record without its manifest is dropped and the others stay', async () => {
    const root = folder()
    const before = hostAt(root)
    await installFolder(before, writeApp(folder()))
    await installFolder(before, writeApp(folder(), { id: 'dev.example.broken' }))
    const path = join(root, 'installed.json')
    const state = JSON.parse(fs.readFileSync(path, 'utf8'))
    delete state.apps['dev.example.broken'].manifest
    writeFileSync(path, JSON.stringify(state))

    const host = hostAt(root)
    expect(host.state().apps.map((app) => app.id)).toEqual([ID])
    expect((await host.loadable()).map((app) => app.id)).toEqual([ID])
    expect(await host.startMcpSidecars()).toEqual([])
  })

  test('a leftover package folder that cannot be deleted does not stop the start', () => {
    const root = folder()
    const leftover = join(root, 'packages', 'dev.example.gone', '1.0.0')
    mkdirSync(leftover, { recursive: true })
    const locked = lock(leftover)
    try {
      expect(hostAt(root).state().apps).toEqual([])
      expect(existsSync(leftover)).toBe(true)
    } finally {
      locked.mockRestore()
    }
    hostAt(root)
    expect(existsSync(leftover)).toBe(false)
  })
})

/** A sidecar that is up at once and ends only when `exit` is called. */
function slowSidecar() {
  const { promise: exited, resolve: exit } = Promise.withResolvers<void>()
  const { promise: asked, resolve: stop } = Promise.withResolvers<void>()
  const spawn: HostOptions['spawn'] = () => ({
    process: { stop, exited },
    firstLine: Promise.resolve('{}'),
  })
  return { spawn, exit, asked }
}

describe('a sidecar that is still saving', () => {
  test('deleting an app and its data waits until its sidecar has ended', async () => {
    const root = folder()
    const { spawn, exit, asked } = slowSidecar()
    const host = hostAt(root, { spawn })
    await installFolder(host, writeApp(folder(), { sidecar: true }))
    await host.startSidecar(ID)
    const data = join(root, 'data', ID)

    const removed = appPackagesCommands(host).app_packages_uninstall!({ id: ID, keepData: false })
    await asked
    // What a sidecar does with its last moments: it writes its state out.
    mkdirSync(data, { recursive: true })
    writeFileSync(join(data, 'state.json'), '{"account":"me"}')
    exit()

    expect(versionOf((await removed) as AppLibraryState)).toBeUndefined()
    expect(existsSync(data)).toBe(false)
  })

  test('a new build replaces the files only once the running sidecar has ended', async () => {
    const root = folder()
    const { spawn, exit, asked } = slowSidecar()
    const host = hostAt(root, { spawn })
    const app = writeApp(folder(), { sidecar: true })
    await installFolder(host, app)
    await host.startSidecar(ID)

    writeFileSync(join(app, 'app/main.js'), 'export default "edited"')
    const installing = installFolder(host, app)
    await asked
    const main = join(root, 'packages', ID, '1.0.0', 'app/main.js')
    expect(fs.readFileSync(main, 'utf8')).not.toContain('edited')
    exit()
    await installing
    expect(fs.readFileSync(main, 'utf8')).toContain('edited')
  })
})

describe('an old version whose folder is still in use', () => {
  test('the new version is installed all the same, and the old folder goes at the next start', async () => {
    const root = folder()
    const host = hostAt(root)
    await installFolder(host, writeApp(folder()))
    const old = join(root, 'packages', ID, '1.0.0')
    const next = writeApp(folder(), { version: '1.1.0' })
    const locked = lock(old)
    try {
      expect(versionOf(await installFolder(host, next))).toBe('1.1.0')
    } finally {
      locked.mockRestore()
    }
    expect(existsSync(old)).toBe(true)
    expect(versionOf(hostAt(root).state())).toBe('1.1.0')
    expect(existsSync(old)).toBe(false)
  })

  test('an uninstall still removes the app and its data', async () => {
    const root = folder()
    const host = hostAt(root)
    await installFolder(host, writeApp(folder()))
    const locked = lock(join(root, 'packages', ID, '1.0.0'))
    try {
      expect(versionOf(host.uninstall(ID, false))).toBeUndefined()
    } finally {
      locked.mockRestore()
    }
    expect(existsSync(join(root, 'data', ID))).toBe(false)
  })
})

const full = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })

describe('a full disk', () => {
  test('while downloading, unpacking or copying is reported as a full disk', async () => {
    const host = hostAt(folder(), { fetch: (async () => new Response('x')) as typeof fetch })
    const app = writeApp(folder())
    const failing = [
      spyOn(fs, 'writeSync').mockImplementation(() => {
        throw full()
      }),
      spyOn(fs, 'copyFileSync').mockImplementation(() => {
        throw full()
      }),
    ]
    try {
      await expect(host.addLink('https://example.dev/notes.tar.gz')).rejects.toThrow('disk_full')
      await expect(host.stageFolder(app)).rejects.toThrow('disk_full')
    } finally {
      for (const mock of failing) mock.mockRestore()
    }
  })

  test('while the app is recorded is reported too, and the app is not installed', async () => {
    const host = hostAt(folder())
    const preview = await host.stageFolder(writeApp(folder()))
    const failing = spyOn(fs, 'fsyncSync').mockImplementation(() => {
      throw full()
    })
    try {
      await expect(host.installStaged(preview.token, [])).rejects.toThrow('disk_full')
    } finally {
      failing.mockRestore()
    }
    expect(host.state().apps).toEqual([])
  })
})

describe("an edit to the owner's own app in ~/.adea/apps", () => {
  const running = (root: string, version = '1.0.0') =>
    fs.readFileSync(join(root, 'packages', ID, version, 'app/main.js'), 'utf8')

  test('replaces the files only once its running sidecar has ended', async () => {
    const root = folder()
    const personalRoot = folder()
    const app = writeApp(join(personalRoot, 'notes'), { sidecar: true })
    const { spawn, exit, asked } = slowSidecar()
    const host = hostAt(root, { personalRoot, spawn })
    await host.loadable()
    await host.startSidecar(ID)

    writeFileSync(join(app, 'app/main.js'), 'export default "edited"')
    const loading = host.loadable()
    await asked
    expect(running(root)).not.toContain('edited')
    exit()
    await loading
    expect(running(root)).toContain('edited')
  })

  test('is installed at the next look when the disk was full the first time', async () => {
    const root = folder()
    const personalRoot = folder()
    const app = writeApp(join(personalRoot, 'notes'))
    const host = hostAt(root, { personalRoot })
    await host.loadable()

    writeFileSync(join(app, 'app/main.js'), 'export default "edited"')
    const failing = spyOn(fs, 'copyFileSync').mockImplementation(() => {
      throw full()
    })
    try {
      await host.loadable()
    } finally {
      failing.mockRestore()
    }
    expect(running(root)).not.toContain('edited')
    await host.loadable()
    expect(running(root)).toContain('edited')
  })
})

describe("an app's saved values", () => {
  const stored = (root: string) => join(root, 'data', ID, 'adea-storage.json')

  test('survive a save made while their file could not be read', async () => {
    const root = folder()
    const host = hostAt(root)
    await installFolder(host, writeApp(folder()))
    host.storage.set(ID, 'app:notes', ['one', 'two'])
    const open = fs.openSync
    const failing = spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
      if (path === stored(root))
        throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' })
      return open(path, flags, mode)
    })
    try {
      expect(() => host.storage.set(ID, 'app:tab', 'today')).toThrow()
    } finally {
      failing.mockRestore()
    }
    expect(host.storage.get(ID, 'app:notes')).toEqual(['one', 'two'])
  })

  test('are set aside, not overwritten, when their file is damaged', async () => {
    const root = folder()
    const host = hostAt(root)
    await installFolder(host, writeApp(folder()))
    host.storage.set(ID, 'app:notes', ['one', 'two'])
    const damaged = fs.readFileSync(stored(root), 'utf8').slice(0, -1)
    writeFileSync(stored(root), damaged)

    host.storage.set(ID, 'app:tab', 'today')
    expect(host.storage.get(ID, 'app:tab')).toBe('today')
    const aside = fs
      .readdirSync(dirname(stored(root)))
      .filter((name) => name.startsWith(`${basename(stored(root))}.corrupt-`))
    expect(aside).toHaveLength(1)
    expect(fs.readFileSync(join(dirname(stored(root)), aside[0]!), 'utf8')).toBe(damaged)
  })
})

test('every window hears of an install, an update and an uninstall once it is done', async () => {
  const heard: unknown[] = []
  const root = folder()
  const host = hostAt(root, {
    publish: (event, payload) => heard.push([event, payload, versionOf(host.state())]),
  })
  await installFolder(host, writeApp(folder()))
  await installFolder(host, writeApp(folder(), { version: '1.1.0' }))
  host.uninstall(ID, true)
  expect(heard).toEqual([
    ['app-packages-changed', { ids: [ID] }, '1.0.0'],
    ['app-packages-changed', { ids: [ID] }, '1.1.0'],
    ['app-packages-changed', { ids: [ID] }, undefined],
  ])
})

test('an app whose files changed on disk is marked damaged until it is installed again', async () => {
  const root = folder()
  const host = hostAt(root)
  const app = writeApp(folder())
  expect((await installFolder(host, app)).apps[0]!.damaged).toBeUndefined()
  fs.appendFileSync(join(root, 'packages', ID, '1.0.0', 'app/main.js'), '// edited')
  expect(await host.loadable()).toEqual([])
  expect(host.state().apps[0]!.damaged).toBe(true)
  expect((await installFolder(host, app)).apps[0]!.damaged).toBeUndefined()
})

test('a permission left out can be allowed later, and only one the app asked for', async () => {
  const host = hostAt(folder())
  const app = writeApp(folder(), { permissions: ['clipboard-write'] })
  const staged = await host.stageFolder(app)
  await host.installStaged(staged.token, [])
  const setGrants = appPackagesCommands(host).app_packages_set_grants!
  await setGrants({ id: ID, grants: ['clipboard-write'] })
  expect((await host.loadable())[0]!.grants).toEqual(['clipboard-write'])
  expect(() => setGrants({ id: ID, grants: ['notifications'] })).toThrow('grants_invalid')
})

/** What the open window loads an installed app from. */
const moduleUrl = async (host: ReturnType<typeof hostAt>) => (await host.loadable())[0]!.url

test('a link package installed again with other content under the same version is loaded anew', async () => {
  let archive = archiveOf({}, 'first')
  const host = hostAt(folder(), {
    fetch: (async () => new Response(new Uint8Array(archive))) as unknown as typeof fetch,
  })
  const install = async () => {
    const added = await host.addLink('https://example.dev/notes.tar.gz')
    if (added.kind !== 'package') throw new Error('not a package')
    await host.installStaged(added.preview.token, [])
    return moduleUrl(host)
  }
  const first = await install()
  expect(await install()).toBe(first)
  archive = archiveOf({}, 'second')
  expect(await install()).not.toBe(first)
})

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

/** A host with one added catalog that offers the app; `download` answers for its archive. */
async function hostWithCatalog(download: () => Response, options: HostOptions = {}) {
  const manifest = appFiles()['adea-app.json']!
  const archive = archiveOf()
  const { schema: _schema, sdk: _sdk, module: _module, ...listed } = JSON.parse(manifest)
  const catalog = {
    schema: 'adea.app-catalog/v1',
    source: 'team-apps',
    sequence: 1,
    issuedAt: '2026-12-11T00:00:00Z',
    apps: [
      {
        ...listed,
        url: 'notes.tar.gz',
        sha256: sha256(archive),
        bytes: archive.length,
        unpackedBytes: 1_000_000,
        manifestSha256: sha256(manifest),
      },
    ],
    revoked: [],
  }
  const host = hostAt(folder(), {
    fetch: (async (url: URL) =>
      String(url).endsWith('.json')
        ? Response.json(catalog)
        : download()) as unknown as typeof fetch,
    ...options,
  })
  await host.addLink('https://example.dev/catalog.json')
  const { source } = host.state().apps[0]!
  return { host, archive, install: () => host.install({ source, id: ID, grants: [] }) }
}

/** An archive that sends its first bytes, then the rest once `finish` is called. */
function slowArchive() {
  const archive = archiveOf()
  const { promise: rest, resolve: finish } = Promise.withResolvers<void>()
  const respond = () =>
    new Response(
      new ReadableStream({
        async start(controller) {
          controller.enqueue(new Uint8Array(archive.subarray(0, 100)))
          await rest
          controller.enqueue(new Uint8Array(archive.subarray(100)))
          controller.close()
        },
      })
    )
  return { respond, finish }
}

/** Waits until the first bytes of the app's download are in. */
async function downloading(host: ReturnType<typeof hostAt>) {
  while (host.state().apps[0]?.progress?.bytes !== 100) await new Promise(setImmediate)
}

test("a second window's install of the same app leaves the first one's progress alone", async () => {
  const { respond, finish } = slowArchive()
  const { host, install } = await hostWithCatalog(respond)
  const first = install()
  await downloading(host)
  await expect(install()).rejects.toThrow('busy')
  expect(host.state().apps[0]!.progress?.bytes).toBe(100)
  finish()
  expect(versionOf(await first)).toBe('1.0.0')
})

test('a new app is handed over as just installed until a window has turned it on or off', async () => {
  const { host, install } = await hostWithCatalog(() => new Response(new Uint8Array(archiveOf())))
  const commands = appPackagesCommands(host)
  const fresh = async () => (await host.loadable()).map((app) => app.justInstalled ?? false)
  await install()
  expect(await fresh()).toEqual([true])
  await commands.app_packages_set_enabled!({ id: ID, enabled: true })
  expect(await fresh()).toEqual([false])
})

describe('a download that stops coming in', () => {
  test('is given up, and the app can be installed again', async () => {
    let { respond, finish } = slowArchive()
    const { host, install } = await hostWithCatalog(() => respond(), { stalledMs: 20 })
    await expect(install()).rejects.toThrow('download_stalled')
    expect(host.state().apps[0]!.progress).toBeUndefined()
    ;({ respond, finish } = slowArchive())
    finish()
    expect(versionOf(await install())).toBe('1.0.0')
  })

  test('is given up too when the server never answers, for a link as well', async () => {
    const never = () => new Promise<Response>(() => undefined)
    const host = hostAt(folder(), { fetch: never as unknown as typeof fetch, stalledMs: 20 })
    await expect(host.addLink('https://example.dev/notes.tar.gz')).rejects.toThrow(
      'download_stalled'
    )
  })

  test('can be cancelled, and nothing is installed', async () => {
    const { respond } = slowArchive()
    const { host, install } = await hostWithCatalog(respond)
    const commands = appPackagesCommands(host)
    const installing = install()
    await downloading(host)
    await commands.app_packages_cancel!({ id: ID })
    await expect(installing).rejects.toThrow('cancelled')
    expect(host.state().apps[0]!.progress).toBeUndefined()
    expect(versionOf(host.state())).toBeUndefined()

    const adding = host.addLink('https://example.dev/notes.tar.gz')
    await new Promise(setImmediate)
    await commands.app_packages_cancel!(undefined)
    await expect(adding).rejects.toThrow('cancelled')
  })
})
