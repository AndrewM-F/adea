// Real temporary repositories: the update path is only trustworthy if it is verified against git
// itself. Every case here builds its own origin, so a failure names the rule it broke.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { isWorktreeOf, updateMainWorktree } from '../scripts/main-worktree.mjs'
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
  // A tracked lockfile: a plain `bun install` rewrites this one, and the update must not read that
  // as the person's work.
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

  test('a lockfile only the launcher rewrote is restored, not treated as work', () => {
    const { checkout, advance } = fixture()
    writeFileSync(join(checkout, 'bun.lock'), '# rewritten by an install\n')
    advance()
    const result = updateMainWorktree({ run, worktreePath: checkout })
    expect(result.ok).toBe(true)
    expect(readFileSync(join(checkout, 'bun.lock'), 'utf8')).not.toBe('# rewritten by an install\n')
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(git(checkout, 'rev-parse', 'origin/main'))
  }, 30_000)

  test('a lockfile with real edits elsewhere is still refused', () => {
    const { checkout, advance } = fixture()
    writeFileSync(join(checkout, 'bun.lock'), '# rewritten by an install\n')
    writeFileSync(join(checkout, 'file.txt'), 'edited\n')
    const head = git(checkout, 'rev-parse', 'HEAD')
    advance()
    const result = updateMainWorktree({ run, worktreePath: checkout })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('local changes')
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(head)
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

  test('a lockfile the app rewrote does not block the pull', () => {
    const { worktree, advance } = linked()
    writeFileSync(join(worktree, 'bun.lock'), '# rewritten by an install\n')
    advance()
    const result = pullLatestMain({ run, checkout: worktree, env: managed })
    expect(result.ok).toBe(true)
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(git(worktree, 'rev-parse', 'origin/main'))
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
