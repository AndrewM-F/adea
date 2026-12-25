// What a downloaded app's sidecar gets from its sandbox: only the environment Adea means it to
// have, an API bridge that loses nothing, and the tool folders its grants open.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { AppPermissionGrant } from '../shell/src/app-packages/manifest'
import {
  createSidecarSandbox,
  type SidecarSandboxOptions,
} from '../shell/src/app-packages/sidecar-sandbox'

type Runtime = Awaited<ReturnType<NonNullable<SidecarSandboxOptions['runtime']>>>
type FileRules = Readonly<{
  filesystem: Readonly<{ allowRead: readonly string[]; allowWrite: readonly string[] }>
}>

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup()
})

/** A sidecar wrapped for Linux by a runtime that answers, as the real one does, with all of Adea's environment. */
async function wrapped(
  grants: readonly AppPermissionGrant[],
  prepare?: (home: string) => void,
  env: Readonly<Record<string, string>> = {},
  onServiceStarted?: () => void
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'adea-sbx-')))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  mkdirSync(home)
  prepare?.(home)
  let rules: FileRules | undefined
  const runtime = {
    initialize: async () => undefined,
    checkDependencies: () => ({ errors: [], warnings: [] }),
    registerCommandNetworkLists: () => undefined,
    unregisterCommandNetworkLists: () => undefined,
    wrapWithSandboxArgv: async (_command: string, _shell: unknown, config: FileRules) => {
      rules = config
      return { argv: ['true'], env: { ...process.env, GITHUB_TOKEN: 'adeas-own' } }
    },
    reset: async () => undefined,
  } as unknown as Runtime
  const sandbox = createSidecarSandbox({
    appsRoot: join(root, 'data', 'apps'),
    platform: 'linux',
    home,
    tmp: root,
    tools: { bwrap: 'bwrap', socat: 'socat', rg: 'rg' },
    runtime: async () => runtime,
  })
  const sidecar = await sandbox.wrap({
    argv: ['bun', 'side.js'],
    env: { PATH: '/bin', ADEA_APP_ID: 'example.app', ...env },
    cwd: root,
    appId: 'example.app',
    grants,
    packageDir: join(root, 'package'),
    dataDir: join(root, 'data', 'apps', 'data', 'example.app'),
    ...(onServiceStarted ? { onServiceStarted } : {}),
  })
  cleanups.push(() => sidecar.release())
  const preload = join(root, 'data', 'apps', '.sandbox', 'runtime', 'sidecar-preload.js')
  return { home, sidecar, preload, ...rules!.filesystem }
}

test("a sandboxed sidecar gets the app's own environment, none of Adea's", async () => {
  const { sidecar } = await wrapped([])
  expect(Object.keys(sidecar.env).toSorted()).toEqual([
    'ADEA_APP_ID',
    'ADEA_SIDECAR_PORT',
    'ADEA_SIDECAR_SOCKET',
    'PATH',
  ])
})

test("large requests and answers pass between a view and its sidecar's API whole", async () => {
  const { sidecar } = await wrapped([])
  const size = 48 * 1024 * 1024
  const server = Bun.serve({
    unix: sidecar.env.ADEA_SIDECAR_SOCKET!,
    maxRequestBodySize: size,
    fetch: async (request) =>
      request.method === 'POST'
        ? new Response(String((await request.arrayBuffer()).byteLength))
        : new Response(new Uint8Array(size)),
  })
  cleanups.push(() => void server.stop(true))
  const url = `http://127.0.0.1:${sidecar.env.ADEA_SIDECAR_PORT}/`
  const sent = await fetch(url, { method: 'POST', body: new Uint8Array(size) })
  expect(await sent.text()).toBe(String(size))
  expect((await (await fetch(url)).arrayBuffer()).byteLength).toBe(size)
}, 30_000)

describe('a `config:` grant that may write', () => {
  test("opens a tool's folder that isn't there yet", async () => {
    const { home, allowWrite } = await wrapped(['config:azure'])
    expect(statSync(join(home, '.azure')).isDirectory()).toBe(true)
    expect(allowWrite).toContain(join(home, '.azure'))
  })

  test('opens the folder a link leads to', async () => {
    const { home, allowWrite } = await wrapped(['config:kube'], (folder) => {
      mkdirSync(join(folder, 'dotfiles', 'kube'), { recursive: true })
      symlinkSync(join(folder, 'dotfiles', 'kube'), join(folder, '.kube'))
    })
    expect(allowWrite).toContain(join(home, 'dotfiles', 'kube'))
  })

  test('creates nothing for a tool the app was not granted, or may only read', async () => {
    const { home } = await wrapped(['config:gh', 'config:docker'])
    for (const name of ['.aws', '.azure', '.docker', '.config'])
      expect(statSync(join(home, name), { throwIfNoEntry: false })).toBeUndefined()
  })
})

test("`socket:docker` opens a rootless Docker's, Docker Desktop's and the owner's own socket", async () => {
  const env = { XDG_RUNTIME_DIR: '/run/user/1000', DOCKER_HOST: 'unix:///srv/docker.sock' }
  const { home, allowRead } = await wrapped(['socket:docker'], undefined, env)
  for (const path of [
    '/run/user/1000/docker.sock',
    join(home, '.docker/desktop/docker.sock'),
    '/srv/docker.sock',
  ])
    expect(allowRead).toContain(path)
  const other = await wrapped(['socket:tailscale'], undefined, env)
  expect(other.allowRead.filter((path) => path.includes('docker'))).toEqual([])
})

test("a sidecar's WebSocket goes through the sandbox's proxy", async () => {
  const { preload } = await wrapped(['network:*'])
  let asked = ''
  const proxy = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      data(socket, chunk) {
        asked += chunk.toString()
        socket.end()
      },
    },
  })
  cleanups.push(() => proxy.stop(true))
  const script =
    "new WebSocket('ws://chat.example/').addEventListener('error', () => process.exit(0))"
  const child = Bun.spawn([process.execPath, '--preload', preload, '-e', script], {
    env: { HTTP_PROXY: `http://127.0.0.1:${proxy.port}`, ADEA_APP_GRANTS: 'network:*' },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  await child.exited
  expect(asked).toStartWith('CONNECT chat.example:80 ')
})

test('tells when a granted service starts after the sidecar, on Linux', async () => {
  const { promise: started, resolve } = Promise.withResolvers<void>()
  const { home } = await wrapped(['socket:docker'], undefined, {}, resolve)
  mkdirSync(join(home, '.docker', 'run'), { recursive: true })
  writeFileSync(join(home, '.docker', 'run', 'docker.sock'), '')
  await started
}, 15_000)
