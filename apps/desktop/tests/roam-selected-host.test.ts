import { afterEach, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Scope } from '../shell/src/dev-runtime/channel/identity'
import { createSelectedRoamHost, parseStatus } from '../shell/src/pi-device/roam-selected-host'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const platform = process.platform
const posix = platform === 'linux' || platform === 'darwin'

function fixture(
  profile: string | null = null,
  release?: Pick<Parameters<typeof createSelectedRoamHost>[0], 'layout' | 'payloadMetadata'>
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rsh-')))
  roots.push(root)
  const dir = join(root, 'roam', profile ?? 'default')
  let scope: Scope = {
    accountId: 'local-account',
    workspaceId: 'local-home',
    runtimeNodeId: 'local-node',
  }
  let eligible = true
  const listeners = new Set<() => void>()
  let launch = 0
  let status = 'stopped'
  let hold: Promise<void> | undefined
  let mismatch = false
  const verbs: string[] = []
  const commands: (readonly string[])[] = []
  const manifest = { format: 2, build: '202612211633', sha: 'a'.repeat(40), node: 'v26.15.1' }
  const packageMetadata = { name: '@earendil-works/pi-roam', version: '1.10.0' }
  const identity = {
    currentScope: () => scope,
    assertCommandScope(expected: Scope) {
      if (JSON.stringify(expected) !== JSON.stringify(scope)) throw new Error('scope changed')
    },
    assertLocalNodeEligible() {
      if (!eligible) throw new Error('not local')
    },
    onBindingChanged(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  const run = async (argv: readonly string[]) => {
    commands.push(argv)
    const verb = argv[2] ?? '--node-version'
    verbs.push(verb)
    if (verb === '--node-version') return { exitCode: 0, stdout: manifest.node }
    if (verb === '--version')
      return { exitCode: 0, stdout: mismatch ? '0.0.0' : packageMetadata.version }
    if (verb === 'paths')
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          config: dir,
          data: dir,
          state: dir,
          cache: join(dir, 'cache'),
          plugins: [join(dir, 'plugins')],
          log: join(dir, 'logs', 'server.log'),
          sources: join(dir, 'plugin-sources'),
          copies: join(dir, 'plugin-copies'),
        }),
      }
    if (hold) await hold
    if (verb === 'start' || verb === 'restart') {
      launch++
      status = 'running'
      return { exitCode: 0, stdout: 'private output intentionally ignored' }
    }
    if (verb === 'stop') {
      status = 'stopped'
      return { exitCode: 0, stdout: 'stopped' }
    }
    if (verb === 'status' && status === 'stopped') {
      return { exitCode: 1, stdout: `not running\n  data directory  ${dir}\n` }
    }
    if (verb === 'status' && status === 'running') {
      const rows = [
        ['data directory', dir],
        ['port', String(20000 + launch)],
        ['pid', String(1000 + launch)],
        ['supervisor', '900'],
        ['workers', 'none'],
        ['version', packageMetadata.version],
        ['started', '2026-12-23T00:00:00.000Z'],
      ]
      return {
        exitCode: 0,
        stdout: ['running', ...rows.map(([key, value]) => `  ${key?.padEnd(16)}${value}`)].join(
          '\n'
        ),
      }
    }
    return { exitCode: 1, stdout: 'unknown' }
  }
  const owner = createSelectedRoamHost({
    profile,
    dataDir: root,
    releaseRoot: root,
    manifest,
    packageMetadata,
    ...release,
    identity,
    run,
  })
  return {
    root,
    dir,
    owner,
    verbs,
    commands,
    invalidate(next: Scope) {
      scope = next
      for (const listener of listeners) listener()
    },
    setEligible(next: boolean) {
      eligible = next
    },
    setHold(next: Promise<void> | undefined) {
      hold = next
    },
    setMismatch() {
      mismatch = true
    },
    setUnexpectedStatus() {
      status = 'unknown'
    },
    getScope: () => scope,
    listenerCount: () => listeners.size,
  }
}

test.skipIf(!posix)(
  'profile-owned fresh discovery and native lifecycle retain one selected generation',
  async () => {
    const f = fixture('named')
    expect(await f.owner.discover()).toEqual({ name: 'named', state: 'fresh' })
    expect(f.verbs).not.toContain('start')
    expect(f.owner.currentHost()).toBeUndefined()
    const first = await f.owner.start()
    expect(first).toBeDefined()
    expect(first?.scope).toEqual(f.getScope())
    expect(await f.owner.refresh()).toEqual(first)
    expect(await f.owner.start()).toEqual(first)
    expect(f.verbs.filter((verb) => verb === 'start')).toHaveLength(1)
    const restarted = await f.owner.restart()
    expect(restarted?.instanceId).toBe(first?.instanceId)
    expect(restarted?.generation).not.toBe(first?.generation)
    expect(await f.owner.stop()).toBe(true)
    expect(f.owner.currentHost()).toBeUndefined()
    expect(await f.owner.discover()).toEqual({ name: 'named', state: 'stopped' })
    f.owner.dispose()
    expect(f.listenerCount()).toBe(0)
  }
)

test('an instance that had trouble is still stopped or running', () => {
  const dir = join(tmpdir(), 'pi')
  const status = (exitCode: number, ...lines: string[]) =>
    parseStatus({ exitCode, stdout: `${lines.join('\n')}\n` }, dir, '1.10.0')
  const stopped = ['not running', `  data directory  ${dir}`]
  // As Roam 1.10.0 prints it after a start that failed, until one works.
  const failed = '  last start      failed 2026-12-25T04:22:59.623Z'
  expect(status(1, ...stopped, failed, '    cannot listen on 127.0.0.1:1: in use')).toBe('stopped')
  expect(status(1, ...stopped, '  something else')).toBeUndefined()

  const running = [
    'running',
    `  data directory  ${dir}`,
    '  port            20001',
    '  pid             1001',
    '  supervisor      900',
    '  workers         none',
    '  version         1.10.0',
    '  started         2026-12-25T04:23:10.000Z',
  ]
  const good = { port: 20001, launch: '1001:900:2026-12-25T04:23:10.000Z' }
  const starts = '  failed starts   1 before this one: exit 1 at 2026-12-25T04:23:00.000Z'
  const failing = '  failing         notes (the Plugins page, or server.log)'
  expect(status(0, ...running)).toEqual(good)
  expect(status(0, ...running, starts)).toEqual(good)
  expect(status(0, ...running, failing)).toEqual(good)
  expect(status(0, ...running, starts, failing)).toEqual(good)
  expect(status(0, ...running, '  something      else')).toBeUndefined()
  expect(status(0, ...running, failing, starts)).toBeUndefined()
})

test.skipIf(!posix)(
  'foreign paths, incompatible release, and changed scope remain unavailable',
  async () => {
    const f = fixture()
    const foreign = fixture('foreign')
    mkdirSync(join(f.root, 'roam'), { mode: 0o700 })
    symlinkSync(foreign.root, f.dir, 'dir')
    expect(await f.owner.start()).toBeUndefined()
    expect(f.verbs).not.toContain('start')
    f.owner.dispose()
    foreign.setMismatch()
    expect(await foreign.owner.start()).toBeUndefined()
    expect(foreign.verbs).not.toContain('start')
    foreign.owner.dispose()
    const owned = fixture()
    await owned.owner.start()
    const original = owned.getScope()
    owned.invalidate({ ...original, workspaceId: 'another-home' })
    owned.invalidate(original)
    expect(owned.owner.currentHost()).toBeUndefined()
    const rebound = await owned.owner.refresh()
    expect(rebound).toBeDefined()
    owned.setEligible(false)
    expect(owned.owner.currentHost()).toBeUndefined()
    expect(await owned.owner.stop()).toBe(false)
    expect(owned.verbs).not.toContain('stop')
    owned.owner.dispose()
  }
)

test.skipIf(!posix)(
  'overlapping lifecycle calls refuse, stale observations are fenced, background disposal does not stop',
  async () => {
    const f = fixture()
    expect(await f.owner.start()).toBeDefined()
    let release!: () => void
    f.setHold(
      new Promise<void>((resolve) => {
        release = resolve
      })
    )
    const inFlight = f.owner.refresh()
    expect(f.owner.currentHost()).toBeUndefined()
    expect(await f.owner.restart()).toBeUndefined()
    f.owner.dispose()
    release()
    expect(await inFlight).toBeUndefined()
    expect(f.verbs).not.toContain('stop')
    expect(f.verbs).not.toContain('restart')
  }
)

test.skipIf(!posix)('unknown status or changed directory cannot be used for a stop', async () => {
  const f = fixture()
  expect(await f.owner.start()).toBeDefined()
  f.setUnexpectedStatus()
  expect(await f.owner.refresh()).toBeUndefined()
  expect(await f.owner.stop()).toBe(false)
  expect(f.verbs).not.toContain('stop')
  f.owner.dispose()
  const unprivate = fixture()
  mkdirSync(join(unprivate.root, 'roam'), { mode: 0o700 })
  mkdirSync(unprivate.dir, { mode: 0o700 })
  chmodSync(unprivate.dir, 0o755)
  expect(await unprivate.owner.start()).toBeUndefined()
  expect(unprivate.verbs).not.toContain('start')
  unprivate.owner.dispose()
})

const payloadMetadata = { commit: 'a'.repeat(40), node: 'v26.15.1' }

test('staged payload uses only the supported Mac lifecycle layout', async () => {
  const f = fixture('payload', { layout: 'mac-payload', payloadMetadata })
  try {
    if (platform !== 'darwin' || process.arch !== 'arm64') {
      expect(await f.owner.discover()).toEqual({ name: 'payload', state: 'unavailable' })
      expect(await f.owner.start()).toBeUndefined()
      expect(f.commands).toHaveLength(0)
      expect(existsSync(f.dir)).toBe(false)
      return
    }
    expect(await f.owner.discover()).toEqual({ name: 'payload', state: 'fresh' })
    expect(f.owner.currentHost()).toBeUndefined()
    const first = await f.owner.start()
    expect(first).toBeDefined()
    expect(await f.owner.start()).toEqual(first)
    const restarted = await f.owner.restart()
    expect(restarted).toBeDefined()
    expect(restarted?.generation).not.toBe(first?.generation)
    expect(await f.owner.quit()).toBe(true)
    expect(f.owner.currentHost()).toBeUndefined()
    const node = join(f.root, 'node', 'bin', 'node')
    const cli = join(
      f.root,
      'pi-roam',
      'node_modules',
      '@earendil-works',
      'pi-roam',
      'dist',
      'pi-roam.js'
    )
    expect(f.verbs).toContain('paths')
    expect(f.verbs).toContain('start')
    expect(f.verbs).toContain('restart')
    expect(f.verbs).toContain('stop')
    for (const argv of f.commands) {
      expect(argv[0]).toBe(node)
      if (argv[1] === '--version') continue
      expect(argv[1]).toBe(cli)
      if (argv[2] !== '--version') expect(argv[argv.indexOf('--dir') + 1]).toBe(f.dir)
    }
  } finally {
    f.owner.dispose()
  }
})

test('invalid staged layout or metadata refuses without launch or directory creation', async () => {
  for (const release of [
    { layout: 'mac-payload' as const },
    {
      layout: 'mac-payload' as const,
      payloadMetadata: { ...payloadMetadata, commit: 'b'.repeat(40) },
    },
    { layout: 'mac-payload' as const, payloadMetadata: { ...payloadMetadata, node: 'v24.0.0' } },
    { layout: 'cli' as const, payloadMetadata },
    { layout: 'unexpected' as 'cli' },
  ]) {
    const f = fixture('invalid', release)
    try {
      expect(await f.owner.discover()).toEqual({ name: 'invalid', state: 'unavailable' })
      expect(await f.owner.start()).toBeUndefined()
      expect(await f.owner.restart()).toBeUndefined()
      expect(await f.owner.stop()).toBe(false)
      expect(f.owner.currentHost()).toBeUndefined()
      expect(f.commands).toHaveLength(0)
      expect(existsSync(f.dir)).toBe(false)
    } finally {
      f.owner.dispose()
    }
  }
})

test('CLI staged release stays default without inferring embedded payload', async () => {
  if (!posix) return
  const f = fixture('cli')
  try {
    expect(await f.owner.start()).toBeDefined()
    expect(await f.owner.quit()).toBe(true)
    const node = join(f.root, 'node', 'bin', 'node')
    const cli = join(f.root, 'node_modules', '@earendil-works', 'pi-roam', 'dist', 'pi-roam.js')
    expect(f.verbs).toContain('start')
    expect(f.verbs).toContain('stop')
    for (const argv of f.commands) {
      expect(argv[0]).toBe(node)
      if (argv[1] !== '--version') expect(argv[1]).toBe(cli)
    }
  } finally {
    f.owner.dispose()
  }
})
