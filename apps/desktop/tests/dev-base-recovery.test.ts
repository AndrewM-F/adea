// The developer app's checkout as a base clone, against real temporary repositories: what a launch
// does with stray edits, local commits and checked-out branches is only trustworthy if git itself
// agrees.
import { describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  READ_ONLY_MESSAGE,
  isDevBaseClone,
  prepareDevBaseClone,
  protectDevBaseClone,
  refreshDevBaseClone,
  strayStamp,
  trustDevBaseMise,
} from '../scripts/main-worktree.ts'

// Isolated from this machine's git configuration (global hooks, signing, identity), so the stash
// also exercises the launcher's identity fallback.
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
const identity = ['-c', 'user.name=T', '-c', 'user.email=t@example.com']
const commit = (cwd: string, file: string, body: string, message: string) => {
  mkdirSync(join(cwd, file, '..'), { recursive: true })
  writeFileSync(join(cwd, file), body)
  git(cwd, 'add', '--', file)
  git(cwd, ...identity, 'commit', '-q', '-m', message)
  return git(cwd, 'rev-parse', 'HEAD')
}

/** A bare origin, a developer checkout, and its isolated base clone. */
function fixture(name = 'Adea (Dev)') {
  const root = mkdtempSync(join(tmpdir(), 'adea-base-'))
  const origin = join(root, 'origin.git')
  git(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin)
  const seed = join(root, 'seed')
  git(root, 'clone', '--quiet', origin, seed)
  git(seed, 'checkout', '--quiet', '-B', 'main')
  commit(seed, 'file.txt', 'one\n', 'one')
  commit(seed, '.gitignore', 'build/\n', 'ignore')
  git(seed, 'push', '--quiet', 'origin', 'main')
  const clone = join(root, 'adea')
  git(root, 'clone', '--quiet', origin, clone)
  const worktree = join(root, name)
  expect(prepareDevBaseClone({ run, checkout: clone, dir: worktree })).toEqual({
    ok: true,
    action: 'created',
  })
  const strayDir = join(root, 'data', 'stray-edits')
  const advance = (file = 'file.txt', body = 'two\n', message = 'two') => {
    commit(seed, file, body, message)
    git(seed, 'push', '--quiet', 'origin', 'main')
  }
  return { root, origin, clone, worktree, strayDir, advance }
}

const STAMP = '20261220T051600000Z'

describe('base clone guard', () => {
  test('the launcher can use its marked clone at a custom path', () => {
    const { worktree } = fixture('custom-path')
    expect(isDevBaseClone({ run, dir: worktree })).toBe(true)
    expect(statSync(join(worktree, '.git')).isDirectory()).toBe(true)
  }, 30_000)

  test("a developer's primary clone never qualifies by name alone", () => {
    const { root, origin, clone } = fixture('isolated')
    expect(isDevBaseClone({ run, dir: clone })).toBe(false)
    const named = join(root, 'Adea (Dev)')
    git(root, 'clone', '--quiet', origin, named)
    const head = git(named, 'rev-parse', 'HEAD')
    writeFileSync(join(named, 'file.txt'), 'do not touch')
    expect(
      refreshDevBaseClone({ run, worktreePath: named, strayDir: join(root, 'stray') }).ok
    ).toBe(false)
    expect(git(named, 'rev-parse', 'HEAD')).toBe(head)
    expect(readFileSync(join(named, 'file.txt'), 'utf8')).toBe('do not touch')
  }, 30_000)

  test('a dirty old linked worktree is not stashed or detached by recovery', () => {
    const { root, clone, strayDir } = fixture()
    const linked = join(root, 'old-worktree')
    git(clone, 'worktree', 'add', '--detach', linked, 'origin/main')
    writeFileSync(join(linked, 'file.txt'), 'legacy edit')
    expect(prepareDevBaseClone({ run, checkout: clone, dir: linked }).ok).toBe(false)
    expect(refreshDevBaseClone({ run, worktreePath: linked, strayDir }).ok).toBe(false)
    expect(readFileSync(join(linked, 'file.txt'), 'utf8')).toBe('legacy edit')
    expect(git(clone, 'stash', 'list')).toBe('')
  }, 30_000)
})

describe('base clone refresh (launcher path)', () => {
  test('a clean checkout fast-forwards and sets nothing aside', () => {
    const { worktree, strayDir, advance } = fixture()
    advance()
    const result = refreshDevBaseClone({ run, worktreePath: worktree, strayDir, stamp: STAMP })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.commits).toBe(1)
    expect(result.stray).toBeUndefined()
    expect(result.backup).toBeUndefined()
    expect(result.diverged).toBeUndefined()
    expect(existsSync(strayDir)).toBe(false)
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(git(worktree, 'rev-parse', 'origin/main'))
  }, 30_000)

  test('stray edits are saved as a patch, stashed, and the launch continues', () => {
    const { worktree, strayDir, advance } = fixture()
    writeFileSync(join(worktree, 'file.txt'), 'edited\n')
    writeFileSync(join(worktree, 'new.txt'), 'untracked\n')
    writeFileSync(join(worktree, 'blob.bin'), Buffer.from([0, 255, 1, 254]))
    writeFileSync(join(worktree, 'staged.txt'), 'staged\n')
    git(worktree, 'add', '--', 'staged.txt')
    // Gitignored build output is not a stray edit and stays where it is.
    mkdirSync(join(worktree, 'build'))
    writeFileSync(join(worktree, 'build', 'out.js'), 'built\n')
    advance()

    const result = refreshDevBaseClone({ run, worktreePath: worktree, strayDir, stamp: STAMP })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.stray?.patch).toMatch(/\/20261220T051600000Z-[^/]+\/changes\.patch$/)
    expect(statSync(join(result.stray!.patch, '..')).mode & 0o077).toBe(0)
    expect(result.stray?.count).toBe(4)
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(git(worktree, 'rev-parse', 'origin/main'))
    expect(git(worktree, 'status', '--porcelain')).toBe('')
    expect(readFileSync(join(worktree, 'build', 'out.js'), 'utf8')).toBe('built\n')

    const files = readFileSync(result.stray?.files ?? '', 'utf8')
    for (const name of ['file.txt', 'new.txt', 'blob.bin', 'staged.txt'])
      expect(files).toContain(name)
    expect(files).not.toContain('build/')
    expect(git(worktree, 'stash', 'list')).toContain(`adea-dev stray edits ${STAMP}`)

    // The patch alone brings every edit back onto the commit it was made against.
    const restored = join(worktree, '..', 'restored')
    git(worktree, 'worktree', 'add', '--quiet', '--detach', restored, result.from)
    git(restored, 'apply', '--index', result.stray?.patch ?? '')
    expect(readFileSync(join(restored, 'file.txt'), 'utf8')).toBe('edited\n')
    expect(readFileSync(join(restored, 'new.txt'), 'utf8')).toBe('untracked\n')
    expect(readFileSync(join(restored, 'staged.txt'), 'utf8')).toBe('staged\n')
    expect([...readFileSync(join(restored, 'blob.bin'))]).toEqual([0, 255, 1, 254])
  }, 30_000)

  test('the stash holds the same edits', () => {
    const { worktree, strayDir } = fixture()
    writeFileSync(join(worktree, 'file.txt'), 'edited\n')
    writeFileSync(join(worktree, 'new.txt'), 'untracked\n')
    const result = refreshDevBaseClone({ run, worktreePath: worktree, strayDir, stamp: STAMP })
    expect(result.ok).toBe(true)
    git(worktree, 'stash', 'pop', '--quiet')
    expect(readFileSync(join(worktree, 'file.txt'), 'utf8')).toBe('edited\n')
    expect(readFileSync(join(worktree, 'new.txt'), 'utf8')).toBe('untracked\n')
  }, 30_000)

  test('a detached local commit is kept under a backup ref, then the checkout resets', () => {
    const { worktree, strayDir, advance } = fixture()
    const local = commit(worktree, 'local.txt', 'mine\n', 'local work')
    advance()
    const result = refreshDevBaseClone({ run, worktreePath: worktree, strayDir, stamp: STAMP })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.diverged).toBe(true)
    expect(result.backup).toBe(`refs/adea-dev/backup/${STAMP}`)
    expect(git(worktree, 'rev-parse', `refs/adea-dev/backup/${STAMP}`)).toBe(local)
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(git(worktree, 'rev-parse', 'origin/main'))
    expect(existsSync(join(worktree, 'local.txt'))).toBe(false)
  }, 30_000)

  test('a diverged checkout with edits keeps both the commit and the edits', () => {
    const { worktree, strayDir, advance } = fixture()
    const local = commit(worktree, 'local.txt', 'mine\n', 'local work')
    writeFileSync(join(worktree, 'local.txt'), 'more\n')
    advance('other.txt', 'theirs\n', 'theirs')
    const result = refreshDevBaseClone({ run, worktreePath: worktree, strayDir, stamp: STAMP })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.stray).toBeDefined()
    expect(git(worktree, 'rev-parse', `refs/adea-dev/backup/${STAMP}`)).toBe(local)
    expect(readFileSync(result.stray?.patch ?? '', 'utf8')).toContain('+more')
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(git(worktree, 'rev-parse', 'origin/main'))
  }, 30_000)

  test("another agent's branch is left untouched: detached, not reset, no backup ref", () => {
    // The real case: an agent switched the checkout to its own branch, committed and pushed.
    const { worktree, strayDir, advance } = fixture()
    git(worktree, 'switch', '--quiet', '-c', 'fix/protected-browser-qualification')
    const theirs = commit(worktree, 'local.txt', 'mine\n', 'their work')
    git(worktree, 'push', '--quiet', 'origin', 'fix/protected-browser-qualification')
    advance()
    const result = refreshDevBaseClone({ run, worktreePath: worktree, strayDir, stamp: STAMP })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.branchLeft).toBe('fix/protected-browser-qualification')
    // The branch, local and remote, still points at its own commit.
    expect(git(worktree, 'rev-parse', 'refs/heads/fix/protected-browser-qualification')).toBe(
      theirs
    )
    expect(
      git(worktree, 'ls-remote', 'origin', 'refs/heads/fix/protected-browser-qualification')
    ).toContain(theirs)
    // The branch already holds the commit, so no backup ref is made.
    expect(result.backup).toBeUndefined()
    expect(git(worktree, 'for-each-ref', 'refs/adea-dev')).toBe('')
    // The checkout is detached at origin/main from now on.
    expect(run('git', ['symbolic-ref', '-q', 'HEAD'], worktree).status).not.toBe(0)
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(git(worktree, 'rev-parse', 'origin/main'))
  }, 30_000)

  test('a branch behind main is left where it is while the checkout moves on', () => {
    const { worktree, strayDir, advance } = fixture()
    git(worktree, 'switch', '--quiet', '-c', 'parked')
    const parked = git(worktree, 'rev-parse', 'HEAD')
    advance()
    const result = refreshDevBaseClone({ run, worktreePath: worktree, strayDir, stamp: STAMP })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.branchLeft).toBe('parked')
    expect(git(worktree, 'rev-parse', 'refs/heads/parked')).toBe(parked)
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(git(worktree, 'rev-parse', 'origin/main'))
  }, 30_000)

  test('a failed fetch stops the launch without moving or stashing edits', () => {
    const { worktree, strayDir } = fixture()
    writeFileSync(join(worktree, 'file.txt'), 'edited\n')
    const result = refreshDevBaseClone({
      run,
      worktreePath: worktree,
      strayDir,
      stamp: STAMP,
      remote: 'nowhere',
    })
    expect(result.ok).toBe(false)
    expect(existsSync(strayDir)).toBe(false)
    expect(git(worktree, 'stash', 'list')).toBe('')
    expect(readFileSync(join(worktree, 'file.txt'), 'utf8')).toBe('edited\n')
  }, 30_000)

  test('refuses to overwrite ignored output that upstream now tracks', () => {
    const { worktree, strayDir, advance } = fixture()
    mkdirSync(join(worktree, 'build'))
    writeFileSync(join(worktree, 'build', 'out.js'), 'local build')
    advance('.gitignore', '', 'unignore build')
    advance('build/out.js', 'tracked upstream', 'track build')
    const before = git(worktree, 'rev-parse', 'HEAD')
    expect(refreshDevBaseClone({ run, worktreePath: worktree, strayDir }).ok).toBe(false)
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(before)
    expect(readFileSync(join(worktree, 'build', 'out.js'), 'utf8')).toBe('local build')
  }, 30_000)

  test('stamps are valid ref names', () => {
    const stamp = strayStamp(new Date('2026-12-20T05:16:00.123Z'))
    expect(stamp).toBe('20261220T051600123Z')
    const { worktree } = fixture()
    const checked = run('git', ['check-ref-format', `refs/adea-dev/backup/${stamp}`], worktree)
    expect(checked.status).toBe(0)
  }, 30_000)
})

describe('base clone protection', () => {
  test('commits and pushes in the base clone are refused, the developer clone still commits', () => {
    const { clone, worktree } = fixture()
    expect(protectDevBaseClone({ run, worktreePath: worktree }).ok).toBe(true)

    writeFileSync(join(worktree, 'file.txt'), 'edited\n')
    git(worktree, 'add', '--', 'file.txt')
    const refused = run('git', [...identity, 'commit', '-q', '-m', 'oops'], worktree)
    expect(refused.status).not.toBe(0)
    expect(refused.output).toContain(READ_ONLY_MESSAGE)
    const pushed = run('git', ['push', 'origin', 'HEAD:refs/heads/oops'], worktree)
    expect(pushed.status).not.toBe(0)
    expect(pushed.output).toContain(READ_ONLY_MESSAGE)

    // The hooks are this worktree's alone.
    expect(run('git', ['config', 'core.hooksPath'], clone).output.trim()).toBe('')
    commit(clone, 'file.txt', 'fine\n', 'normal work')

    // Installing again is harmless.
    expect(protectDevBaseClone({ run, worktreePath: worktree }).ok).toBe(true)
  }, 30_000)

  test('a primary clone gets no hooks', () => {
    const { clone } = fixture()
    expect(protectDevBaseClone({ run, worktreePath: clone }).ok).toBe(false)
    expect(run('git', ['config', 'core.hooksPath'], clone).output.trim()).toBe('')
  }, 30_000)
})

describe('the base clone’s mise config (Dec 20 omarchy run)', () => {
  type Call = Readonly<{ command: string; args: readonly string[]; cwd: string }>
  const recording = (status: number | null, output = '') => {
    const calls: Call[] = []
    return {
      calls,
      run: (command: string, args: readonly string[], cwd: string) => {
        calls.push({ command, args, cwd })
        return { status, output }
      },
    }
  }

  test('trusts the clone’s own .mise.toml, and only that file, on every launch', () => {
    const clone = mkdtempSync(join(tmpdir(), 'adea-mise-'))
    writeFileSync(join(clone, '.mise.toml'), '[tools]\nbun = "1.4.5"\n')
    for (let launch = 0; launch < 2; launch += 1) {
      const { calls, run: fake } = recording(0)
      expect(trustDevBaseMise({ run: fake, worktreePath: clone })).toEqual({
        ok: true,
        trusted: true,
      })
      expect(calls).toEqual([
        { command: 'mise', args: ['trust', join(clone, '.mise.toml')], cwd: clone },
      ])
    }
  })

  test('needs nothing without the file or without mise', () => {
    const clone = mkdtempSync(join(tmpdir(), 'adea-mise-'))
    const none = recording(0)
    expect(trustDevBaseMise({ run: none.run, worktreePath: clone })).toEqual({
      ok: true,
      trusted: false,
    })
    expect(none.calls).toEqual([])
    // No mise on PATH: the spawn never started, so it has no status.
    const missing = recording(null)
    expect(trustDevBaseMise({ run: missing.run, worktreePath: clone, exists: () => true })).toEqual(
      { ok: true, trusted: false }
    )
  })

  test('a refused trust stops the launch with the command to run', () => {
    const clone = mkdtempSync(join(tmpdir(), 'adea-mise-'))
    const refused = recording(1, 'mise ERROR permission denied\n')
    const result = trustDevBaseMise({ run: refused.run, worktreePath: clone, exists: () => true })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.message).toContain('permission denied')
      expect(result.message).toContain(`mise trust ${join(clone, '.mise.toml')}`)
    }
  })

  test('with a real mise, a fast-forwarded config is trusted so bun runs there', () => {
    const mise = Bun.which('mise')
    if (!mise) return
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'adea-mise-probe-')))
    try {
      const home = join(scratch, 'home')
      const clone = join(scratch, 'clone')
      mkdirSync(home)
      mkdirSync(clone)
      writeFileSync(join(clone, '.mise.toml'), '[env]\nADEA_MISE_PROBE = "1"\n')
      const isolated = {
        // CI trust paths and global config must never pre-trust this synthetic checkout.
        HOME: home,
        PATH: process.env.PATH,
        MISE_PARANOID: '1',
        MISE_YES: '0',
        MISE_DATA_DIR: join(home, 'data'),
        MISE_STATE_DIR: join(home, 'state'),
        MISE_CONFIG_DIR: join(home, 'config'),
        MISE_CACHE_DIR: join(home, 'cache'),
        MISE_GLOBAL_CONFIG_FILE: join(home, 'config', 'config.toml'),
        MISE_SYSTEM_CONFIG_FILE: join(home, 'system', 'config.toml'),
        // mise also reads mise/config.toml from every directory up to the root, and a CI image can
        // keep one at /mise/config.toml. Stop that walk at the scratch folder.
        MISE_CEILING_PATHS: scratch,
      }
      const runMise = (args: readonly string[], cwd: string) => {
        // Use one binary for trust and evaluation; do not resolve it again on the child PATH.
        const result = Bun.spawnSync([mise, ...args], {
          cwd,
          env: isolated,
          stdout: 'pipe',
          stderr: 'pipe',
        })
        return {
          status: result.exitCode,
          stdout: result.stdout.toString(),
          stderr: result.stderr.toString(),
        }
      }
      // Pin output syntax instead of inferring a developer or CI runner shell.
      const probe = () => runMise(['env', '--shell', 'bash'], clone)
      const before = probe()
      expect(before.status).not.toBe(0)
      expect(before.stderr).toContain('not trusted')
      expect(before.stdout).not.toContain('export ADEA_MISE_PROBE=')
      expect(
        trustDevBaseMise({
          run: (_command, args, cwd) => {
            const { status, stderr } = runMise(args, cwd)
            return { status, output: stderr }
          },
          worktreePath: clone,
        })
      ).toEqual({ ok: true, trusted: true })
      const after = probe()
      // The subprocess only sees test-owned config; do not print its environment output.
      expect(after.status, `mise env after explicit trust: ${after.stderr.trim()}`).toBe(0)
      expect(after.stdout).toContain('export ADEA_MISE_PROBE=1')
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})
