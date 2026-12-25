// Approved roots on SSH machines, against a scripted machine: what a remote `git status` reports.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
