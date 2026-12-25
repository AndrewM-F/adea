// Installing, updating and removing App Library apps when something on disk or in the app itself
// gets in the way: a damaged record, a folder that can't be deleted yet, a full disk, a sidecar
// that is still saving.
import * as fs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, describe, expect, spyOn, test } from 'bun:test'

import {
  appPackagesCommands,
  createAppPackagesHost,
  type AppLibraryState,
} from '../shell/src/app-packages/host'
import type { AppPermissionGrant } from '../shell/src/app-packages/manifest'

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

/** Writes a package folder for a small app into `dir`. */
function writeApp(dir: string, input: AppInput = {}): string {
  const files: Record<string, string> = {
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
  for (const [path, text] of Object.entries(files)) {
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

describe('a full disk', () => {
  const full = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })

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
