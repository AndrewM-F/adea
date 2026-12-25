// Approved roots on SSH machines, against a scripted machine: what a remote `git status` reports.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMachineRoots } from '../shell/src/herdr-core/machine-roots'
import type { Machines } from '../shell/src/herdr-core/machines'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const outcome = (stdout: string, code = 0) => ({
  code,
  signal: null,
  timedOut: false,
  truncated: false,
  stdout,
  stderr: '',
  ms: 1,
})

function machine(status: string): Machines {
  return {
    exec: async (_name: string, request: { argv: readonly string[] }) => {
      if (request.argv[0] === '/bin/sh') return outcome('R /srv/app\nK dir\n')
      if (request.argv.includes('rev-parse')) return outcome('/srv/app\n/srv/app/.git\n')
      if (request.argv.includes('status')) return outcome(status)
      return outcome('', 1)
    },
  } as unknown as Machines
}

describe('a remote git status', () => {
  test('a rename reports one entry, not a second one made of the path it came from', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'machine-roots-'))
    dirs.push(dir)
    const roots = createMachineRoots({
      machines: machine(
        [
          '## main...origin/main',
          'R  new name.txt',
          'old name.txt',
          ' R moved.txt',
          'before.txt',
          ' M kept.txt',
          '?? fresh.txt',
          '',
        ].join('\0')
      ),
      storePath: join(dir, 'roots.json'),
    })
    const root = await roots.add('box', '/srv/app')
    expect(await roots.gitStatus(root.id, '')).toEqual({
      branch: 'main',
      entries: [
        { index: 'R', worktree: ' ', path: 'new name.txt' },
        { index: ' ', worktree: 'R', path: 'moved.txt' },
        { index: ' ', worktree: 'M', path: 'kept.txt' },
        { index: '?', worktree: '?', path: 'fresh.txt' },
      ],
    })
  })

  test.each([
    ['## No commits yet on feat/start', 'feat/start'],
    ['## HEAD (no branch)', null],
  ])('the branch of %s', async (line, branch) => {
    const dir = mkdtempSync(join(tmpdir(), 'machine-roots-'))
    dirs.push(dir)
    const roots = createMachineRoots({
      machines: machine(`${line}\0`),
      storePath: join(dir, 'roots.json'),
    })
    const root = await roots.add('box', '/srv/app')
    expect(await roots.gitStatus(root.id, '')).toEqual({ branch, entries: [] })
  })
})

/** A machine whose commands run here, so the repository layout is real. */
const localMachine = {
  exec: async (_name: string, request: { argv: readonly string[] }) => {
    const ran = Bun.spawnSync([...request.argv], { stdout: 'pipe', stderr: 'ignore' })
    return outcome(ran.stdout.toString(), ran.exitCode)
  },
} as unknown as Machines

const git = (cwd: string, ...args: string[]) =>
  expect(
    Bun.spawnSync(['git', '-c', 'user.name=A', '-c', 'user.email=a@b.c', ...args], {
      cwd,
      stdout: 'ignore',
      stderr: 'ignore',
    }).exitCode
  ).toBe(0)

describe('the repository a folder on a machine is read from', () => {
  test('a folder laid out as a bare repository is not read as one', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'machine-roots-')))
    dirs.push(dir)
    const app = join(dir, 'app')
    const inner = join(app, 'inner')
    mkdirSync(inner, { recursive: true })
    git(app, 'init', '-q', '-b', 'main')
    git(inner, 'init', '-q', '--bare', '-b', 'main')
    writeFileSync(
      join(inner, 'config'),
      '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n'
    )
    const roots = createMachineRoots({
      machines: localMachine,
      storePath: join(dir, 'roots.json'),
    })
    const root = await roots.add('box', app)
    expect((await roots.gitStatus(root.id, '')).entries).toHaveLength(1)
    await expect(roots.gitStatus(root.id, 'inner')).rejects.toMatchObject({ code: 'not_git_repo' })
    await expect(roots.gitDiff(root.id, 'inner')).rejects.toMatchObject({ code: 'not_git_repo' })
  })

  test('a diff of a file whose name holds wildcards is that file’s only', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'machine-roots-')))
    dirs.push(dir)
    const app = join(dir, 'app')
    mkdirSync(app)
    git(app, 'init', '-q', '-b', 'main')
    // A person's own setting must not change the file names in the diff.
    git(app, 'config', 'diff.mnemonicPrefix', 'true')
    for (const text of ['base\n', 'changed\n']) {
      for (const name of ['[A].txt', 'A.txt']) writeFileSync(join(app, name), text)
      if (text === 'base\n') {
        git(app, 'add', '-A')
        git(app, 'commit', '-q', '-m', 'base')
      }
    }
    const roots = createMachineRoots({
      machines: localMachine,
      storePath: join(dir, 'roots.json'),
    })
    const root = await roots.add('box', app)
    const { diff } = await roots.gitDiff(root.id, '', { path: '[A].txt' })
    expect(diff.match(/^diff --git .*$/gm)).toEqual(['diff --git a/[A].txt b/[A].txt'])
  })

  test('a worktree of a bare repository is still read', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'machine-roots-')))
    dirs.push(dir)
    const project = join(dir, 'project')
    const seed = join(dir, 'seed')
    mkdirSync(project)
    mkdirSync(seed)
    git(seed, 'init', '-q', '-b', 'main')
    git(seed, 'commit', '-q', '--allow-empty', '-m', 'one')
    git(project, 'clone', '-q', '--bare', seed, 'bare.git')
    git(join(project, 'bare.git'), 'worktree', 'add', '-q', '-b', 'work', join(project, 'work'))
    writeFileSync(join(project, 'work', 'new.txt'), 'x\n')
    const roots = createMachineRoots({
      machines: localMachine,
      storePath: join(dir, 'roots.json'),
    })
    const root = await roots.add('box', project)
    expect(await roots.gitStatus(root.id, 'work')).toEqual({
      branch: 'work',
      entries: [{ index: '?', worktree: '?', path: 'new.txt' }],
    })
    expect((await roots.gitDiff(root.id, 'work')).diff).toBe('')
    // A root that is the worktree alone leaves its Git directory outside the approved folder.
    const alone = await roots.add('box', join(project, 'work'))
    await expect(roots.gitStatus(alone.id, '')).rejects.toMatchObject({ code: 'gitdir_unproven' })
  })
})

describe('a root names its machine as a folder host', () => {
  test('derived on add and on reload, never written to the store', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'machine-roots-'))
    dirs.push(dir)
    const storePath = join(dir, 'roots.json')
    const roots = createMachineRoots({ machines: machine(''), storePath })
    const root = await roots.add('box', '/srv/app')
    expect(root.hostId).toBe('ssh:box')
    expect(readFileSync(storePath, 'utf8')).not.toContain('hostId')
    const reloaded = createMachineRoots({ machines: machine(''), storePath })
    expect(reloaded.roots()[0]).toMatchObject({ id: root.id, hostId: 'ssh:box' })
  })
})

test('a root that must be approved again stays closed after a restart, until it is', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'machine-roots-'))
  dirs.push(dir)
  const storePath = join(dir, 'roots.json')
  const saved = (id: string, name: string) => ({
    id,
    machine: name,
    path: '/srv/app',
    label: 'app',
    addedAt: 'then',
  })
  const stored = [saved('root-1', 'box'), saved('root-2', 'other')]
  writeFileSync(storePath, JSON.stringify({ schemaVersion: 1, roots: stored }))
  const open = () => createMachineRoots({ machines: machine(''), storePath })
  open().askAgain('box')
  // The entries keep their shape, which an older version of the app reads.
  expect(JSON.parse(readFileSync(storePath, 'utf8'))).toEqual({
    schemaVersion: 1,
    roots: stored,
    needsApproval: ['root-1'],
  })
  const roots = open()
  expect(roots.roots().map((root) => root.needsApproval)).toEqual([true, undefined])
  await expect(roots.resolve('root-1', '')).rejects.toMatchObject({ code: 'needs_approval' })
  await expect(roots.gitStatus('root-1', '')).rejects.toMatchObject({ code: 'needs_approval' })
  expect((await roots.add('box', '/srv/app')).id).toBe('root-1')
  expect(
    open()
      .roots()
      .some((root) => root.needsApproval)
  ).toBe(false)
})

describe('an approved roots file this build cannot use', () => {
  function setup(content: string) {
    const dir = mkdtempSync(join(tmpdir(), 'machine-roots-'))
    dirs.push(dir)
    const storePath = join(dir, 'roots.json')
    writeFileSync(storePath, content)
    return { dir, storePath, open: () => createMachineRoots({ machines: machine(''), storePath }) }
  }
  const saved = { id: 'root-1', machine: 'box', path: '/srv/old', label: 'old', addedAt: 'then' }

  test('a newer version of it is approved for nothing and never written over', async () => {
    const newer = JSON.stringify({ schemaVersion: 2, roots: [saved] })
    const { storePath, open } = setup(newer)
    const roots = open()
    expect(roots.roots()).toEqual([])
    expect(roots.incomplete()).toBe(true)
    await expect(roots.add('box', '/srv/app')).rejects.toMatchObject({
      code: 'unsupported_version',
    })
    expect(roots.roots()).toEqual([])
    expect(readFileSync(storePath, 'utf8')).toBe(newer)
  })

  test('a damaged one is kept aside when the next root is approved', async () => {
    const { dir, open } = setup('{"schemaVersion":1,"roots":[{"id":"root-1"')
    const roots = open()
    expect(roots.incomplete()).toBe(true)
    const added = await roots.add('box', '/srv/app')
    const kept = readdirSync(dir).filter((name) => name.startsWith('roots.json.corrupt-'))
    expect(kept.map((name) => readFileSync(join(dir, name), 'utf8'))).toEqual([
      '{"schemaVersion":1,"roots":[{"id":"root-1"',
    ])
    expect(open().roots()).toEqual([added])
    // The folders of the roots that were lost must not be dropped after a restart either.
    expect(open().incomplete()).toBe(true)
  })

  test('one bad entry costs neither the good ones nor itself', async () => {
    const bad = { id: 'root-2', machine: 7 }
    const { storePath, open } = setup(JSON.stringify({ schemaVersion: 1, roots: [saved, bad] }))
    const roots = open()
    expect(roots.roots().map((root) => root.id)).toEqual(['root-1'])
    expect(roots.incomplete()).toBe(true)
    roots.remove('root-1')
    expect(JSON.parse(readFileSync(storePath, 'utf8')).roots).toEqual([bad])
  })
})
