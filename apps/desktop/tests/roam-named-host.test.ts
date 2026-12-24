import { test } from 'bun:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Scope } from '../shell/src/dev-runtime/channel/identity'
import { createNamedRoamHostSelection } from '../shell/src/pi-device/roam-named-host'

type Row = {
  name: string
  state: string
  dataDir: string
  port?: number
  error?: string
}

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'roam-named-')))
  const profile = join(root, 'adea-profile')
  const named = join(root, 'pis', 'external')
  const stopped = join(root, 'pis', 'stopped')
  mkdirSync(profile, { mode: 0o700 })
  mkdirSync(named, { recursive: true, mode: 0o700 })
  mkdirSync(stopped, { mode: 0o700 })
  let scope: Scope = {
    accountId: 'local-account',
    workspaceId: 'local-home',
    runtimeNodeId: 'local-node',
  }
  let eligible = true
  let version = '1.10.0'
  let cliVersion = version
  let pid = 1001
  let port = 21456
  let pathReply = named
  let schemaVersion = 1
  const manifest = { format: 2, build: '202612211633', sha: 'a'.repeat(40), node: 'v26.15.1' }
  const records: Row[] = [
    { name: 'external', state: 'running', dataDir: named, port },
    { name: 'stopped', state: 'stopped', dataDir: stopped },
    { name: 'uncertain', state: 'unproven', dataDir: join(root, 'uncertain') },
  ]
  const listeners = new Set<() => void>()
  const verbs: string[] = []
  let pending: (() => void) | undefined
  let entered: (() => void) | undefined
  const identity = {
    currentScope: () => scope,
    assertCommandScope(expected: Scope) {
      assert.deepEqual(expected, scope)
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
    verbs.push(argv[2] ?? 'node-version')
    if (argv[1] === '--version') return { exitCode: 0, stdout: manifest.node }
    switch (argv[2]) {
      case '--version':
        return { exitCode: 0, stdout: cliVersion }
      case 'paths': {
        const data = argv[3] === '--dir' ? argv[4]! : pathReply
        assert.ok(argv[3] === '--dir' || (argv[3] === '--pi' && argv[4] === 'external'))
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            config: data,
            data,
            state: data,
            cache: join(data, 'cache'),
            plugins: [join(data, 'plugins')],
            log: join(data, 'logs', 'server.log'),
            sources: join(data, 'plugin-sources'),
            copies: join(data, 'plugin-copies'),
          }),
        }
      }
      case 'list':
        assert.deepEqual(argv.slice(2), ['list', '--json'])
        return { exitCode: 0, stdout: JSON.stringify({ v: schemaVersion, pis: records }) }
      case 'status': {
        assert.deepEqual(argv.slice(2), ['status', '--pi', 'external'])
        if (entered) {
          await new Promise<void>((resolve) => {
            pending = resolve
            entered?.()
            entered = undefined
          })
        }
        const rows = [
          ['data directory', named],
          ['port', String(port)],
          ['pid', String(pid)],
          ['supervisor', '900'],
          ['workers', 'none'],
          ['version', version],
          ['started', '2026-12-23T00:00:00.000Z'],
        ]
        return {
          exitCode: 0,
          stdout: ['running', ...rows.map(([key, value]) => `  ${key!.padEnd(16)}${value}`)].join(
            '\n'
          ),
        }
      }
      default:
        throw new Error('unexpected non-read command')
    }
  }
  const selection = createNamedRoamHostSelection({
    profile: null,
    dataDir: profile,
    releaseRoot: root,
    manifest,
    packageMetadata: { name: '@earendil-works/pi-roam', version: '1.10.0' },
    identity,
    run,
  })
  return {
    root,
    profile,
    named,
    records,
    selection,
    verbs,
    setScope(next: Scope) {
      scope = next
      for (const listener of listeners) listener()
    },
    setEligible(next: boolean) {
      eligible = next
    },
    setVersion(next: string) {
      version = next
    },
    setCliVersion(next: string) {
      cliVersion = next
    },
    setPid(next: number) {
      pid = next
    },
    setPort(next: number) {
      port = next
    },
    setPath(next: string) {
      pathReply = next
    },
    setSchema(next: number) {
      schemaVersion = next
    },
    hold() {
      return new Promise<void>((resolve) => {
        entered = resolve
      })
    },
    unhold() {
      pending?.()
      pending = undefined
    },
    dispose() {
      pending?.()
      selection.dispose()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

const posix = process.platform === 'linux' || process.platform === 'darwin'

test.skipIf(!posix)('named selection stays read-only, explicit, scoped and private', async () => {
  const f = fixture()
  try {
    assert.deepEqual(f.verbs, [])
    assert.equal(await f.selection.refresh(), undefined)
    assert.equal(f.selection.currentHost(), undefined)
    assert.deepEqual(await f.selection.discover(), [
      { name: 'external', state: 'running' },
      { name: 'stopped', state: 'stopped' },
    ])
    assert.equal(f.selection.currentHost(), undefined)
    assert.equal(await f.selection.claim('stopped'), undefined)
    assert.equal(await f.selection.claim('../external'), undefined)
    const host = await f.selection.claim('external')
    assert.ok(host)
    assert.equal(host.port, 21456)
    assert.deepEqual(await f.selection.refresh(), host)
    assert.deepEqual(f.selection.currentHost(), host)
    assert.equal('start' in f.selection, false)
    assert.equal('stop' in f.selection, false)
    f.selection.release()
    assert.equal(await f.selection.refresh(), undefined)
    assert.equal(f.selection.currentHost(), undefined)
    assert.ok(
      f.verbs.every((v) => ['node-version', '--version', 'paths', 'list', 'status'].includes(v))
    )
  } finally {
    f.dispose()
  }
})

test.skipIf(!posix)('named selection denies ambiguous and incompatible observations', async () => {
  const f = fixture()
  try {
    f.records.push({ ...f.records[0]! })
    assert.equal(await f.selection.discover(), undefined)
    assert.equal(await f.selection.claim('external'), undefined)
    f.records.pop()
    f.setSchema(2)
    assert.equal(await f.selection.discover(), undefined)
    f.setSchema(1)
    f.setCliVersion('0.0.0')
    assert.equal(await f.selection.claim('external'), undefined)
    f.setCliVersion('1.10.0')
    f.setVersion('0.0.0')
    assert.equal(await f.selection.claim('external'), undefined)
    f.setVersion('1.10.0')
    f.setPort(21457)
    assert.equal(await f.selection.claim('external'), undefined)
    f.setPort(21456)
    f.setPath(join(f.root, 'wrong'))
    assert.equal(await f.selection.claim('external'), undefined)
    f.setPath(f.named)
    assert.ok(await f.selection.claim('external'))
  } finally {
    f.dispose()
  }
})

test.skipIf(!posix)('named selection denies managed, symlink and nonprivate paths', async () => {
  const f = fixture()
  try {
    const managed = join(f.profile, 'external')
    mkdirSync(managed, { mode: 0o700 })
    f.records[0]!.dataDir = managed
    assert.equal(await f.selection.claim('external'), undefined)
    const alias = join(f.root, 'link', 'external')
    mkdirSync(join(f.root, 'link'), { mode: 0o700 })
    symlinkSync(f.named, alias)
    f.records[0]!.dataDir = alias
    assert.equal(await f.selection.claim('external'), undefined)
    f.records[0]!.dataDir = f.named
    chmodSync(f.named, 0o755)
    assert.equal(await f.selection.claim('external'), undefined)
    chmodSync(f.named, 0o700)
    const host = await f.selection.claim('external')
    assert.ok(host)
    renameSync(f.named, f.named + '-old')
    mkdirSync(f.named, { mode: 0o700 })
    assert.equal(f.selection.currentHost(), undefined)
    assert.equal(await f.selection.refresh(), undefined)
  } finally {
    f.dispose()
  }
})

test.skipIf(!posix)('named selection needs reclaim after launch or identity change', async () => {
  const f = fixture()
  try {
    const first = await f.selection.claim('external')
    assert.ok(first)
    f.setPid(1002)
    assert.equal(await f.selection.refresh(), undefined)
    assert.equal(await f.selection.refresh(), undefined)
    const second = await f.selection.claim('external')
    assert.ok(second)
    assert.notEqual(second.generation, first.generation)
    f.setScope({ ...second.scope, workspaceId: 'other' })
    assert.equal(f.selection.currentHost(), undefined)
    assert.equal(await f.selection.refresh(), undefined)
    f.setEligible(false)
    assert.equal(await f.selection.claim('external'), undefined)
    f.setEligible(true)
    assert.ok(await f.selection.claim('external'))
    f.selection.dispose()
    assert.equal(await f.selection.claim('external'), undefined)
  } finally {
    f.dispose()
  }
})

test.skipIf(!posix)('named selection refuses a scope change and concurrent claim', async () => {
  const f = fixture()
  try {
    const entered = f.hold()
    const claim = f.selection.claim('external')
    await Promise.race([
      entered,
      claim.then(() => {
        throw new Error('claim completed before the status fixture')
      }),
    ])
    assert.equal(f.selection.currentHost(), undefined)
    const denied = await f.selection.claim('external')
    assert.equal(denied, undefined)
    f.setScope({ accountId: 'local-account', workspaceId: 'other', runtimeNodeId: 'local-node' })
    f.unhold()
    assert.equal(await claim, undefined)
    assert.equal(await f.selection.refresh(), undefined)
  } finally {
    f.dispose()
  }
})
