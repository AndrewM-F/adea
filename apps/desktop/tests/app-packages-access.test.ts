// What a downloaded app keeps to: its own storage file, its own sidecar's port and socket, and the
// Full access its own author's app was given.
import { afterAll, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createAppPackagesHost } from '../shell/src/app-packages/host'
import { packTarGz } from '../shell/src/app-packages/pack'
import {
  confineReadyInfo,
  SIDECAR_LAUNCH_RELAY,
  startSocketBridge,
} from '../shell/src/app-packages/sidecar-sandbox'
import { APP_STORAGE_FILE, createAppStorage } from '../shell/src/app-packages/storage'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'adea-access-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const folder = (name: string) => {
  const path = join(root, name)
  mkdirSync(path, { recursive: true })
  return path
}

describe('app storage', () => {
  test('keeps values in the app’s own file', () => {
    const dir = folder('storage-own')
    const storage = createAppStorage(() => dir)
    expect(storage.get('dev.example.a', 'app:x')).toBeNull()
    storage.set('dev.example.a', 'app:x', 1)
    storage.set('dev.example.a', 'app:y', 2)
    storage.delete('dev.example.a', 'app:x')
    expect(storage.get('dev.example.a', 'app:x')).toBeNull()
    expect(storage.get('dev.example.a', 'app:y')).toBe(2)
  })

  test.skipIf(process.platform === 'win32')('never reads or copies a file a link names', () => {
    const dir = folder('storage-link')
    const other = join(root, 'other.json')
    writeFileSync(other, JSON.stringify({ 'app:x': 'another app’s' }))
    symlinkSync(other, join(dir, APP_STORAGE_FILE))
    const storage = createAppStorage(() => dir)
    expect(storage.get('dev.example.a', 'app:x')).toBeNull()
    storage.set('dev.example.a', 'app:y', 1)
    expect(JSON.parse(readFileSync(join(dir, APP_STORAGE_FILE), 'utf8'))).toEqual({ 'app:y': 1 })
    expect(JSON.parse(readFileSync(other, 'utf8'))).toEqual({ 'app:x': 'another app’s' })
  })

  test.skipIf(process.platform === 'win32')('writes nothing through a linked data folder', () => {
    const other = folder('storage-other')
    const file = join(other, APP_STORAGE_FILE)
    writeFileSync(file, JSON.stringify({ 'app:x': 'another app’s' }))
    const dir = join(root, 'storage-linked')
    symlinkSync(other, dir)
    const storage = createAppStorage(() => dir)
    expect(() => storage.set('dev.example.a', 'app:y', 1)).toThrow('storage_unavailable')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ 'app:x': 'another app’s' })
  })

  test('reads a file past the caps, but not one of any size', () => {
    const dir = folder('storage-size')
    const storage = createAppStorage(() => dir)
    const padded = (bytes: number) =>
      writeFileSync(join(dir, APP_STORAGE_FILE), `{"app:x":1${' '.repeat(bytes)}}`)
    padded(8 * 1024 * 1024)
    expect(storage.get('dev.example.a', 'app:x')).toBe(1)
    padded(32 * 1024 * 1024)
    expect(storage.get('dev.example.a', 'app:x')).toBeNull()
  })

  test('makes the data folder on the first write', () => {
    const dir = join(root, 'storage-new', 'dev.example.a')
    const storage = createAppStorage(() => dir)
    storage.set('dev.example.a', 'app:x', 1)
    expect(storage.get('dev.example.a', 'app:x')).toBe(1)
  })
})

describe('a sandboxed sidecar’s ready line', () => {
  const input = { runDir: '/tmp/adea-run', execPath: '/bun', relay: '/relay.js', port: 4100 }

  test('keeps the port Adea bridges and loses any other', () => {
    expect(confineReadyInfo({ port: 4100, token: 't' }, input)).toEqual({ port: 4100, token: 't' })
    expect(confineReadyInfo({ port: 4200, token: 't' }, input)).toEqual({ token: 't' })
    expect(confineReadyInfo({ token: 't' }, input)).toEqual({ token: 't' })
  })

  test('is left as it is where the sidecar may listen itself', () => {
    const { port: _bridged, ...open } = input
    expect(confineReadyInfo({ port: 4200 }, open)).toEqual({ port: 4200 })
  })
})

describe.skipIf(process.platform === 'win32')('the bridge to a sidecar’s socket', () => {
  const ask = async (port: number) => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(2_000),
      })
      return await response.text()
    } catch {
      return undefined
    }
  }

  test('carries requests to the socket the sidecar listens on', async () => {
    const path = join(folder('bridge-own'), 'api.sock')
    const server = Bun.serve({ unix: path, fetch: () => new Response('own') })
    const bridge = startSocketBridge(path)
    try {
      expect(await ask(bridge.port)).toBe('own')
      expect(await ask(bridge.port)).toBe('own')
    } finally {
      bridge.stop()
      await server.stop(true)
    }
  })

  test('refuses a link to another socket', async () => {
    const other = join(root, 'service.sock')
    const server = Bun.serve({ unix: other, fetch: () => new Response('service') })
    const path = join(folder('bridge-link'), 'api.sock')
    symlinkSync(other, path)
    const bridge = startSocketBridge(path)
    try {
      expect(await ask(bridge.port)).toBeUndefined()
    } finally {
      bridge.stop()
      await server.stop(true)
    }
  })
})

describe.skipIf(process.platform === 'win32')('the relay to a sidecar’s MCP server', () => {
  const relay = join(root, 'launch-relay.js')
  writeFileSync(relay, SIDECAR_LAUNCH_RELAY)
  const run = async (path: string) => {
    const child = Bun.spawn([process.execPath, '--no-install', relay], {
      env: { ...process.env, ADEA_APP_LAUNCH_SOCKET: path },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    return { output, code }
  }
  const answering = (path: string) =>
    Bun.listen({
      unix: path,
      socket: {
        open: (socket) => {
          socket.end('hello')
        },
        data: () => {},
      },
    })

  test('carries a session to the socket in a folder the sidecar made', async () => {
    const path = join(folder('relay-own/adea-app-1'), 'launch.sock')
    const server = answering(path)
    try {
      expect(await run(path)).toEqual({ output: 'hello', code: 0 })
    } finally {
      server.stop(true)
    }
  })

  test('refuses a linked socket and a linked folder', async () => {
    const other = folder('relay-other')
    const server = answering(join(other, 'launch.sock'))
    const own = folder('relay-link')
    symlinkSync(join(other, 'launch.sock'), join(own, 'launch.sock'))
    symlinkSync(other, join(own, 'adea-app-1'))
    try {
      for (const path of [join(own, 'launch.sock'), join(own, 'adea-app-1', 'launch.sock')])
        expect(await run(path)).toEqual({ output: '', code: 1 })
    } finally {
      server.stop(true)
    }
  })
})

describe('Full access', () => {
  const id = 'dev.example.notes'
  const archive = (version: string) =>
    packTarGz([
      {
        path: 'adea-app.json',
        data: Buffer.from(
          JSON.stringify({
            schema: 'adea.app/v1',
            id,
            version,
            name: 'Notes',
            publisher: 'Example',
            description: 'Quick notes.',
            kind: 'module',
            sdk: 1,
            module: { entry: 'main.js' },
            permissions: [],
            minAdea: '0.1.0',
          })
        ),
      },
      { path: 'main.js', data: Buffer.from('export default {}') },
    ])

  function library(name: string) {
    const host = createAppPackagesHost({
      root: folder(name),
      releaseBase: 'https://releases.test/',
      vault: { get: () => undefined, set: () => {}, delete: () => {} } as never,
      adeaVersion: '1.0.0',
      builtInSources: [],
      policyPath: null,
      sidecarSandbox: null,
      fetch: (async (url: URL | string) =>
        new Response(new Uint8Array(archive(/\d+\.\d+\.\d+/.exec(String(url))![0])))) as never,
    })
    const install = async (url: string) => {
      const link = await host.addLink(url)
      if (link.kind !== 'package') throw new Error('not a package')
      await host.installStaged(link.preview.token, [])
      return host.state().apps.find((app) => app.id === id)
    }
    return { host, install }
  }
  const release = (owner: string, version: string) =>
    `https://github.com/${owner}/notes/releases/download/v${version}/notes.tar.gz`

  test('stays with the next release from the same repository', async () => {
    const { host, install } = library('access-same')
    expect((await install(release('author', '1.0.0')))?.fullAccess).toBe(false)
    host.setFullAccess(id, true)
    expect(await install(release('author', '1.1.0'))).toMatchObject({
      fullAccess: true,
      runtime: 'page',
    })
  })

  test('is not passed on to another author’s package with the same id', async () => {
    const { host, install } = library('access-other')
    await install(release('author', '1.0.0'))
    host.setFullAccess(id, true)
    expect(await install(release('someone-else', '1.1.0'))).toMatchObject({
      fullAccess: false,
      runtime: 'frame',
    })
  })
})
