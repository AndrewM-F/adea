// Real temporary repositories: the update path is only trustworthy if it is verified against git
// itself. Every case here builds its own origin, so a failure names the rule it broke.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEV_BASE_GUARD_FILES,
  isDevBaseClone,
  isWorktreeOf,
  prepareDevBaseClone,
  updateMainWorktree,
} from '../scripts/main-worktree.ts'
import { pullLatestMain } from '../shell/src/dev-pull'

// A runner isolated from this machine's git configuration: the shared agent hooks and any commit
// signing would otherwise run inside these throwaway repositories (and block on a passphrase).
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
const run = (command: string, args: readonly string[], cwd: string) => {
  const result = Bun.spawnSync([command, ...args], { cwd, env, stdout: 'pipe', stderr: 'pipe' })
  return {
    status: result.exitCode,
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
  }
}
const git = (cwd: string, ...args: string[]) => {
  const result = run('git', args, cwd)
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.output}`)
  return result.output.trim()
}
const commit = (cwd: string, file: string, body: string, message: string) => {
  writeFileSync(join(cwd, file), body)
  git(cwd, 'add', '--', file)
  git(cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', message)
  return git(cwd, 'rev-parse', 'HEAD')
}

/** A bare origin with one commit on main, a plain clone to update, and a second clone to push. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'adea-update-'))
  const origin = join(root, 'origin.git')
  git(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin)
  const seed = join(root, 'seed')
  git(root, 'clone', '--quiet', origin, seed)
  git(seed, 'checkout', '--quiet', '-B', 'main')
  commit(seed, 'file.txt', 'one\n', 'one')
  // A tracked lockfile: an edit to it is local work like any other and must survive an update.
  commit(seed, 'bun.lock', '{}\n', 'lock')
  git(seed, 'push', '--quiet', 'origin', 'main')
  const checkout = join(root, 'checkout')
  git(root, 'clone', '--quiet', origin, checkout)
  const advance = (file = 'file.txt', body = 'two\n', message = 'two') => {
    commit(seed, file, body, message)
    git(seed, 'push', '--quiet', 'origin', 'main')
  }
  return { root, origin, seed, checkout, advance }
}

/**
 * A lockfile object, not a text marker. An install writes JSON and a person's dependency edit is
 * JSON too, so the fixture has to be the shape the install itself leaves behind: against a marker
 * like `USER EDIT` a content test looks correct while the real case still loses work (#283).
 */
const lockfileWith = (dependency: string) =>
  `{\n  "lockfileVersion": 1,\n  "workspaces": {\n    "": {\n      "dependencies": { "${dependency}": "1.3.0" }\n    }\n  }\n}\n`

/**
 * The three dirty-lockfile states a person can leave: unstaged only, staged only, and staged plus a
 * further unstaged edit. Each returns the exact bytes the worktree and the index must keep.
 */
type LockState = 'unstaged' | 'staged' | 'mixed'
const LOCK_STATES: readonly LockState[] = ['unstaged', 'staged', 'mixed']
function dirtyLock(cwd: string, state: LockState) {
  writeFileSync(join(cwd, 'bun.lock'), lockfileWith('left-pad'))
  if (state !== 'unstaged') git(cwd, 'add', '--', 'bun.lock')
  if (state === 'mixed') writeFileSync(join(cwd, 'bun.lock'), lockfileWith('right-pad'))
  return {
    worktree: readFileSync(join(cwd, 'bun.lock'), 'utf8'),
    index: git(cwd, 'show', ':bun.lock'),
    status: git(cwd, 'status', '--porcelain'),
    head: git(cwd, 'rev-parse', 'HEAD'),
  }
}
function expectUntouched(cwd: string, before: ReturnType<typeof dirtyLock>) {
  expect(readFileSync(join(cwd, 'bun.lock'), 'utf8')).toBe(before.worktree)
  expect(git(cwd, 'show', ':bun.lock')).toBe(before.index)
  expect(git(cwd, 'status', '--porcelain')).toBe(before.status)
  expect(git(cwd, 'rev-parse', 'HEAD')).toBe(before.head)
}
/** A runner that records every command, so a test can assert what was (not) run. */
function recording() {
  const calls: string[] = []
  const recorder = (command: string, args: readonly string[], cwd: string) => {
    calls.push(`${command} ${args.join(' ')}`)
    return run(command, args, cwd)
  }
  return { calls, recorder }
}

describe('main worktree update (launcher path)', () => {
  test('a fast-forward moves the checkout to origin/main', () => {
    const { checkout, advance } = fixture()
    advance()
    const result = updateMainWorktree({ run, worktreePath: checkout })
    expect(result.ok).toBe(true)
    expect(result.commits).toBe(1)
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(git(checkout, 'rev-parse', 'origin/main'))
  }, 30_000)

  test('a clean checkout with a local commit is refused and left where it is', () => {
    const { checkout, advance } = fixture()
    const local = commit(checkout, 'local.txt', 'mine\n', 'local work')
    advance()
    const result = updateMainWorktree({ run, worktreePath: checkout })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('not on origin/main')
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(local)
  }, 30_000)

  test('a diverged checkout is refused and left where it is', () => {
    const { checkout, advance } = fixture()
    const local = commit(checkout, 'local.txt', 'mine\n', 'local work')
    advance('other.txt', 'theirs\n', 'theirs')
    const result = updateMainWorktree({ run, worktreePath: checkout })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('not on origin/main')
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(local)
  }, 30_000)

  test('local changes are refused before anything is fetched', () => {
    const { checkout, advance } = fixture()
    const head = git(checkout, 'rev-parse', 'HEAD')
    writeFileSync(join(checkout, 'file.txt'), 'edited\n')
    advance()
    const result = updateMainWorktree({ run, worktreePath: checkout })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('local changes')
    // Nothing moved: the edit and the commit are still the ones that were there.
    expect(readFileSync(join(checkout, 'file.txt'), 'utf8')).toBe('edited\n')
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(head)
  }, 30_000)

  for (const state of LOCK_STATES)
    test(`a ${state} lockfile edit is refused and kept byte for byte`, () => {
      const { checkout, advance } = fixture()
      const before = dirtyLock(checkout, state)
      advance()
      const { calls, recorder } = recording()
      const result = updateMainWorktree({ run: recorder, worktreePath: checkout })
      expect(result.ok).toBe(false)
      expect(result.message).toContain('local changes')
      expectUntouched(checkout, before)
      // One status read and nothing else: no checkout, no fetch, no retry loop.
      expect(calls).toEqual(['git status --porcelain'])
    }, 30_000)

  test('a lockfile with real edits elsewhere is still refused', () => {
    const { checkout, advance } = fixture()
    const before = dirtyLock(checkout, 'unstaged')
    writeFileSync(join(checkout, 'file.txt'), 'edited\n')
    advance()
    const { calls, recorder } = recording()
    const result = updateMainWorktree({ run: recorder, worktreePath: checkout })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('local changes')
    expect(readFileSync(join(checkout, 'bun.lock'), 'utf8')).toBe(before.worktree)
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(before.head)
    expect(calls).toEqual(['git status --porcelain'])
  }, 30_000)

  test('a registered worktree is recognised, a plain directory is not', () => {
    const { root, checkout } = fixture()
    const linked = join(root, 'Adea (Dev)')
    git(checkout, 'worktree', 'add', '--detach', linked, 'origin/main')
    expect(isWorktreeOf({ run, checkout, dir: linked })).toBe(true)
    expect(isWorktreeOf({ run, checkout, dir: join(root, 'elsewhere') })).toBe(false)
  }, 30_000)
})

describe('dev pull (in-app path)', () => {
  /** The in-app command refuses a primary checkout, so the test uses a linked worktree. */
  function linked() {
    const parts = fixture()
    const worktree = join(parts.root, 'Adea (Dev)')
    git(parts.checkout, 'worktree', 'add', '--detach', worktree, 'origin/main')
    return { ...parts, worktree }
  }
  const managed = { ADEA_DEV_WORKTREE: '1' } as const

  test('a fast-forward moves the linked worktree and reports the range', () => {
    const { worktree, advance } = linked()
    advance()
    const result = pullLatestMain({ run, checkout: worktree, env: managed })
    expect(result.ok).toBe(true)
    expect(result.commits).toBe(1)
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(git(worktree, 'rev-parse', 'origin/main'))
  }, 30_000)

  test('a clean worktree with its own commit is refused, nothing moves', () => {
    const { worktree, advance } = linked()
    const local = commit(worktree, 'local.txt', 'mine\n', 'local work')
    advance()
    const result = pullLatestMain({ run, checkout: worktree, env: managed })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('not on origin/main')
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(local)
  }, 30_000)

  test('a diverged worktree is refused, nothing moves', () => {
    const { worktree, advance } = linked()
    const local = commit(worktree, 'local.txt', 'mine\n', 'local work')
    advance('other.txt', 'theirs\n', 'theirs')
    const result = pullLatestMain({ run, checkout: worktree, env: managed })
    expect(result.ok).toBe(false)
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(local)
  }, 30_000)

  for (const state of LOCK_STATES)
    test(`a ${state} lockfile edit refuses the pull and is kept byte for byte`, () => {
      const { worktree, advance } = linked()
      const before = dirtyLock(worktree, state)
      advance()
      const { calls, recorder } = recording()
      const result = pullLatestMain({ run: recorder, checkout: worktree, env: managed })
      expect(result.ok).toBe(false)
      expect(result.message).toContain('local changes')
      expectUntouched(worktree, before)
      expect(calls.filter((call) => call.startsWith('git checkout'))).toEqual([])
      expect(calls.filter((call) => call.startsWith('git fetch'))).toEqual([])
      expect(calls.filter((call) => call === 'git status --porcelain')).toHaveLength(1)
    }, 30_000)

  test('a lockfile edit plus another file refuses the pull', () => {
    const { worktree, advance } = linked()
    const before = dirtyLock(worktree, 'unstaged')
    writeFileSync(join(worktree, 'file.txt'), 'edited\n')
    advance()
    const result = pullLatestMain({ run, checkout: worktree, env: managed })
    expect(result.ok).toBe(false)
    expect(readFileSync(join(worktree, 'bun.lock'), 'utf8')).toBe(before.worktree)
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(before.head)
  }, 30_000)

  test('the primary checkout is refused even with the launcher marker', () => {
    const { checkout } = fixture()
    const result = pullLatestMain({ run, checkout, env: managed })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('not the managed worktree')
  }, 30_000)

  test('without the launcher marker nothing runs at all', () => {
    const { checkout } = fixture()
    const result = pullLatestMain({ run, checkout, env: {} })
    expect(result).toEqual({ ok: false, message: 'This build is not the managed developer app.' })
  }, 30_000)
})

describe('base clone (launcher path)', () => {
  /** The checkout's refs and the clone's, as `for-each-ref` lists them. */
  const refs = (cwd: string) =>
    git(cwd, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes')
  const expectBaseClone = (dir: string, origin: string) => {
    expect(statSync(join(dir, '.git')).isDirectory()).toBe(true)
    expect(isDevBaseClone({ run, dir })).toBe(true)
    expect(git(dir, 'remote', 'get-url', 'origin')).toBe(origin)
    expect(refs(dir)).toBe('refs/remotes/origin/main')
    expect(git(dir, 'status', '--porcelain')).toBe('')
    expect(run('git', ['symbolic-ref', '-q', 'HEAD'], dir).status).not.toBe(0)
    for (const file of DEV_BASE_GUARD_FILES) expect(existsSync(join(dir, file))).toBe(true)
  }

  test('a missing clone is created at origin/main', () => {
    const { root, origin, checkout } = fixture()
    const dir = join(root, 'Adea (Dev)')
    expect(prepareDevBaseClone({ run, checkout, dir })).toEqual({ ok: true, action: 'created' })
    expectBaseClone(dir, origin)
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(git(checkout, 'rev-parse', 'origin/main'))
    expect(readFileSync(join(dir, 'file.txt'), 'utf8')).toBe('one\n')
    expect(git(checkout, 'worktree', 'list', '--porcelain')).not.toContain('Adea (Dev)')
  }, 30_000)

  test('a clean linked worktree is converted in place and keeps its ignored files', () => {
    const { root, origin, checkout, advance } = fixture()
    // node_modules is ignored by the tracked .gitignore, as in the repository.
    advance('.gitignore', 'node_modules/\n', 'ignore')
    git(checkout, 'fetch', '--quiet', 'origin')
    const dir = join(root, 'Adea (Dev)')
    git(checkout, 'worktree', 'add', '--detach', dir, 'origin/main')
    const head = git(dir, 'rev-parse', 'HEAD')
    mkdirSync(join(dir, 'node_modules'))
    writeFileSync(join(dir, 'node_modules', 'marker'), 'installed\n')
    advance()

    expect(prepareDevBaseClone({ run, checkout, dir })).toEqual({ ok: true, action: 'converted' })
    expectBaseClone(dir, origin)
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head)
    expect(readFileSync(join(dir, 'node_modules', 'marker'), 'utf8')).toBe('installed\n')
    expect(git(checkout, 'worktree', 'list', '--porcelain')).not.toContain('Adea (Dev)')
    expect(existsSync(`${dir}.base-clone`)).toBe(false)

    // From here the usual fast-forward moves it.
    const updated = updateMainWorktree({ run, worktreePath: dir })
    expect(updated.ok).toBe(true)
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(git(dir, 'rev-parse', 'origin/main'))
  }, 30_000)

  test('a linked worktree with local changes is refused and left a worktree', () => {
    const { root, checkout } = fixture()
    const dir = join(root, 'Adea (Dev)')
    git(checkout, 'worktree', 'add', '--detach', dir, 'origin/main')
    writeFileSync(join(dir, 'file.txt'), 'edited\n')
    const result = prepareDevBaseClone({ run, checkout, dir })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('local changes')
    expect(statSync(join(dir, '.git')).isFile()).toBe(true)
    expect(readFileSync(join(dir, 'file.txt'), 'utf8')).toBe('edited\n')
    expect(isWorktreeOf({ run, checkout, dir })).toBe(true)
  }, 30_000)

  test('an existing base clone is kept; a foreign directory is refused', () => {
    const { root, checkout } = fixture()
    const dir = join(root, 'Adea (Dev)')
    expect(prepareDevBaseClone({ run, checkout, dir }).ok).toBe(true)
    expect(prepareDevBaseClone({ run, checkout, dir })).toEqual({ ok: true, action: 'kept' })
    const foreign = join(root, 'elsewhere')
    mkdirSync(foreign)
    const refused = prepareDevBaseClone({ run, checkout, dir: foreign })
    expect(refused.ok).toBe(false)
    expect(existsSync(join(foreign, '.git'))).toBe(false)
  }, 30_000)

  test('the in-app pull moves the base clone', () => {
    const { root, checkout, advance } = fixture()
    const dir = join(root, 'Adea (Dev)')
    expect(prepareDevBaseClone({ run, checkout, dir }).ok).toBe(true)
    advance()
    const result = pullLatestMain({ run, checkout: dir, env: { ADEA_DEV_WORKTREE: '1' } })
    expect(result.ok).toBe(true)
    expect(result.commits).toBe(1)
  }, 30_000)
})
