// A worktree whose folder is away for now (an unplugged drive, a folder moved by hand) keeps its
// git registration, and with it its branch checkout and staged work, whatever ADEA does with the
// repository's other worktrees. `git worktree prune` would drop it.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ChannelAuthority, DevCommand } from '../shell/src/dev-runtime/authority'
import { registerTaskFolderRuntime } from '../shell/src/dev-runtime/task-folders/register'
import {
  createPreparedWorktreePool,
  PREPARED_DIR_NAME,
  PREPARED_LOCK_REASON,
} from '../shell/src/dev-runtime/worktrees/prepared-pool'
import { fixture, git, initRepo, projectIdA, scope } from './worktree-fixtures'

function scratch() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'adea-neighbours-')))
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) }
}

/** Adds a worktree with staged work and takes its folder away; `back` returns it. */
function awayWorktree(repoPath: string, dir: string) {
  const path = join(dir, 'neighbour')
  const away = join(dir, 'unplugged')
  git(repoPath, ['worktree', 'add', '-q', '-b', 'neighbour', path])
  writeFileSync(join(path, 'staged.txt'), 'staged work\n')
  git(path, ['add', 'staged.txt'])
  renameSync(path, away)
  return () => {
    renameSync(away, path)
    return git(path, ['diff', '--cached', '--name-only']).stdout
  }
}

describe('a worktree whose folder is away keeps its registration', () => {
  test('through a prepared checkout that could not be claimed', async () => {
    const { dir, done } = scratch()
    try {
      const repoPath = initRepo(join(dir, 'repo'))
      const baseSha = git(repoPath, ['rev-parse', 'HEAD']).stdout.trim()
      const baseDir = join(dir, 'worktrees')
      const repo = { id: 'repo-1', canonicalRoot: repoPath, commonDir: join(repoPath, '.git') }
      const pool = createPreparedWorktreePool({ size: 1, indexSettleMs: 0 })
      pool.schedule({ repo, baseDir, baseSha })
      await pool.idle()
      const back = awayWorktree(repoPath, dir)
      // The branch is taken, so the claim fails after the checkout was moved into place.
      git(repoPath, ['branch', 'taken'])
      const worktreePath = join(baseDir, 'target')
      expect(await pool.claim({ repo, baseDir, worktreePath, branchName: 'taken', baseSha })).toBe(
        false
      )
      expect(git(repoPath, ['worktree', 'list']).stdout).not.toContain(baseDir)
      expect(back()).toBe('staged.txt\n')
    } finally {
      done()
    }
  })

  test('through the removal of a task folder that held a prepared checkout', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const run = new Map<string, (command: DevCommand) => Promise<unknown>>()
      registerTaskFolderRuntime({
        authority: {
          registerCommandProvider: (
            operation: string,
            handler: (command: DevCommand) => Promise<unknown>
          ) => run.set(operation, handler),
        } as unknown as ChannelAuthority,
        scope,
        dataDir: f.dataDir,
        worktrees: f.service,
        home: f.workspace,
      })
      const call = <T>(operation: string, body: unknown) =>
        run.get(operation)!({ operation, body } as unknown as DevCommand) as Promise<T>
      const request = {
        projectId: projectIdA,
        taskName: 'Fix the login',
        members: [{ repoId: repo.id, baseRef: 'main' }],
      }
      const plan = await call<{ digest: string }>('dev.taskFolder.plan', request)
      const folder = await call<{ id: string; version: number; root: string }>(
        'dev.taskFolder.create',
        { ...request, planDigest: plan.digest }
      )
      const prepared = join(folder.root, PREPARED_DIR_NAME, 'aabbccddeeff')
      mkdirSync(join(folder.root, PREPARED_DIR_NAME), { recursive: true })
      git(f.repoPath, [
        'worktree',
        'add',
        '-q',
        '--detach',
        '--lock',
        '--reason',
        PREPARED_LOCK_REASON,
        prepared,
      ])
      const back = awayWorktree(f.repoPath, f.root)
      const preview = await call<{ digest: string; blocked: boolean }>(
        'dev.taskFolder.removePreview',
        { taskFolderId: folder.id, expectedVersion: folder.version }
      )
      expect(preview.blocked).toBe(false)
      expect(
        await call('dev.taskFolder.remove', {
          taskFolderId: folder.id,
          planDigest: preview.digest,
        })
      ).toMatchObject({ state: 'removed' })
      expect(git(f.repoPath, ['worktree', 'list']).stdout).not.toContain(folder.root)
      expect(back()).toBe('staged.txt\n')
    } finally {
      f.cleanup()
    }
  })
})
