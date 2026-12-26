// Prepared worktree pool over disposable repositories: a create claims a
// checkout made ahead of time (and the pool refills), any miss or failure
// falls back to the plain `git worktree add`, a stale entry follows the base,
// prepared checkouts never list as worktrees, and unbinding removes them.
import { describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import { createWorktreeService } from '../shell/src/dev-runtime/worktrees/service'
import { runGit } from '../shell/src/dev-runtime/worktrees/git-run'
import {
  createPreparedWorktreePool,
  PREPARED_DIR_NAME,
  PREPARED_LOCK_REASON,
} from '../shell/src/dev-runtime/worktrees/prepared-pool'
import { parseWorktreeList } from '../shell/src/dev-runtime/worktrees/discovery'
import { fixture, git, projectIdA, scope } from './worktree-fixtures'

/** `indexSettleMs` 0 skips the post-fill index refresh, which waits about a second. */
function world(size = 1, indexSettleMs = 0) {
  const f = fixture()
  const service = createWorktreeService({
    dataDir: f.dataDir,
    runtimeNodeId: scope.runtimeNodeId,
    roots: f.roots,
    preparedWorktrees: { size, indexSettleMs },
  })
  const baseDir = join(f.workspace, 'adea-worktrees', 'primary')
  mkdirSync(baseDir, { recursive: true })
  const register = () =>
    service.registerRepo({
      scope,
      projectId: projectIdA,
      absolutePath: f.repoPath,
      bookmarkId: f.bookmarkId,
    })
  return {
    ...f,
    service,
    baseDir,
    register,
    prepared: () => {
      try {
        return readdirSync(join(baseDir, PREPARED_DIR_NAME))
      } catch {
        return []
      }
    },
    listed: () => parseWorktreeList(git(f.repoPath, ['worktree', 'list', '--porcelain']).stdout),
    async done() {
      // Every background git child settles before the folders go.
      await service.preparedIdle()
      f.cleanup()
    },
  }
}

function commit(repo: string, file: string, text: string): string {
  writeFileSync(join(repo, file), text)
  git(repo, ['add', file])
  git(repo, ['commit', '-m', `add ${file}`])
  return git(repo, ['rev-parse', 'HEAD']).stdout.trim()
}

describe('prepared worktree pool', () => {
  test('a create claims the prepared checkout, then the pool refills', async () => {
    // A short settle runs the post-fill index refresh too.
    const w = world(1, 20)
    try {
      const repo = await w.register()
      expect(
        await w.service.prepareWorktrees({ scope, repoId: repo.id, worktreeBaseDir: w.baseDir })
      ).toEqual({ scheduled: true })
      await w.service.preparedIdle()
      const [first] = w.prepared()
      expect(first).toBeDefined()
      const preparedPath = join(w.baseDir, PREPARED_DIR_NAME, first!)
      expect(existsSync(join(preparedPath, 'README.md'))).toBe(true)
      const entry = w.listed().find((item) => item.path.endsWith(first!))
      expect(entry).toMatchObject({ locked: true, lockReason: PREPARED_LOCK_REASON })

      // Asking again is idempotent: still one prepared checkout.
      await w.service.prepareWorktrees({ scope, repoId: repo.id, worktreeBaseDir: w.baseDir })
      await w.service.preparedIdle()
      expect(w.prepared()).toEqual([first!])

      const result = await w.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        branchName: 'adea/claimed',
        worktreeBaseDir: w.baseDir,
        updateBase: false,
      })
      const root = result.worktree.canonicalRoot
      expect(existsSync(preparedPath)).toBe(false)
      expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe('# fixture\n')
      expect(git(root, ['symbolic-ref', 'HEAD']).stdout.trim()).toBe('refs/heads/adea/claimed')
      expect(git(root, ['status', '--porcelain']).stdout).toBe('')
      const claimed = w.listed().find((item) => item.path === root)
      expect(claimed).toMatchObject({ locked: false, branchRef: 'refs/heads/adea/claimed' })
      // No upstream: the branch is made as `git worktree add -b` makes it.
      expect(git(root, ['rev-parse', '--abbrev-ref', '@{upstream}']).code).not.toBe(0)
      expect(result.worktree).toMatchObject({ lifecycle: 'ready', kind: 'managed' })

      await w.service.preparedIdle()
      const refilled = w.prepared()
      expect(refilled).toHaveLength(1)
      expect(refilled[0]).not.toBe(first)
    } finally {
      await w.done()
    }
  })

  test('without a prepared checkout the create runs the plain worktree add', async () => {
    const w = world()
    try {
      const repo = await w.register()
      expect(w.prepared()).toEqual([])
      const result = await w.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        branchName: 'adea/fresh',
        worktreeBaseDir: w.baseDir,
        updateBase: false,
      })
      expect(git(result.worktree.canonicalRoot, ['symbolic-ref', 'HEAD']).stdout.trim()).toBe(
        'refs/heads/adea/fresh'
      )
      // The create still refills for the next one.
      await w.service.preparedIdle()
      expect(w.prepared()).toHaveLength(1)
    } finally {
      await w.done()
    }
  })

  test('the pool is off unless the composition turns it on', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const baseDir = join(f.workspace, 'adea-worktrees', 'primary')
      mkdirSync(baseDir, { recursive: true })
      expect(
        await f.service.prepareWorktrees({ scope, repoId: repo.id, worktreeBaseDir: baseDir })
      ).toEqual({ scheduled: false })
      await f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir: baseDir,
        updateBase: false,
      })
      await f.service.preparedIdle()
      expect(existsSync(join(baseDir, PREPARED_DIR_NAME))).toBe(false)
    } finally {
      f.cleanup()
    }
  })

  test('a checkout prepared at an older base follows the base', async () => {
    const w = world()
    try {
      const repo = await w.register()
      await w.service.prepareWorktrees({ scope, repoId: repo.id, worktreeBaseDir: w.baseDir })
      await w.service.preparedIdle()
      const newer = commit(w.repoPath, 'later.txt', 'later\n')

      // Claimed while stale: reset to the resolved base before the branch is made.
      const result = await w.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        branchName: 'adea/stale',
        worktreeBaseDir: w.baseDir,
        updateBase: false,
      })
      const root = result.worktree.canonicalRoot
      expect(git(root, ['rev-parse', 'HEAD']).stdout.trim()).toBe(newer)
      expect(readFileSync(join(root, 'later.txt'), 'utf8')).toBe('later\n')
      expect(result.worktree.headSha).toBe(newer)
      await w.service.preparedIdle()

      // A refill brings a stale entry along in place.
      const newest = commit(w.repoPath, 'newest.txt', 'newest\n')
      const [entry] = w.prepared()
      await w.service.prepareWorktrees({ scope, repoId: repo.id, worktreeBaseDir: w.baseDir })
      await w.service.preparedIdle()
      expect(w.prepared()).toEqual([entry!])
      const path = join(w.baseDir, PREPARED_DIR_NAME, entry!)
      expect(git(path, ['rev-parse', 'HEAD']).stdout.trim()).toBe(newest)
      expect(existsSync(join(path, 'newest.txt'))).toBe(true)
    } finally {
      await w.done()
    }
  })

  test('prepared checkouts never list as worktrees', async () => {
    const w = world()
    try {
      const repo = await w.register()
      await w.service.prepareWorktrees({ scope, repoId: repo.id, worktreeBaseDir: w.baseDir })
      await w.service.preparedIdle()
      expect(w.prepared()).toHaveLength(1)
      const records = w.service.listWorktrees({ scope })
      expect(records.map((record) => record.kind)).toEqual(['primary'])
      expect(records.some((record) => record.canonicalRoot.includes(PREPARED_DIR_NAME))).toBe(false)
      // A refresh (admin fingerprint moved) adopts nothing either.
      await w.service.refreshRepo({ scope, repoId: repo.id })
      expect(w.service.listWorktrees({ scope }).map((record) => record.kind)).toEqual(['primary'])
    } finally {
      await w.done()
    }
  })

  test('unbinding removes every prepared checkout and leaves user worktrees', async () => {
    const w = world()
    try {
      const repo = await w.register()
      const made = await w.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        branchName: 'adea/kept',
        worktreeBaseDir: w.baseDir,
        updateBase: false,
      })
      await w.service.preparedIdle()
      expect(w.prepared()).toHaveLength(1)
      expect(await w.service.discardPreparedWorktrees(repo)).toBe(1)
      expect(existsSync(join(w.baseDir, PREPARED_DIR_NAME))).toBe(false)
      const listed = w.listed()
      expect(listed.some((item) => item.lockReason === PREPARED_LOCK_REASON)).toBe(false)
      expect(listed.some((item) => item.path === made.worktree.canonicalRoot)).toBe(true)
      expect(existsSync(made.worktree.canonicalRoot)).toBe(true)
    } finally {
      await w.done()
    }
  })

  test('a half-made entry from an earlier run is cleared on refill', async () => {
    const w = world()
    try {
      const repo = await w.register()
      const left = join(w.baseDir, PREPARED_DIR_NAME, 'leftover')
      mkdirSync(join(w.baseDir, PREPARED_DIR_NAME), { recursive: true })
      git(w.repoPath, [
        'worktree',
        'add',
        '--detach',
        '--no-checkout',
        '--lock',
        '--reason',
        PREPARED_LOCK_REASON,
        left,
        'HEAD',
      ])
      await w.service.prepareWorktrees({ scope, repoId: repo.id, worktreeBaseDir: w.baseDir })
      await w.service.preparedIdle()
      expect(existsSync(left)).toBe(false)
      expect(w.prepared()).toHaveLength(1)
      expect(w.listed().filter((item) => item.lockReason === PREPARED_LOCK_REASON)).toHaveLength(1)
    } finally {
      await w.done()
    }
  })

  // #336: a failed or aborted prepare left a LOCKED registration in `.adea-prepared` whose
  // folder was gone; `git worktree prune` skips locked entries, so it stayed for good.
  test('a locked prepared registration whose folder is gone is removed on refill', async () => {
    const w = world()
    try {
      const repo = await w.register()
      const left = join(w.baseDir, PREPARED_DIR_NAME, 'aborted')
      mkdirSync(join(w.baseDir, PREPARED_DIR_NAME), { recursive: true })
      git(w.repoPath, [
        'worktree',
        'add',
        '--detach',
        '--no-checkout',
        '--lock',
        '--reason',
        PREPARED_LOCK_REASON,
        left,
        'HEAD',
      ])
      rmSync(left, { recursive: true, force: true })
      await w.service.prepareWorktrees({ scope, repoId: repo.id, worktreeBaseDir: w.baseDir })
      await w.service.preparedIdle()
      const paths = w.listed().map((item) => item.path)
      expect(paths.some((path) => path.endsWith('aborted'))).toBe(false)
      expect(w.listed().filter((item) => item.lockReason === PREPARED_LOCK_REASON)).toHaveLength(1)
    } finally {
      await w.done()
    }
  })

  // #336: the stale registration went only on the next refill (after the project was clicked);
  // the host now sweeps it on start, without preparing anything.
  test('a stale locked prepared registration is swept on host start without a refill', async () => {
    const w = world()
    try {
      const repo = await w.register()
      const left = join(w.baseDir, PREPARED_DIR_NAME, 'aborted')
      mkdirSync(join(w.baseDir, PREPARED_DIR_NAME), { recursive: true })
      git(w.repoPath, [
        'worktree',
        'add',
        '--detach',
        '--no-checkout',
        '--lock',
        '--reason',
        PREPARED_LOCK_REASON,
        left,
        'HEAD',
      ])
      rmSync(left, { recursive: true, force: true })
      await w.service.sweepPreparedWorktrees(repo)
      expect(w.listed().map((item) => item.path)).toEqual([w.repoPath])
      expect(w.prepared()).toEqual([])
    } finally {
      await w.done()
    }
  })

  test('a fill git refuses to remove leaves no locked registration behind', async () => {
    const w = world()
    try {
      const repo = await w.register()
      const poolRepo = {
        id: repo.id,
        canonicalRoot: repo.canonicalRoot,
        commonDir: join(repo.canonicalRoot, '.git'),
      }
      let refusedRemove = false
      const failing = createPreparedWorktreePool({
        size: 1,
        indexSettleMs: 0,
        runGit: (args, options) => {
          if (args.includes('reset'))
            return Promise.resolve({ stdout: '', stderr: 'aborted', exitCode: 1 })
          if (args.includes('remove') && !refusedRemove) {
            refusedRemove = true
            return Promise.resolve({ stdout: '', stderr: 'busy', exitCode: 1 })
          }
          return runGit(args, options)
        },
      })
      const baseSha = git(w.repoPath, ['rev-parse', 'HEAD']).stdout.trim()
      failing.schedule({ repo: poolRepo, baseDir: w.baseDir, baseSha })
      await failing.idle()
      expect(refusedRemove).toBe(true)
      expect(w.prepared()).toEqual([])
      expect(w.listed().map((item) => item.path)).toEqual([w.repoPath])
    } finally {
      await w.done()
    }
  })

  test('a project moved while a refill waits does not get a folder back at its old place', async () => {
    const w = world()
    try {
      const repo = await w.register()
      const baseDir = join(w.repoPath, '.adea', 'worktrees')
      mkdirSync(baseDir, { recursive: true })
      const errors: unknown[] = []
      const pool = createPreparedWorktreePool({
        size: 1,
        indexSettleMs: 0,
        runGit: async (args, options) => {
          const answer = await runGit(args, options)
          if (args.includes('list')) renameSync(w.repoPath, `${w.repoPath}-moved`)
          return answer
        },
        onError: (_stage, _repoId, error) => errors.push(error),
      })
      const baseSha = git(w.repoPath, ['rev-parse', 'HEAD']).stdout.trim()
      pool.schedule({
        repo: {
          id: repo.id,
          canonicalRoot: repo.canonicalRoot,
          commonDir: join(repo.canonicalRoot, '.git'),
        },
        baseDir,
        baseSha,
      })
      await pool.idle()
      expect(existsSync(w.repoPath)).toBe(false)
      expect(errors).toHaveLength(1)
    } finally {
      await w.done()
    }
  })

  test('a failing post-checkout hook never fails the create, prepared or not', async () => {
    const w = world()
    try {
      const repo = await w.register()
      const hooks = join(w.root, 'hooks')
      mkdirSync(hooks)
      writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      git(w.repoPath, ['config', 'core.hooksPath', hooks])
      const create = (branchName: string) =>
        w.service.createWorktree({
          scope,
          repoId: repo.id,
          projectId: projectIdA,
          baseRef: 'main',
          branchName,
          worktreeBaseDir: w.baseDir,
          prepareNext: false,
        })
      const plain = await create('plain')
      await w.service.prepareWorktrees({ scope, repoId: repo.id, worktreeBaseDir: w.baseDir })
      await w.service.preparedIdle()
      expect(w.prepared()).toHaveLength(1)
      const claimed = await create('claimed')
      expect(w.prepared()).toEqual([])
      for (const [branch, { worktree }] of [
        ['plain', plain],
        ['claimed', claimed],
      ] as const) {
        expect(worktree.lifecycle).toBe('ready')
        expect(git(worktree.canonicalRoot, ['branch', '--show-current']).stdout.trim()).toBe(branch)
        expect(git(worktree.canonicalRoot, ['status', '--porcelain']).stdout).toBe('')
      }
    } finally {
      await w.done()
    }
  })

  test.skipIf(process.platform === 'win32')(
    'a prepared folder that is a link is never filled or cleared through',
    async () => {
      const w = world()
      try {
        // A folder elsewhere holding a checkout whose git folder is gone.
        const elsewhere = join(w.root, 'elsewhere')
        const kept = join(elsewhere, 'kept')
        mkdirSync(kept, { recursive: true })
        writeFileSync(join(kept, '.git'), `gitdir: ${join(w.root, 'gone')}\n`)
        writeFileSync(join(kept, 'work.txt'), 'work\n')
        symlinkSync(elsewhere, join(w.baseDir, PREPARED_DIR_NAME))
        const repo = await w.register()
        await w.service.prepareWorktrees({ scope, repoId: repo.id, worktreeBaseDir: w.baseDir })
        await w.service.preparedIdle()
        expect(readdirSync(elsewhere)).toEqual(['kept'])
        expect(readFileSync(join(kept, 'work.txt'), 'utf8')).toBe('work\n')
        // A create still works, without the pool.
        const created = await w.service.createWorktree({
          scope,
          repoId: repo.id,
          projectId: projectIdA,
          baseRef: 'main',
          worktreeBaseDir: w.baseDir,
        })
        expect(created.worktree.lifecycle).toBe('ready')
      } finally {
        await w.done()
      }
    }
  )

  test('a claim that fails part way leaves nothing behind and reports a miss', async () => {
    const w = world()
    try {
      const repo = await w.register()
      const poolRepo = {
        id: repo.id,
        canonicalRoot: repo.canonicalRoot,
        commonDir: join(repo.canonicalRoot, '.git'),
      }
      const failing = createPreparedWorktreePool({
        size: 1,
        indexSettleMs: 0,
        runGit: (args, options) =>
          args.includes('checkout')
            ? Promise.resolve({ stdout: '', stderr: 'refused', exitCode: 1 })
            : runGit(args, options),
      })
      const baseSha = git(w.repoPath, ['rev-parse', 'HEAD']).stdout.trim()
      failing.schedule({ repo: poolRepo, baseDir: w.baseDir, baseSha })
      await failing.idle()
      expect(w.prepared()).toHaveLength(1)
      const target = join(w.baseDir, 'target')
      // The person's own worktree, moved or on a drive that is not mounted.
      const away = join(w.root, 'away')
      git(w.repoPath, ['worktree', 'add', '-q', '--detach', away])
      renameSync(away, join(w.root, 'elsewhere'))
      expect(
        await failing.claim({
          repo: poolRepo,
          baseDir: w.baseDir,
          worktreePath: target,
          branchName: 'adea/never',
          baseSha,
        })
      ).toBe(false)
      expect(existsSync(target)).toBe(false)
      expect(w.prepared()).toEqual([])
      expect(w.listed().map((item) => item.path)).toEqual([w.repoPath, away])
      expect(git(w.repoPath, ['rev-parse', '--verify', '--quiet', 'adea/never']).code).not.toBe(0)

      // The service then makes the same worktree the plain way.
      const result = await w.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        branchName: 'adea/never',
        destinationName: 'target',
        worktreeBaseDir: w.baseDir,
        updateBase: false,
      })
      expect(result.worktree.canonicalRoot).toBe(target)
    } finally {
      await w.done()
    }
  })
})
