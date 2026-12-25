// Folder sync between machines (adea#317): the plan, the ignore rules, the wire contract, and
// whole rounds between two folders, one of them reached through the peer host exactly as a
// directly paired machine's requests reach it (peer-host.ts -> peer-sync-host.ts).
import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import type {
  DevCommand,
  DevError,
  DevRuntimePage,
  FolderSyncPair,
  Project,
  Scope,
} from '@adea-ai/types/dev-runtime'
import { devOperationDecoders } from '@adea-ai/types/dev-runtime'
import {
  FOLDER_SYNC_MAX_FILES,
  folderSyncConflictPath,
  folderSyncPath,
  parseFolderSyncPeerRequest,
} from '../../../packages/types/src/folder-sync'
import type { PeerDevAnswer } from '../../../packages/types/src/peer-dev-answer'
import { parsePeerDevRequest, type PeerDevRequest } from '../../../packages/types/src/peer-dev'
import { createPeerSyncEndpoint } from '../shell/src/dev-runtime/folder-sync/endpoint'
import { isIgnored, parseGitignore } from '../shell/src/dev-runtime/folder-sync/ignore'
import { createFolderSyncPeerHost } from '../shell/src/dev-runtime/folder-sync/peer-sync-host'
import { planSync } from '../shell/src/dev-runtime/folder-sync/reconcile'
import {
  projectRootOf,
  registerFolderSyncRuntime,
} from '../shell/src/dev-runtime/folder-sync/register'
import { createFolderSyncRoot, FolderSyncError } from '../shell/src/dev-runtime/folder-sync/root'
import { runRound } from '../shell/src/dev-runtime/folder-sync/round'
import {
  createFolderSyncAcceptedStore,
  createFolderSyncPairStore,
} from '../shell/src/dev-runtime/folder-sync/store'
import { createPeerDevRuntimeHost } from '../shell/src/dev-runtime/peer/peer-host'

const scopeA: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-0000000000a1',
}
const scopeB: Scope = { ...scopeA, runtimeNodeId: '00000000-0000-4000-8000-0000000000b1' }
const projectA = '00000000-0000-4000-8000-0000000000a2'
const projectB = '00000000-0000-4000-8000-0000000000b2'
const MACHINE_B = 'machine-b'
const sha = (n: number) => n.toString(16).padStart(64, '0')

const cleanups: string[] = []
afterEach(() => {
  for (const path of cleanups.splice(0)) rmSync(path, { recursive: true, force: true })
})
function temp(prefix: string): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  cleanups.push(path)
  return path
}
function put(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}
const read = (root: string, path: string) => readFileSync(join(root, path), 'utf8')

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
}
function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd, env: gitEnv })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}
function commitAll(cwd: string, message: string) {
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-q', '-m', message)
}

function project(id: string, scope: Scope, root: string): Project {
  return {
    id,
    scope,
    repoIds: ['00000000-0000-4000-8000-0000000000c1'],
    repos: [
      {
        repoId: '00000000-0000-4000-8000-0000000000c1',
        canonicalRoot: root,
      },
    ] as unknown as Project['repos'],
    lifecycle: 'ready',
    version: 1,
  }
}

function command(operation: string, body: unknown, scope = scopeA): DevCommand {
  return {
    schemaVersion: 1,
    operation,
    requestId: crypto.randomUUID(),
    nonce: 'nonce',
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    scope,
    capabilities: [],
    body,
  } as unknown as DevCommand
}

/** Machine B: its project, its peer host and the folder sync host behind it. */
function machineB(
  root: string | (() => string),
  options: { access?: 'full' | 'view'; peerId?: string } = {}
) {
  const dataDir = temp('adea-sync-b-data-')
  const accepted = createFolderSyncAcceptedStore({ dataDir, scope: scopeB })
  const sync = createFolderSyncPeerHost({
    accepted,
    projectRoot: (id) =>
      projectRootOf([project(projectB, scopeB, typeof root === 'string' ? root : root())], id),
    stagingDir: join(dataDir, 'staging'),
  })
  const host = createPeerDevRuntimeHost({
    scope: scopeB,
    dispatch: async () => {
      throw new Error('no Dev operation is dispatched for folder sync')
    },
    label: () => 'Desktop',
    folderSync: sync,
  })
  const caller = {
    peerId: options.peerId ?? 'key:laptop',
    peerLabel: 'Laptop',
    access: options.access ?? ('full' as const),
  }
  let reachable = true
  let writesLeft = Number.POSITIVE_INFINITY
  const sent: string[] = []
  /** The link: every request and answer crosses as JSON, checked as serve checks it. */
  const peerDev = async (_id: string, request: PeerDevRequest): Promise<PeerDevAnswer> => {
    if (!reachable) return { kind: 'refused', reason: 'unreachable', code: 'DIRECT_UNREACHABLE' }
    const parsed = parsePeerDevRequest(JSON.parse(JSON.stringify(request)))
    if (!parsed) return { kind: 'answered', status: 400, body: { code: 'PEER_DEV_INVALID' } }
    sent.push(parsed.operation)
    if (parsed.operation === 'peer.sync.write' && writesLeft-- === 0) {
      reachable = false
      return { kind: 'refused', reason: 'unreachable', code: 'DIRECT_UNREACHABLE' }
    }
    const answer = await host(parsed, caller)
    return {
      kind: 'answered',
      status: answer.status,
      body: JSON.parse(JSON.stringify(answer.body)),
    }
  }
  return {
    accepted,
    sync,
    peerDev,
    sent,
    setReachable: (value: boolean) => {
      reachable = value
    },
    /** The link goes away once this many more writes arrived. */
    afterWrites: (count: number) => {
      writesLeft = count
    },
  }
}

/** Machine A: the computer that runs the pair, with its runtime registered. */
function machineA(rootA: string | (() => string), b: ReturnType<typeof machineB>) {
  const dataDir = temp('adea-sync-a-data-')
  const providers = new Map<string, (command: DevCommand) => Promise<unknown>>()
  const runtime = registerFolderSyncRuntime({
    authority: {
      registerCommandProvider: ((operation: string, handler: (c: DevCommand) => Promise<unknown>) =>
        providers.set(operation, handler)) as never,
    },
    scope: scopeA,
    dataDir,
    pairs: createFolderSyncPairStore({ dataDir, scope: scopeA }),
    accepted: createFolderSyncAcceptedStore({ dataDir, scope: scopeA }),
    peerHost: { forget: () => undefined },
    projects: () => [project(projectA, scopeA, typeof rootA === 'string' ? rootA : rootA())],
    direct: {
      list: () => [{ id: MACHINE_B, name: 'desktop', state: 'paired' }],
      peerDev: b.peerDev,
    },
    machineName: () => 'Desktop',
    thisName: () => 'Laptop',
    intervalMs: 3_600_000,
    log: () => undefined,
  })
  cleanups.push(dataDir)
  const call = async <T>(operation: string, body: unknown): Promise<T> => {
    const value = await providers.get(operation)!(command(operation, body))
    return value as T
  }
  return { runtime, call, providers }
}

async function pairUp(a: ReturnType<typeof machineA>, mode: 'git' | 'files') {
  const pair = await a.call<FolderSyncPair>('dev.sync.set', {
    projectId: projectA,
    machineId: MACHINE_B,
    remoteProjectId: projectB,
    mode,
  })
  await a.call('dev.sync.now', { pairId: pair.pairId })
  return pair
}
const listed = async (a: ReturnType<typeof machineA>, pairId: string) =>
  (await a.call<DevRuntimePage<FolderSyncPair>>('dev.sync.list', {})).items.find(
    (pair) => pair.pairId === pairId
  )!

describe('planSync', () => {
  const f = (n: number) => ({ h: sha(n), s: 1 })
  const map = (entries: Record<string, ReturnType<typeof f>>) => new Map(Object.entries(entries))

  test('moves one-sided changes and settles matching ones', () => {
    const steps = planSync({
      base: map({ same: f(1), edited: f(1), gone: f(1), both: f(1) }),
      local: map({ same: f(1), edited: f(2), both: f(3), added: f(4) }),
      remote: map({ same: f(1), edited: f(1), gone: f(1), both: f(3), theirs: f(5) }),
    })
    expect(steps.map((step) => `${step.kind}:${step.path}`)).toEqual([
      'push:added',
      'settled:both',
      'push:edited',
      'delete_remote:gone',
      'pull:theirs',
    ])
  })

  test('an edit always beats a delete, and two edits are a conflict', () => {
    const steps = planSync({
      base: map({ a: f(1), b: f(1), c: f(1) }),
      local: map({ b: f(2), c: f(2) }),
      remote: map({ a: f(3), c: f(4) }),
    })
    expect(steps.map((step) => `${step.kind}:${step.path}`)).toEqual([
      'pull:a',
      'push:b',
      'conflict:c',
    ])
  })

  test('two machines adding the same name differently conflict; an executable bit alone is no change', () => {
    const steps = planSync({
      base: map({ tool: f(9) }),
      local: map({ new: f(1), tool: { ...f(9), x: true } }),
      remote: map({ new: f(2), tool: f(9) }),
    })
    expect(steps.map((step) => step.kind)).toEqual(['conflict'])
  })

  test('skips files too large to move', () => {
    expect(
      planSync({
        base: map({}),
        local: map({ big: f(1) }),
        remote: map({}),
        skip: new Set(['big']),
      })
    ).toEqual([])
  })
})

describe('gitignore rules', () => {
  const rules = [
    ...parseGitignore('# comment\n*.log\n!keep.log\n/build\ndist/\n**/cache/**\nsrc/*.tmp2\n', ''),
    ...parseGitignore('local.txt\n', 'sub'),
  ]
  test.each([
    ['debug.log', false, true],
    ['keep.log', false, false],
    ['a/b/debug.log', false, true],
    ['build', true, true],
    ['sub/build', true, false],
    ['dist', true, true],
    ['dist', false, false],
    ['x/cache/y.txt', false, true],
    ['src/a.tmp2', false, true],
    ['src/deep/a.tmp2', false, false],
    ['sub/local.txt', false, true],
    ['local.txt', false, false],
  ])('%s (dir %p) ignored: %p', (path, directory, ignored) => {
    expect(isIgnored(rules, path, directory)).toBe(ignored)
  })

  // Each row: one .gitignore line, a path, whether it is a directory, and git's answer
  // (checked against `git check-ignore --no-index`).
  test.each([
    ['**/foo', 'foo', false, true],
    ['**/foo', 'a/b/foo', false, true],
    ['**/foo/bar', 'x/foo/bar', false, true],
    ['a/**/b', 'a/b', false, true],
    ['a/**/b', 'a/x/y/b', false, true],
    ['a/**/b', 'ab', false, false],
    ['a/**', 'a/x/y', false, true],
    ['a/**', 'a', true, false],
    ['a**b', 'axxb', false, true],
    ['a**b', 'a/b', false, false],
    ['/top.txt', 'top.txt', false, true],
    ['/top.txt', 'sub/top.txt', false, false],
    ['doc/*.md', 'doc/a.md', false, true],
    ['doc/*.md', 'doc/x/a.md', false, false],
    ['f?o', 'foo', false, true],
    ['f?o', 'f/o', false, false],
    ['*.[ch]', 'x/main.c', false, true],
    ['*.[!ch]', 'main.c', false, false],
    ['*.[!ch]', 'main.o', false, true],
    ['[a-c]x', 'bx', false, true],
    ['[a-c]x', 'dx', false, false],
    ['[]]x', ']x', false, true],
    ['[!]]x', 'ax', false, true],
    ['[!]]x', ']x', false, false],
    ['a[/]b', 'a/b', false, false],
    ['[x', '[x', false, false],
    ['\\*.txt', '*.txt', false, true],
    ['\\*.txt', 'a.txt', false, false],
    ['\\#hash', '#hash', false, true],
    ['\\!bang', '!bang', false, true],
    ['trail\\ ', 'trail ', false, true],
    ['trail   ', 'trail', false, true],
    ['out/', 'x/out', true, true],
    ['out/', 'x/out', false, false],
    ['*', 'any/thing', false, true],
    // A rule names a whole file or folder, never the end of a longer name.
    ['env', 'myenv', false, false],
    ['build/', 'rebuild', true, false],
    ['.log', 'x/a.log', false, false],
    ['[ab]', 'ab', false, false],
    ['a/**/b', 'a/x/ab', false, false],
    ['a/**/b', 'a/x/y/b', false, true],
  ] as const)('%p vs %s (dir %p): %p', (line, path, directory, ignored) => {
    expect(isIgnored(parseGitignore(`${line}\r\n`, ''), path, directory)).toBe(ignored)
  })

  test('a byte order mark does not hide the first rule', () => {
    expect(isIgnored(parseGitignore('\uFEFFnode_modules/\n', ''), 'node_modules', true)).toBe(true)
  })

  test('negation re-includes and the last matching rule wins', () => {
    const negated = parseGitignore('*.log\n!important.log\nimportant.log\n!*/keep/*.log\n', '')
    expect(isIgnored(negated, 'important.log', false)).toBe(true)
    expect(isIgnored(negated, 'a/keep/x.log', false)).toBe(false)
    expect(isIgnored(negated, 'a/b/keep/x.log', false)).toBe(true)
  })

  // The .gitignore text can come from the paired machine, so a hostile pattern must not stall
  // the walk. These patterns backtrack exponentially or polynomially in a regex engine.
  test('pathological patterns stay fast', () => {
    const hostile = [
      '**/'.repeat(200) + 'x',
      '*a'.repeat(200) + '*b',
      '/' + '*a'.repeat(200) + '/b',
      'a/' + '**/a/'.repeat(100) + 'z',
      '[a]*'.repeat(200) + 'b',
      '?*'.repeat(300) + '!',
      'x' + ' '.repeat(50_000) + 'y',
      ' '.repeat(50_000) + '\\',
    ].join('\n')
    const paths = [
      'a'.repeat(4_000),
      'a/'.repeat(2_000) + 'b',
      'a'.repeat(2_000) + '/' + 'a'.repeat(2_000),
      'a/'.repeat(1_000) + 'y',
    ]
    const started = performance.now()
    const parsed = parseGitignore(hostile, '')
    for (const path of paths) expect(isIgnored(parsed, path, false)).toBe(false)
    // Long patterns still match when they should.
    expect(isIgnored(parseGitignore('*a'.repeat(200), ''), 'a'.repeat(4_000), false)).toBe(true)
    // A regex engine needs longer than the test timeout here; this matcher needs well under 2s
    // even on a slow runner (about 0.3s on a laptop).
    expect(performance.now() - started).toBeLessThan(2_000)
  })
})

describe('the peer.sync contract', () => {
  const pairId = crypto.randomUUID()
  test('refuses paths that leave the folder or reach into .git', () => {
    for (const path of [
      '../x',
      '/etc/passwd',
      'a/../../b',
      '.git/config',
      'a/.GIT/x',
      'C:/x',
      'a\\b',
      '',
    ])
      expect(folderSyncPath(path)).toBeUndefined()
    expect(folderSyncPath('src/app.ts')).toBe('src/app.ts')
    expect(
      parseFolderSyncPeerRequest('peer.sync.delete', { pairId, path: '../x', base: sha(1) })
    ).toBeUndefined()
    expect(
      parseFolderSyncPeerRequest('peer.sync.read', {
        pairId,
        offset: 0,
        source: { path: '.git/HEAD', sha256: sha(1) },
      })
    ).toBeUndefined()
  })

  test('refuses unknown keys, oversized chunks and malformed refs', () => {
    expect(parseFolderSyncPeerRequest('peer.sync.close', { pairId, extra: 1 })).toBeUndefined()
    const write = {
      pairId,
      upload: crypto.randomUUID(),
      offset: 0,
      data: Buffer.alloc(64 * 1024).toString('base64'),
      size: 64 * 1024,
      sha256: sha(1),
      target: { path: 'a.txt', base: null },
    }
    expect(parseFolderSyncPeerRequest('peer.sync.write', write)).toBeUndefined()
    expect(
      parseFolderSyncPeerRequest('peer.sync.write', { ...write, data: 'aGk=', size: 2 })
    ).toBeDefined()
    expect(
      parseFolderSyncPeerRequest('peer.sync.bundle', { pairId, branch: 'main;rm', base: 'x' })
    ).toBeUndefined()
    expect(parseFolderSyncPeerRequest('peer.sync.unknown', { pairId })).toBeUndefined()
    // Every step travels as an allow-listed peer request, and needs full control.
    expect(
      parsePeerDevRequest({ v: 1, operation: 'peer.sync.close', body: { pairId } })
    ).toBeDefined()
  })

  test('conflict copies keep the extension and name the machine', () => {
    expect(folderSyncConflictPath('docs/plan.md', 'Desktop')).toBe(
      'docs/plan (conflict Desktop).md'
    )
    expect(folderSyncConflictPath('.env', 'Mac / Pro', 2)).toBe('.env (conflict Mac  Pro 2)')
  })

  test('the reply decoder accepts the pairs Settings reads', () => {
    const pair: FolderSyncPair = {
      pairId,
      role: 'this',
      mode: 'git',
      projectId: projectA,
      path: '/tmp/a',
      machineId: MACHINE_B,
      machineName: 'Desktop',
      state: 'needs_you',
      createdAt: new Date().toISOString(),
      issues: [
        {
          kind: 'both_changed',
          path: 'a.txt',
          copy: 'a (conflict Desktop).txt',
          at: new Date().toISOString(),
        },
      ],
    }
    const reply = {
      schemaVersion: 1,
      operation: 'dev.sync.set',
      requestId: crypto.randomUUID(),
      ok: true,
      value: pair,
      observedAt: new Date().toISOString(),
    }
    expect(devOperationDecoders['dev.sync.set'].reply(reply)).toBeDefined()
    expect(() =>
      devOperationDecoders['dev.sync.set'].reply({ ...reply, value: { ...pair, state: 'odd' } })
    ).toThrow()
  })
})

describe('a folder root', () => {
  test('writes only over the content it was told it replaces', async () => {
    const root = temp('adea-sync-root-')
    const folder = createFolderSyncRoot({ root, stagingDir: join(root, '..', 'staging-x') })
    put(root, 'a.txt', 'mine')
    const data = new TextEncoder().encode('theirs')
    const hash = new Bun.CryptoHasher('sha256').update(data).digest('hex')
    await expect(
      folder.write({
        upload: crypto.randomUUID(),
        offset: 0,
        data,
        size: data.byteLength,
        sha256: hash,
        target: { path: 'a.txt', base: null },
      })
    ).rejects.toMatchObject({ code: 'changed' })
    expect(read(root, 'a.txt')).toBe('mine')
    await expect(folder.remove('a.txt', sha(7))).rejects.toBeInstanceOf(FolderSyncError)
    expect(existsSync(join(root, 'a.txt'))).toBe(true)
    // A damaged upload never lands.
    await expect(
      folder.write({
        upload: crypto.randomUUID(),
        offset: 0,
        data,
        size: data.byteLength,
        sha256: sha(1),
        target: { path: 'b.txt', base: null },
      })
    ).rejects.toMatchObject({ code: 'invalid' })
    expect(existsSync(join(root, 'b.txt'))).toBe(false)
    folder.close()
  })

  // A file size limit stops a write short exactly as a disk that fills up does.
  test.skipIf(process.platform === 'win32')(
    'a chunk the disk took only part of never becomes a truncated file',
    () => {
      const root = temp('adea-sync-root-')
      put(root, 'full.txt', 'the whole old file')
      const module = join(import.meta.dir, '../shell/src/dev-runtime/folder-sync/root.ts')
      const script =
        `const { createFolderSyncRoot } = await import(${JSON.stringify(module)});` +
        `const hash = (data) => new Bun.CryptoHasher('sha256').update(data).digest('hex');` +
        `const folder = createFolderSyncRoot({ root: ${JSON.stringify(root)}, stagingDir: '/nowhere' });` +
        `const data = new Uint8Array(150_000).fill(97);` +
        `try { await folder.write({ upload: crypto.randomUUID(), offset: 0, data, size: data.length,` +
        ` sha256: hash(data), target: { path: 'full.txt', base: hash('the whole old file') } });` +
        ` console.log('saved') } catch { console.log('refused') }` +
        // What did arrive is dropped at once, so a repeat of the chunk cannot be added after it.
        ` console.log((await import('node:fs')).readdirSync(${JSON.stringify(root)}).join()); folder.close()`
      const child = Bun.spawnSync(
        ['bash', '-c', 'trap "" XFSZ; ulimit -f 100; exec "$0" -e "$1"', process.execPath, script],
        { stdout: 'pipe', stderr: 'pipe' }
      )
      expect(child.stdout.toString().trim().split('\n')).toEqual(['refused', 'full.txt'])
      expect(read(root, 'full.txt')).toBe('the whole old file')
      expect(readdirSync(root)).toEqual(['full.txt'])
    }
  )

  test('never follows a link out of the folder', async () => {
    const root = temp('adea-sync-root-')
    const outside = temp('adea-sync-outside-')
    symlinkSync(outside, join(root, 'out'))
    put(root, 'real.txt', 'x')
    const folder = createFolderSyncRoot({ root, stagingDir: join(outside, 'staging') })
    const manifest = await folder.manifest()
    expect(manifest.entries.map((entry) => entry.p)).toEqual(['real.txt'])
    const data = new TextEncoder().encode('evil')
    const hash = new Bun.CryptoHasher('sha256').update(data).digest('hex')
    await expect(
      folder.write({
        upload: crypto.randomUUID(),
        offset: 0,
        data,
        size: 4,
        sha256: hash,
        target: { path: 'out/x.txt', base: null },
      })
    ).rejects.toMatchObject({ code: 'invalid' })
    expect(existsSync(join(outside, 'x.txt'))).toBe(false)
  })
})

describe('Files mode between two machines', () => {
  test('a file that becomes ignored on one machine is not deleted from the other', async () => {
    const rootA = temp('adea-sync-a-')
    const rootB = temp('adea-sync-b-')
    for (const name of ['here.env', 'there.env', 'gone.txt', 'kind/inner.txt'])
      put(rootA, name, `text of ${name}`)
    const b = machineB(rootB)
    const a = machineA(rootA, b)
    const pair = await pairUp(a, 'files')
    expect(read(rootB, 'there.env')).toBe('text of there.env')

    // Each machine starts to ignore one file it still holds. A real delete still travels, and so
    // does a folder that became a file.
    put(rootA, '.gitignore', 'here.env\n')
    rmSync(join(rootA, 'gone.txt'))
    rmSync(join(rootA, 'kind'), { recursive: true })
    put(rootA, 'kind', 'now a file')
    await a.call('dev.sync.now', { pairId: pair.pairId })
    put(rootB, '.gitignore', 'here.env\nthere.env\n')
    await a.call('dev.sync.now', { pairId: pair.pairId })
    await a.call('dev.sync.now', { pairId: pair.pairId })
    for (const root of [rootA, rootB]) {
      expect(read(root, 'here.env')).toBe('text of here.env')
      expect(read(root, 'there.env')).toBe('text of there.env')
      expect(existsSync(join(root, 'gone.txt'))).toBe(false)
      expect(read(root, 'kind')).toBe('now a file')
    }
    a.runtime.stop()
  })

  test('a folder that cannot be found deletes nothing on the other machine', async () => {
    for (const missing of ['here', 'there'] as const) {
      const rootA = temp('adea-sync-a-')
      const rootB = temp('adea-sync-b-')
      put(rootA, 'work.txt', 'all of it')
      const b = machineB(rootB)
      const a = machineA(rootA, b)
      const pair = await pairUp(a, 'files')
      rmSync(missing === 'here' ? rootA : rootB, { recursive: true })
      await a.call('dev.sync.now', { pairId: pair.pairId })
      expect(read(missing === 'here' ? rootB : rootA, 'work.txt')).toBe('all of it')
      expect((await listed(a, pair.pairId)).state).toBe('failed')
      a.runtime.stop()
    }
  })

  /** One round between two folders on this machine, with `local` changed for the test. */
  const roundBetween = (
    rootA: string,
    rootB: string,
    base: Parameters<typeof runRound>[0]['base'],
    changed: Partial<ReturnType<typeof createFolderSyncRoot>> = {}
  ) =>
    runRound({
      mode: 'files',
      local: {
        ...createFolderSyncRoot({ root: rootA, stagingDir: join(rootA, '..', 'stage-a') }),
        ...changed,
      },
      remote: createFolderSyncRoot({ root: rootB, stagingDir: join(rootB, '..', 'stage-b') }),
      base,
      localName: 'Laptop',
      remoteName: 'Desktop',
    })

  /**
   * `rounds` rounds one after the other in a process of their own. The superuser may read and write
   * everything, so for a superuser that process becomes somebody else, who owns both folders.
   */
  function roundsWithPermissions(
    rootA: string,
    rootB: string,
    base: Parameters<typeof runRound>[0]['base'],
    rounds = 1
  ): { failed: boolean; code?: string } {
    const nobody = 65534
    if (process.getuid!() === 0) Bun.spawnSync(['chown', '-R', String(nobody), rootA, rootB])
    const source = join(import.meta.dir, '../shell/src/dev-runtime/folder-sync')
    const script =
      `const { createFolderSyncRoot } = await import(${JSON.stringify(join(source, 'root.ts'))});` +
      `const { runRound } = await import(${JSON.stringify(join(source, 'round.ts'))});` +
      `if (process.getuid() === 0) process.setuid(${nobody});` +
      `const folder = (root) => createFolderSyncRoot({ root, stagingDir: '/nowhere' });` +
      `let result = { base: ${JSON.stringify(base)} };` +
      `for (let round = 0; round < ${rounds}; round++)` +
      ` result = await runRound({ mode: 'files', local: folder(${JSON.stringify(rootA)}),` +
      ` remote: folder(${JSON.stringify(rootB)}), base: result.base,` +
      ` localName: 'Laptop', remoteName: 'Desktop' });` +
      `console.log(JSON.stringify({ failed: result.error !== undefined, code: result.error?.code }))`
    const child = Bun.spawnSync([process.execPath, '-e', script], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    return JSON.parse(child.stdout.toString())
  }

  test.skipIf(process.platform === 'win32')(
    'what this machine may not read is not deleted from the other, and the rest still syncs',
    async () => {
      const rootA = temp('adea-sync-a-')
      const rootB = temp('adea-sync-b-')
      put(rootA, 'private/keep.txt', 'in a folder')
      put(rootA, 'secret.txt', 'in a file')
      const first = await roundBetween(rootA, rootB, { files: {} })
      expect(read(rootB, 'private/keep.txt')).toBe('in a folder')

      put(rootA, 'new.txt', 'new')
      chmodSync(join(rootA, 'private'), 0)
      chmodSync(join(rootA, 'secret.txt'), 0)
      const result = roundsWithPermissions(rootA, rootB, first.base)
      chmodSync(join(rootA, 'private'), 0o755)
      expect(result.failed).toBe(false)
      expect(read(rootB, 'private/keep.txt')).toBe('in a folder')
      expect(read(rootB, 'secret.txt')).toBe('in a file')
      expect(read(rootB, 'new.txt')).toBe('new')
    }
  )

  test.skipIf(process.platform === 'win32')(
    'a file one machine may not write fails the pair but not the files after it',
    async () => {
      const rootA = temp('adea-sync-a-')
      const rootB = temp('adea-sync-b-')
      put(rootA, 'locked/a.txt', 'old')
      put(rootA, 'locked/gone.txt', 'old')
      const first = await roundBetween(rootA, rootB, { files: {} })
      put(rootA, 'locked/a.txt', 'new')
      rmSync(join(rootA, 'locked/gone.txt'))
      put(rootA, 'z.txt', 'later')
      chmodSync(join(rootB, 'locked'), 0o555)
      const result = roundsWithPermissions(rootA, rootB, first.base)
      chmodSync(join(rootB, 'locked'), 0o755)
      expect(read(rootB, 'z.txt')).toBe('later')
      expect(result).toEqual({ failed: true, code: 'unwritable' })
      expect(read(rootB, 'locked/a.txt')).toBe('old')
    }
  )

  test.skipIf(process.platform === 'win32')(
    'a conflict the other machine cannot take keeps one copy, not one more each round',
    async () => {
      const rootA = temp('adea-sync-a-')
      const rootB = temp('adea-sync-b-')
      put(rootA, 'locked/a.txt', 'old')
      const first = await roundBetween(rootA, rootB, { files: {} })
      put(rootA, 'locked/a.txt', 'mine')
      put(rootB, 'locked/a.txt', 'theirs')
      chmodSync(join(rootB, 'locked'), 0o555)
      roundsWithPermissions(rootA, rootB, first.base, 3)
      chmodSync(join(rootB, 'locked'), 0o755)
      const copy = folderSyncConflictPath('locked/a.txt', 'Desktop')
      expect(readdirSync(join(rootA, 'locked')).length).toBe(2)
      expect(read(rootA, copy)).toBe('theirs')

      // Once it can, both machines end with both versions.
      const settled = await roundBetween(rootA, rootB, first.base)
      await roundBetween(rootA, rootB, settled.base)
      for (const root of [rootA, rootB]) {
        expect(readdirSync(join(root, 'locked')).length).toBe(2)
        expect(read(root, 'locked/a.txt')).toBe('mine')
        expect(read(root, copy)).toBe('theirs')
      }
    }
  )

  test('a rename that only changes capitals leaves no old name on the other machine', async () => {
    const rootA = temp('adea-sync-a-')
    const rootB = temp('adea-sync-b-')
    put(rootA, 'readme.md', 'words')
    const first = await roundBetween(rootA, rootB, { files: {} })
    rmSync(join(rootA, 'readme.md'))
    put(rootA, 'README.md', 'words')
    // A disk that ignores capitals (a Mac's) still finds the old name after the rename.
    await roundBetween(rootA, rootB, first.base, {
      remove: async () => {
        throw new FolderSyncError('changed')
      },
    })
    expect(readdirSync(rootB)).toEqual(['README.md'])
  })

  test('a round the link cut short remembers what it already moved', async () => {
    const rootA = temp('adea-sync-a-')
    const rootB = temp('adea-sync-b-')
    put(rootA, 'draft.txt', 'one')
    const b = machineB(rootB)
    const a = machineA(rootA, b)
    const pair = await pairUp(a, 'files')

    // The link goes away after the first of two files arrived.
    put(rootA, 'draft.txt', 'two')
    put(rootA, 'fresh.txt', 'new')
    put(rootA, 'later.txt', 'new too')
    b.afterWrites(2)
    await a.call('dev.sync.now', { pairId: pair.pairId })
    expect((await listed(a, pair.pairId)).state).toBe('offline')
    expect(read(rootB, 'draft.txt')).toBe('two')
    expect(read(rootB, 'fresh.txt')).toBe('new')

    // Only this machine changed anything since, so nothing conflicts and nothing comes back.
    put(rootA, 'draft.txt', 'three')
    rmSync(join(rootA, 'fresh.txt'))
    b.setReachable(true)
    await a.call('dev.sync.now', { pairId: pair.pairId })
    expect((await listed(a, pair.pairId)).issues).toEqual([])
    expect(read(rootA, 'draft.txt')).toBe('three')
    expect(read(rootB, 'draft.txt')).toBe('three')
    expect(existsSync(join(rootA, 'fresh.txt'))).toBe(false)
    expect(existsSync(join(rootB, 'fresh.txt'))).toBe(false)
    a.runtime.stop()
  })

  test('brings both folders in step, honours .gitignore and never loses an edit', async () => {
    const rootA = temp('adea-sync-a-')
    const rootB = temp('adea-sync-b-')
    put(rootA, '.gitignore', 'node_modules/\n*.log\n')
    put(rootA, 'notes/a.md', 'from A')
    put(rootA, 'node_modules/pkg/index.js', 'ignored here')
    put(rootA, 'debug.log', 'ignored too')
    put(rootB, 'b.txt', 'from B')
    put(rootA, 'run.sh', '#!/bin/sh\n')
    chmodSync(join(rootA, 'run.sh'), 0o755)
    // A file large enough to take several chunks each way.
    const large = Buffer.alloc(300 * 1024, 7).toString('latin1')
    put(rootB, 'large.bin', large)
    const b = machineB(rootB)
    const a = machineA(rootA, b)
    const pair = await pairUp(a, 'files')

    expect(read(rootB, 'notes/a.md')).toBe('from A')
    expect(read(rootA, 'b.txt')).toBe('from B')
    expect(read(rootA, 'large.bin')).toBe(large)
    expect(read(rootB, '.gitignore')).toBe('node_modules/\n*.log\n')
    expect(existsSync(join(rootB, 'node_modules'))).toBe(false)
    expect(existsSync(join(rootB, 'debug.log'))).toBe(false)
    if (process.platform !== 'win32')
      expect(statSync(join(rootB, 'run.sh')).mode & 0o111).not.toBe(0)
    let shown = await listed(a, pair.pairId)
    expect(shown.state).toBe('synced')
    expect(shown.remotePath).toBe(rootB)
    // Every step crossed the link as an allow-listed peer request.
    expect(new Set(b.sent)).toEqual(
      new Set(['peer.sync.open', 'peer.sync.manifest', 'peer.sync.read', 'peer.sync.write'])
    )

    // One-sided edits and deletes travel.
    put(rootB, 'b.txt', 'edited on B')
    rmSync(join(rootA, 'notes/a.md'))
    await a.call('dev.sync.now', { pairId: pair.pairId })
    expect(read(rootA, 'b.txt')).toBe('edited on B')
    expect(existsSync(join(rootB, 'notes'))).toBe(false)

    // Both edited: both versions are kept on both machines.
    put(rootA, 'b.txt', 'A wins in place')
    put(rootB, 'b.txt', 'B kept as a copy')
    await a.call('dev.sync.now', { pairId: pair.pairId })
    const copy = 'b (conflict Desktop).txt'
    expect(read(rootA, 'b.txt')).toBe('A wins in place')
    expect(read(rootB, 'b.txt')).toBe('A wins in place')
    expect(read(rootA, copy)).toBe('B kept as a copy')
    expect(read(rootB, copy)).toBe('B kept as a copy')
    shown = await listed(a, pair.pairId)
    expect(shown.state).toBe('needs_you')
    expect(shown.issues).toEqual([
      expect.objectContaining({ kind: 'both_changed', path: 'b.txt', copy }),
    ])
    // The conflict stays listed until the person removes the copy, here and there.
    await a.call('dev.sync.now', { pairId: pair.pairId })
    expect((await listed(a, pair.pairId)).state).toBe('needs_you')
    rmSync(join(rootA, copy))
    await a.call('dev.sync.now', { pairId: pair.pairId })
    expect(existsSync(join(rootB, copy))).toBe(false)
    expect((await listed(a, pair.pairId)).state).toBe('synced')

    // Offline: nothing changes, and the pair says so.
    b.setReachable(false)
    await a.call('dev.sync.now', { pairId: pair.pairId })
    expect((await listed(a, pair.pairId)).state).toBe('offline')
    b.setReachable(true)

    // Off on machine B ends the pair there: A's next round is refused and stops.
    const theirs = b.accepted.list()
    expect(theirs.map((item) => item.pairId)).toEqual([pair.pairId])
    b.accepted.remove(pair.pairId)
    put(rootA, 'after-off.txt', 'stays here')
    await a.call('dev.sync.now', { pairId: pair.pairId })
    expect(existsSync(join(rootB, 'after-off.txt'))).toBe(false)
    expect((await listed(a, pair.pairId)).state).toBe('stopped')

    // Off on A removes the pair.
    const off = await a.call<FolderSyncPair>('dev.sync.set', { pairId: pair.pairId, mode: 'off' })
    expect(off.state).toBe('stopped')
    expect((await a.call<DevRuntimePage<FolderSyncPair>>('dev.sync.list', {})).items).toEqual([])
    a.runtime.stop()
  })

  test('a file that .gitignore starts to name stays on both machines', async () => {
    for (const side of ['this', 'peer'] as const) {
      const rootA = temp('adea-sync-a-')
      const rootB = temp('adea-sync-b-')
      put(rootA, 'debug.log', 'lines')
      const b = machineB(rootB)
      const a = machineA(rootA, b)
      const pair = await pairUp(a, 'files')
      expect(read(rootB, 'debug.log')).toBe('lines')
      put(side === 'this' ? rootA : rootB, '.gitignore', '*.log\n')
      // The rule travels in the first round; from then on neither folder lists the file.
      for (let round = 0; round < 2; round++) {
        await a.call('dev.sync.now', { pairId: pair.pairId })
        expect(existsSync(join(rootA, 'debug.log'))).toBe(true)
        expect(existsSync(join(rootB, 'debug.log'))).toBe(true)
      }
      expect((await listed(a, pair.pairId)).state).toBe('synced')
      // Ignored on both now, so a delete stays where it was made.
      rmSync(join(rootA, 'debug.log'))
      await a.call('dev.sync.now', { pairId: pair.pairId })
      expect(existsSync(join(rootB, 'debug.log'))).toBe(true)
      a.runtime.stop()
    }
  })

  test('a project that moves to another folder here deletes nothing there', async () => {
    const first = temp('adea-sync-a-')
    const second = temp('adea-sync-a2-')
    const rootB = temp('adea-sync-b-')
    let current = first
    put(first, 'a.txt', 'from A')
    put(rootB, 'b.txt', 'from B')
    const b = machineB(rootB)
    const a = machineA(() => current, b)
    const pair = await pairUp(a, 'files')
    // The first folder was removed from the project: the next one is now the project's folder.
    current = second
    put(second, 'c.txt', 'from the second folder')
    await a.call('dev.sync.now', { pairId: pair.pairId })
    for (const root of [second, rootB]) {
      expect(read(root, 'a.txt')).toBe('from A')
      expect(read(root, 'b.txt')).toBe('from B')
      expect(read(root, 'c.txt')).toBe('from the second folder')
    }
    // Deletes travel again from here on.
    rmSync(join(second, 'a.txt'))
    await a.call('dev.sync.now', { pairId: pair.pairId })
    expect(existsSync(join(rootB, 'a.txt'))).toBe(false)
    a.runtime.stop()
  })

  test('a project that moves to another folder there stops the pair and deletes nothing here', async () => {
    const first = temp('adea-sync-b-')
    const second = temp('adea-sync-b2-')
    const rootA = temp('adea-sync-a-')
    let current = first
    put(rootA, 'a.txt', 'from A')
    const b = machineB(() => current)
    const a = machineA(rootA, b)
    const pair = await pairUp(a, 'files')
    current = second
    await a.call('dev.sync.now', { pairId: pair.pairId })
    expect(read(rootA, 'a.txt')).toBe('from A')
    expect((await listed(a, pair.pairId)).state).toBe('stopped')
    // Choosing the mode again accepts the new folder, which is filled rather than followed.
    await a.call('dev.sync.set', { pairId: pair.pairId, mode: 'files' })
    await a.call('dev.sync.now', { pairId: pair.pairId })
    expect(read(rootA, 'a.txt')).toBe('from A')
    expect(read(second, 'a.txt')).toBe('from A')
    expect((await listed(a, pair.pairId)).remotePath).toBe(second)
    a.runtime.stop()
  })

  test('another controller, or one with view access, reaches nothing', async () => {
    const rootA = temp('adea-sync-a-')
    const rootB = temp('adea-sync-b-')
    put(rootB, 'secret.txt', 'B only')
    const b = machineB(rootB)
    const a = machineA(rootA, b)
    const pair = await pairUp(a, 'files')
    expect(read(rootA, 'secret.txt')).toBe('B only')

    const stranger = createPeerDevRuntimeHost({
      scope: scopeB,
      dispatch: async () => {
        throw new Error('unused')
      },
      label: () => 'Desktop',
      folderSync: b.sync,
    })
    for (const access of ['full', 'view'] as const) {
      const answer = await stranger(
        { v: 1, operation: 'peer.sync.manifest', body: { pairId: pair.pairId } },
        { peerId: access === 'full' ? 'key:stranger' : 'key:laptop', peerLabel: 'Other', access }
      )
      expect(answer.body).toEqual({ ok: false, code: 'closed' })
    }
    a.runtime.stop()
  })

  test('a peer host without folder sync refuses the requests', async () => {
    const host = createPeerDevRuntimeHost({
      scope: scopeB,
      dispatch: async () => {
        throw new Error('unused')
      },
      label: () => 'Desktop',
    })
    const answer = await host(
      { v: 1, operation: 'peer.sync.close', body: { pairId: crypto.randomUUID() } },
      { peerId: 'key:laptop', peerLabel: 'Laptop', access: 'full' }
    )
    expect(answer.status).toBe(404)
  })

  test('refuses a pair for a project with no folder here, or a second identical pair', async () => {
    const rootA = temp('adea-sync-a-')
    const rootB = temp('adea-sync-b-')
    const b = machineB(rootB)
    const a = machineA(rootA, b)
    await expect(
      a.call('dev.sync.set', {
        projectId: crypto.randomUUID(),
        machineId: MACHINE_B,
        remoteProjectId: projectB,
        mode: 'files',
      })
    ).rejects.toMatchObject({ code: 'not_found' } satisfies Partial<DevError>)
    await expect(
      a.call('dev.sync.set', {
        projectId: projectA,
        machineId: MACHINE_B,
        remoteProjectId: crypto.randomUUID(),
        mode: 'files',
      })
    ).rejects.toMatchObject({ code: 'not_found' })
    await pairUp(a, 'files')
    await expect(
      a.call('dev.sync.set', {
        projectId: projectA,
        machineId: MACHINE_B,
        remoteProjectId: projectB,
        mode: 'git',
      })
    ).rejects.toMatchObject({ code: 'invalid_state' })
    a.runtime.stop()
  })
})

describe('Git mode between two checkouts', () => {
  function checkouts() {
    const rootA = temp('adea-sync-git-a-')
    git(rootA, 'init', '-q', '-b', 'main')
    put(rootA, '.gitignore', '.env\n')
    put(rootA, 'README.md', 'one\n')
    put(rootA, '.env', 'SECRET=a\n')
    commitAll(rootA, 'first')
    const parent = temp('adea-sync-git-b-')
    const rootB = join(parent, 'b')
    git(parent, 'clone', '-q', rootA, 'b')
    put(rootB, '.env', 'SECRET=b\n')
    return { rootA, rootB }
  }

  test('fast-forwards the checkout behind, leaving ignored files', async () => {
    const { rootA, rootB } = checkouts()
    const b = machineB(rootB)
    const a = machineA(rootA, b)

    put(rootA, 'README.md', 'two\n')
    commitAll(rootA, 'second')
    const pair = await pairUp(a, 'git')
    expect(git(rootB, 'rev-parse', 'HEAD')).toBe(git(rootA, 'rev-parse', 'HEAD'))
    expect(read(rootB, 'README.md')).toBe('two\n')
    expect(read(rootB, '.env')).toBe('SECRET=b\n')
    expect(read(rootA, '.env')).toBe('SECRET=a\n')
    expect((await listed(a, pair.pairId)).state).toBe('synced')
    a.runtime.stop()
  })

  test('carries work in progress', async () => {
    const { rootA, rootB } = checkouts()
    const a = machineA(rootA, machineB(rootB))
    const pair = await pairUp(a, 'git')

    // Uncommitted edits and new files travel as work in progress.
    put(rootA, 'README.md', 'three, not committed\n')
    put(rootA, 'new.ts', 'export {}\n')
    await a.call('dev.sync.now', { pairId: pair.pairId })
    expect(read(rootB, 'README.md')).toBe('three, not committed\n')
    expect(read(rootB, 'new.ts')).toBe('export {}\n')
    a.runtime.stop()
  })

  test('commits of work in progress the other machine already has fast-forward it', async () => {
    const { rootA, rootB } = checkouts()
    const a = machineA(rootA, machineB(rootB))
    const pair = await pairUp(a, 'git')
    for (const root of [rootA, rootB]) {
      put(root, 'README.md', 'three, not committed\n')
      put(root, 'new.ts', 'export {}\n')
    }

    // Committing them on A fast-forwards B, whose identical work in progress gives way cleanly.
    put(rootB, 'b-only.txt', 'B is still working\n')
    commitAll(rootA, 'third')
    await a.call('dev.sync.now', { pairId: pair.pairId })
    expect(git(rootB, 'rev-parse', 'HEAD')).toBe(git(rootA, 'rev-parse', 'HEAD'))
    expect(git(rootB, 'stash', 'list')).toBe('')
    expect(read(rootB, 'b-only.txt')).toBe('B is still working\n')
    expect(read(rootA, 'b-only.txt')).toBe('B is still working\n')
    a.runtime.stop()
  })

  test('commits made on the other machine come back, over work in progress they hold', async () => {
    const { rootA, rootB } = checkouts()
    for (const root of [rootA, rootB]) put(root, 'b-only.txt', 'B was working\n')
    commitAll(rootB, 'from B')
    const a = machineA(rootA, machineB(rootB))
    await pairUp(a, 'git')
    expect(git(rootA, 'rev-parse', 'HEAD')).toBe(git(rootB, 'rev-parse', 'HEAD'))
    expect(git(rootA, 'status', '--porcelain')).toBe('')
    a.runtime.stop()
  })

  test('a commit that goes on from work already copied does not fight with the copy', async () => {
    const { rootA, rootB } = checkouts()
    put(rootA, 'gone.txt', 'short lived\n')
    const b = machineB(rootB)
    const a = machineA(rootA, b)
    const pair = await pairUp(a, 'git')
    put(rootA, 'README.md', 'draft\n')
    put(rootA, 'new.ts', 'draft\n')
    await a.call('dev.sync.now', { pairId: pair.pairId })
    expect(read(rootB, 'README.md')).toBe('draft\n')

    // Between two rounds: the last touches, and the commit. B nobody touched.
    put(rootA, 'README.md', 'final\n')
    put(rootA, 'new.ts', 'final\n')
    rmSync(join(rootA, 'gone.txt'))
    commitAll(rootA, 'done')
    await a.call('dev.sync.now', { pairId: pair.pairId })
    expect((await listed(a, pair.pairId)).issues).toEqual([])
    expect(git(rootB, 'rev-parse', 'HEAD')).toBe(git(rootA, 'rev-parse', 'HEAD'))
    expect(git(rootB, 'status', '--porcelain')).toBe('')
    expect(git(rootB, 'stash', 'list')).toBe('')
    expect(read(rootB, 'README.md')).toBe('final\n')

    // The same again, with work that already goes on past the commit.
    put(rootA, 'README.md', 'copied\n')
    await a.call('dev.sync.now', { pairId: pair.pairId })
    put(rootA, 'README.md', 'committed\n')
    commitAll(rootA, 'more')
    put(rootA, 'README.md', 'after the commit\n')
    put(rootA, 'new.ts', 'after the commit\n')
    await a.call('dev.sync.now', { pairId: pair.pairId })
    expect((await listed(a, pair.pairId)).issues).toEqual([])
    expect(git(rootB, 'show', 'HEAD:README.md')).toBe('committed')
    expect(read(rootB, 'README.md')).toBe('after the commit\n')
    expect(read(rootB, 'new.ts')).toBe('after the commit\n')
    expect(git(rootB, 'stash', 'list')).toBe('')
    a.runtime.stop()
  })

  test('a project that is a folder of a larger checkout takes commits of copied work too', async () => {
    const { rootA, rootB } = checkouts()
    put(rootA, 'packages/app/main.ts', 'one\n')
    commitAll(rootA, 'app')
    git(rootB, 'pull', '-q')
    const [appA, appB] = [join(rootA, 'packages/app'), join(rootB, 'packages/app')]
    const a = machineA(appA, machineB(appB))
    const pair = await pairUp(a, 'git')
    put(appA, 'main.ts', 'two\n')
    put(appA, 'new.ts', 'two\n')
    await a.call('dev.sync.now', { pairId: pair.pairId })
    commitAll(rootA, 'done')
    await a.call('dev.sync.now', { pairId: pair.pairId })
    expect((await listed(a, pair.pairId)).issues).toEqual([])
    expect(git(rootB, 'status', '--porcelain')).toBe('')
    expect(git(rootB, 'stash', 'list')).toBe('')
    a.runtime.stop()
  })

  test('a new pair takes over work in progress without a conflict copy', async () => {
    const { rootA, rootB } = checkouts()
    put(rootA, 'more.txt', 'one\n')
    commitAll(rootA, 'more')
    git(rootB, 'pull', '-q')
    put(rootA, 'README.md', 'edited on A\n')
    put(rootB, 'more.txt', 'edited on B\n')
    const a = machineA(rootA, machineB(rootB))
    const pair = await pairUp(a, 'git')
    expect((await listed(a, pair.pairId)).issues).toEqual([])
    for (const root of [rootA, rootB]) {
      expect(read(root, 'README.md')).toBe('edited on A\n')
      expect(read(root, 'more.txt')).toBe('edited on B\n')
      expect(git(root, 'status', '--porcelain')).toBe('M README.md\n M more.txt')
    }
    a.runtime.stop()
  })

  test('settling a file whose name holds wildcards leaves other edited files alone', async () => {
    const { rootA, rootB } = checkouts()
    // Git stops expanding a name once its exact file matched, so the other file must sort first.
    for (const name of ['[A].txt', 'A.txt']) put(rootA, name, 'base\n')
    commitAll(rootA, 'base')
    git(rootB, 'pull', '-q')
    const from = git(rootB, 'rev-parse', 'HEAD')
    put(rootA, '[A].txt', 'next\n')
    commitAll(rootA, 'next')
    put(rootB, '[A].txt', 'next\n')
    put(rootB, 'A.txt', 'only here\n')

    const folder = (root: string) =>
      createFolderSyncRoot({ root, stagingDir: join(temp('adea-sync-stage-'), 'stage') })
    const [source, target] = [folder(rootA), folder(rootB)]
    const made = await source.bundleSince('main', from)
    if (made.result !== 'bundle') throw new Error('expected a bundle')
    const { data } = await source.read({ bundle: made.bundle }, 0)
    const upload = '00000000-0000-4000-8000-0000000000e1'
    await target.write({
      upload,
      offset: 0,
      data,
      size: made.size,
      sha256: made.sha256,
      target: { bundle: true },
    })
    expect((await target.apply(upload, 'main', from, made.head)).result).toBe('applied')
    expect(read(rootB, '[A].txt')).toBe('next\n')
    expect(read(rootB, 'A.txt')).toBe('only here\n')
  })

  test('diverged or different branches move nothing and say so', async () => {
    const { rootA, rootB } = checkouts()
    const b = machineB(rootB)
    const a = machineA(rootA, b)
    put(rootA, 'README.md', 'A\n')
    commitAll(rootA, 'on A')
    put(rootB, 'README.md', 'B\n')
    commitAll(rootB, 'on B')
    const headA = git(rootA, 'rev-parse', 'HEAD')
    const headB = git(rootB, 'rev-parse', 'HEAD')
    put(rootA, 'wip.txt', 'waits\n')
    const pair = await pairUp(a, 'git')
    expect(git(rootA, 'rev-parse', 'HEAD')).toBe(headA)
    expect(git(rootB, 'rev-parse', 'HEAD')).toBe(headB)
    expect(existsSync(join(rootB, 'wip.txt'))).toBe(false)
    const shown = await listed(a, pair.pairId)
    expect(shown.state).toBe('needs_you')
    expect(shown.issues.map((issue) => issue.kind)).toEqual(['diverged'])

    git(rootB, 'reset', '-q', '--hard', 'HEAD~1')
    git(rootB, 'checkout', '-q', '-b', 'other')
    await a.call('dev.sync.now', { pairId: pair.pairId })
    expect((await listed(a, pair.pairId)).issues.map((issue) => issue.kind)).toEqual([
      'other_branch',
    ])
    a.runtime.stop()
  })

  test('git mode on a plain folder says it is not a checkout', async () => {
    const rootA = temp('adea-sync-a-')
    const rootB = temp('adea-sync-b-')
    put(rootA, 'a.txt', 'a')
    const b = machineB(rootB)
    const a = machineA(rootA, b)
    const pair = await pairUp(a, 'git')
    const shown = await listed(a, pair.pairId)
    expect(shown.issues.map((issue) => `${issue.kind}:${issue.side}`)).toEqual([
      'not_git:this',
      'not_git:peer',
    ])
    expect(existsSync(join(rootB, 'a.txt'))).toBe(false)
    a.runtime.stop()
  })
})

describe('a round between two local roots', () => {
  test('stops reading a manifest that passes the file limit or never ends', async () => {
    const answering = (entries: readonly unknown[]) => {
      let calls = 0
      const endpoint = createPeerSyncEndpoint({
        pairId: '00000000-0000-4000-8000-0000000000d2',
        send: async (): Promise<PeerDevAnswer> => {
          calls++
          if (calls > 5) throw new Error('the manifest was read past its limit')
          return {
            kind: 'answered',
            status: 200,
            body: { ok: true, value: { entries, next: 'n' } },
          }
        },
      })
      return { endpoint, calls: () => calls }
    }
    const half = Array.from({ length: FOLDER_SYNC_MAX_FILES / 2 }, (_, index) => ({
      p: `f${index}`,
      s: 1,
      h: 'a'.repeat(64),
    }))
    const large = answering(half)
    await expect(large.endpoint.manifest()).rejects.toMatchObject({ code: 'too_many_files' })
    expect(large.calls()).toBe(3)
    const empty = answering([])
    await expect(empty.endpoint.manifest()).rejects.toMatchObject({ code: 'FOLDER_SYNC_MALFORMED' })
    expect(empty.calls()).toBe(1)
  })

  test('pages a large manifest across the link', async () => {
    const rootA = temp('adea-sync-a-')
    const rootB = temp('adea-sync-b-')
    for (let index = 0; index < 900; index++) put(rootB, `many/${index}.txt`, String(index))
    const b = machineB(rootB)
    await b.peerDev(MACHINE_B, {
      v: 1,
      operation: 'peer.sync.open',
      body: { pairId: '00000000-0000-4000-8000-0000000000d1', projectId: projectB, mode: 'files' },
    })
    const remote = createPeerSyncEndpoint({
      pairId: '00000000-0000-4000-8000-0000000000d1',
      send: (request) => b.peerDev(MACHINE_B, request),
    })
    const result = await runRound({
      mode: 'files',
      local: createFolderSyncRoot({ root: rootA, stagingDir: join(rootA, '..', 'stage-a') }),
      remote,
      base: { files: {} },
      localName: 'Laptop',
      remoteName: 'Desktop',
    })
    expect(result.moved).toBe(900)
    expect(read(rootA, 'many/899.txt')).toBe('899')
    expect(b.sent.filter((operation) => operation === 'peer.sync.manifest').length).toBe(3)
  })
})

describe('the window', () => {
  test('cannot send folder sync steps to a machine itself', async () => {
    const { registerPeerRuntime } = await import('../shell/src/dev-runtime/machines/peer-register')
    const providers = new Map<string, (command: DevCommand) => Promise<unknown>>()
    const sent: string[] = []
    registerPeerRuntime({
      authority: {
        registerCommandProvider: ((
          operation: string,
          handler: (c: DevCommand) => Promise<unknown>
        ) => providers.set(operation, handler)) as never,
      },
      scope: scopeA,
      direct: {
        list: () => [{ id: MACHINE_B, name: 'desktop', state: 'paired' }] as never,
        peerDev: async (_id, request) => {
          sent.push(request.operation)
          return { kind: 'answered', status: 200, body: {} }
        },
      },
    })
    await expect(
      providers.get('dev.peer.exec')!(
        command('dev.peer.exec', {
          machineId: MACHINE_B,
          peerOperation: 'peer.sync.close',
          body: { pairId: crypto.randomUUID() },
        })
      )
    ).rejects.toMatchObject({ code: 'unsupported_capability' })
    expect(sent).toEqual([])
  })
})
