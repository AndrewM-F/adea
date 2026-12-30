// The Pi Roam install with a small stand-in release: real archives, a local download host that can
// cut a body off, and the release's own probe answered by the test.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, win32 } from 'node:path'

import { ROAM_FIXES_BUILD, roamFixesFor } from '../shell/src/pi-device/roam-fixes'
import {
  createRoamRuntime,
  ROAM_RUNTIME_PIN,
  type RoamRuntimePin,
} from '../shell/src/pi-device/roam-runtime-install'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'roam-install-')))
const files = new Map<string, Buffer>()
/** How many bytes of the named file the host sends before it drops the connection. */
const cut = new Map<string, number>()
let down = false
const asked: string[] = []
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request) {
    const name = new URL(request.url).pathname.split('/').at(-1)!
    const from = Number(/^bytes=(\d+)-$/.exec(request.headers.get('range') ?? '')?.[1] ?? 0)
    asked.push(`${name}@${from}`)
    const bytes = files.get(name)
    if (down || !bytes) return new Response('<html>Bad gateway</html>', { status: 502 })
    const stop = cut.get(name)
    cut.delete(name)
    const body = stop === undefined ? bytes.subarray(from) : bytes.subarray(from, stop)
    return new Response(body, { status: from > 0 ? 206 : 200 })
  },
})
afterEach(() => {
  down = false
  cut.clear()
  asked.length = 0
})
afterAll(async () => {
  await server.stop(true)
  rmSync(root, { recursive: true, force: true })
})

function archive(file: string, contents: Record<string, string>) {
  const folder = mkdtempSync(join(root, 'pack-'))
  for (const [path, text] of Object.entries(contents)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true })
    writeFileSync(join(folder, path), text)
  }
  const made = Bun.spawnSync(['tar', '-czf', '-', '-C', folder, ...readdirSync(folder)])
  const bytes = Buffer.from(made.stdout)
  files.set(file, bytes)
  return { file, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
}

const packages = 'node_modules/@earendil-works'
const pin: RoamRuntimePin = {
  channel: `http://127.0.0.1:${server.port}`,
  build: '202612250000',
  sha: 'a'.repeat(40),
  node: 'v1.2.3',
  piEnv: '1.0.0',
  roam: '4.5.6',
  pieces: {
    'pi-roam': archive('pi-roam.tgz', {
      [`${packages}/pi-roam/package.json`]: '{"name":"@earendil-works/pi-roam","version":"4.5.6"}',
      [`${packages}/pi-roam/dist/pi-roam.js`]: 'roam',
      [`${packages}/pi-env/bin/pi-env-linux-x64/pi-env`]: 'env',
      'node_modules/@esbuild/linux-x64/bin/esbuild': 'esbuild',
    }),
    node: { 'linux-x64': archive('node.tgz', { 'bin/node': 'node' }) },
    piEnv: { 'linux-x64': archive('pi-env.tgz', { 'pi-env-linux-x64/pi-env': 'env' }) },
  },
}

function setup() {
  const dataDir = mkdtempSync(join(root, 'data-'))
  const make = (more: Partial<Parameters<typeof createRoamRuntime>[0]> = {}) =>
    createRoamRuntime({
      dataDir,
      platform: 'linux',
      arch: 'x64',
      pin,
      run: async (argv) => {
        const paths = more.platform === 'win32' ? win32 : posix
        const at = argv.at(-2)!
        const stdout = argv.includes('paths')
          ? JSON.stringify({
              config: at,
              data: at,
              state: at,
              cache: paths.join(at, 'cache'),
              plugins: [paths.join(at, 'plugins')],
              log: paths.join(at, 'logs', 'server.log'),
              sources: paths.join(at, 'plugin-sources'),
              copies: paths.join(at, 'plugin-copies'),
            })
          : argv.length === 2
            ? pin.node
            : pin.roam
        return { exitCode: 0, stdout, stderr: '' } as never
      },
      ...more,
    })
  const folder = join(dataDir, 'roam-runtime')
  return { make, folder, release: join(folder, `${pin.build}-linux-x64`) }
}

test('a download that is cut off goes on where it stopped', async () => {
  const { make, release } = setup()
  cut.set('node.tgz', 40)
  await expect(make().ensure()).rejects.toMatchObject({ code: 'offline' })
  expect(existsSync(release)).toBe(false)
  asked.length = 0
  expect((await make().ensure()).releaseRoot).toBe(release)
  expect(asked).toContain('node.tgz@40')
  asked.length = 0
  await make().ensure()
  expect(asked).toEqual([])
})

test('a damaged part is fetched again, and a damaged install is replaced', async () => {
  const { make, folder, release } = setup()
  mkdirSync(join(folder, 'downloads'), { recursive: true })
  writeFileSync(join(folder, 'downloads', 'node.tgz.part'), Buffer.alloc(30, 7))
  await expect(make().ensure()).rejects.toMatchObject({ code: 'verification_failed' })
  await make().ensure()
  for (const file of ['node/bin/node', 'adea-install.json']) {
    truncateSync(join(release, file), 0)
    await make().ensure()
    expect(readFileSync(join(release, file), 'utf8')).not.toBe('')
  }
})

test('what an install that was killed left behind does not wait for one that works', async () => {
  const { make, folder } = setup()
  // Each is a whole unpacked release: a few of them fill the disk, and then none ever works.
  for (const name of ['.new-0123abcd', '.new-4567cdef', '.old-89abcdef'])
    mkdirSync(join(folder, name, 'node'), { recursive: true })
  mkdirSync(join(folder, 'downloads'))
  writeFileSync(join(folder, 'downloads', 'node.tgz.part'), files.get('node.tgz')!.subarray(0, 20))
  down = true
  await expect(make().ensure()).rejects.toMatchObject({ code: 'download_failed' })
  expect(readdirSync(folder)).toEqual(['downloads'])
  expect(readdirSync(join(folder, 'downloads'))).toEqual(['node.tgz.part'])
})

test('what a killed reinstall left goes at the next start, though the release is whole', async () => {
  const { make, folder, release } = setup()
  await make().ensure()
  for (const name of ['.new-0123abcd', '.old-89abcdef', 'downloads']) mkdirSync(join(folder, name))
  asked.length = 0
  expect((await make().ensure()).releaseRoot).toBe(release)
  expect(asked).toEqual([])
  expect(readdirSync(folder).filter((name) => name !== '.probe')).toEqual([
    `${pin.build}-linux-x64`,
  ])
})

test('a new release and one that is there already both get the fixes, once', async () => {
  const { make, release } = setup()
  const file = `${packages}/pi-roam/dist/pi-roam.js`
  const read = () => readFileSync(join(release, file), 'utf8')
  // The start file itself is hashed after an install, so a later fix must be in another file.
  await make({ fixes: [{ file, from: 'roam', to: 'roam, fixed' }] }).ensure()
  expect(read()).toBe('roam, fixed')
  const env = `${packages}/pi-env/bin/pi-env-linux-x64/pi-env`
  const fixes = [
    { file: 'gone.js', from: 'a', to: 'b' },
    { file: env, from: 'other words', to: 'x' },
    { file: env, from: 'env', to: 'env, fixed' },
  ]
  asked.length = 0
  await make({ fixes }).ensure()
  expect(asked).toEqual([])
  expect(readFileSync(join(release, env), 'utf8')).toBe('env, fixed')
})

// A new pin fails here: see whether that release still needs each fix, then name its build.
test('the fixes were checked against the pinned release', () => {
  expect(ROAM_RUNTIME_PIN.build).toBe(ROAM_FIXES_BUILD)
  expect(roamFixesFor('202701010000')).toEqual([])
})

test('a disk that ran out while unpacking is called full, and leaves room again', async () => {
  const { make, folder } = setup()
  const bytes = Buffer.from('no archive')
  files.set('bad.tgz', bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const node = { 'linux-x64': { file: 'bad.tgz', size: bytes.length, sha256 } }
  const bad = { ...pin, pieces: { ...pin.pieces, node } }
  await expect(make({ pin: bad }).ensure()).rejects.toMatchObject({ code: 'install_failed' })
  const free = async (path: string) => (path === folder ? 2 ** 40 : 4096)
  await expect(make({ pin: bad, free }).ensure()).rejects.toMatchObject({ code: 'disk_full' })
  expect(readdirSync(folder)).toEqual(['downloads'])
})

test('Windows unpacks the main archive in parts and gets every file once', async () => {
  const named = [
    `${packages}/elanor-icons-react/a.js`,
    `${packages}/pi-roam/dist/pi-roam.js`,
    'node_modules/@base-ui/b.js',
    'node_modules/@base-ui/node_modules/openai/owned-nested.js',
    'node_modules/openai/c.js',
    'node_modules/@anthropic-ai/d.js',
    'node_modules/@smithy/e.js',
    'node_modules/@aws-sdk/f.js',
  ]
  const rest = ['node_modules/other/g.js', 'README.md']
  const linked = ['bin/pi-roam', 'node_modules/@esbuild/linux-x64/bin/esbuild']
  const release = (file: string, paths: string[]): RoamRuntimePin => ({
    ...pin,
    pieces: {
      'pi-roam': archive(file, {
        [`${packages}/pi-roam/package.json`]:
          '{"name":"@earendil-works/pi-roam","version":"4.5.6"}',
        ...Object.fromEntries(paths.map((path) => [path, path])),
      }),
      node: {
        'windows-x64': archive('node-win.tgz', { 'bin/node.exe': 'n', 'bin/esbuild.exe': 'e' }),
      },
      piEnv: {
        'windows-x64': archive('pi-env-win.tgz', { 'pi-env-windows-x64/pi-env.exe': 'env' }),
      },
    },
  })
  // The second release has none of the folders that go to a tar of their own but one.
  for (const [file, paths] of [
    ['whole.tgz', [...named, ...rest]],
    ['other.tgz', [`${packages}/pi-roam/dist/pi-roam.js`, ...rest]],
  ] as const) {
    const { make, folder } = setup()
    const spawned = spyOn(Bun, 'spawn')
    try {
      const { releaseRoot } = await make({
        platform: 'win32',
        pin: release(file, [...paths, ...linked]),
      }).ensure()
      for (const path of paths) expect(readFileSync(join(releaseRoot, path), 'utf8')).toBe(path)
      for (const path of linked) expect(existsSync(join(releaseRoot, path))).toBe(false)
      expect(readdirSync(folder)).not.toContain('downloads')
      // On a disjoint release the three named group tar calls still run.
      expect(
        spawned.mock.calls.filter(
          ([argv]) =>
            Array.isArray(argv) &&
            argv[1] === '-xzf' &&
            argv.some((arg) => typeof arg === 'string' && arg.startsWith('node_modules/'))
        )
      ).toHaveLength(3)
    } finally {
      spawned.mockRestore()
    }
  }
})

test('unpacking counts up to the whole download and never past it', async () => {
  const { make } = setup()
  const big = {
    ...pin,
    pieces: {
      ...pin.pieces,
      node: {
        'linux-x64': archive('big-node.tgz', {
          'bin/node': 'node',
          'bin/data': randomBytes(4_000_000).toString('hex'),
        }),
      },
    },
  }
  const runtime = make({ pin: big })
  const seen: number[] = []
  const timer = setInterval(() => {
    const status = runtime.status()
    if (status.state === 'installing' && status.phase === 'unpacking')
      seen.push(status.receivedBytes / status.totalBytes)
  }, 1)
  await runtime.ensure()
  clearInterval(timer)
  expect(seen.length).toBeGreaterThan(2)
  expect(seen).toEqual(seen.toSorted((a, b) => a - b))
  expect(seen[0]).toBeLessThan(0.9)
  expect(seen.at(-1)).toBeLessThanOrEqual(1)
})

test('Windows keeps nested dependencies that happen to share a root partition name', async () => {
  const nested = [
    'node_modules/other/node_modules/openai/nested.js',
    'node_modules/other/node_modules/@base-ui/nested.js',
  ]
  const names = [
    `${packages}/elanor-icons-react/a.js`,
    `${packages}/pi-roam/dist/pi-roam.js`,
    'node_modules/@base-ui/b.js',
    'node_modules/openai/c.js',
    'node_modules/@anthropic-ai/d.js',
    'node_modules/@smithy/e.js',
    'node_modules/@aws-sdk/f.js',
    ...nested,
  ]
  const release: RoamRuntimePin = {
    ...pin,
    pieces: {
      'pi-roam': archive('nested.tgz', {
        [`${packages}/pi-roam/package.json`]:
          '{"name":"@earendil-works/pi-roam","version":"4.5.6"}',
        ...Object.fromEntries(names.map((path) => [path, path])),
      }),
      node: {
        'windows-x64': archive('nested-node.tgz', { 'bin/node.exe': 'n', 'bin/esbuild.exe': 'e' }),
      },
      piEnv: {
        'windows-x64': archive('nested-env.tgz', { 'pi-env-windows-x64/pi-env.exe': 'env' }),
      },
    },
  }
  const { make } = setup()
  const spawned = spyOn(Bun, 'spawn')
  try {
    const { releaseRoot } = await make({ platform: 'win32', pin: release }).ensure()
    for (const path of names) expect(readFileSync(join(releaseRoot, path), 'utf8')).toBe(path)
    // No partial group extraction starts when the listing shows a nested collision.
    expect(
      spawned.mock.calls.filter(
        ([argv]) =>
          Array.isArray(argv) &&
          argv[1] === '-xzf' &&
          argv.some((arg) => typeof arg === 'string' && arg.startsWith('node_modules/'))
      )
    ).toHaveLength(0)
  } finally {
    spawned.mockRestore()
  }
})

test('a failed Windows archive listing and fallback leave no partially published folder', async () => {
  const bytes = Buffer.from('not a tar archive')
  const file = 'bad-main.tgz'
  files.set(file, bytes)
  const release: RoamRuntimePin = {
    ...pin,
    pieces: {
      'pi-roam': {
        file,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
      node: {
        'windows-x64': archive('bad-main-node.tgz', {
          'bin/node.exe': 'n',
          'bin/esbuild.exe': 'e',
        }),
      },
      piEnv: {
        'windows-x64': archive('bad-main-env.tgz', { 'pi-env-windows-x64/pi-env.exe': 'env' }),
      },
    },
  }
  const { make, folder } = setup()
  await expect(make({ platform: 'win32', pin: release }).ensure()).rejects.toMatchObject({
    code: 'install_failed',
  })
  expect(readdirSync(folder)).toEqual(['downloads'])
})
