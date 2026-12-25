// What decides whether a worktree may be removed, at the edges: work the person's git settings hide
// and commits made after the plan keep it; commits and submodules that are safe elsewhere do not
// hold it back. Over real repositories and the real worktree service.
import { describe, expect, test } from 'bun:test'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { createWorktreeSessionEnvironment } from '../shell/src/dev-runtime/execution/worktree-session-environment'
import { runGit } from '../shell/src/dev-runtime/worktrees/git-run'
import { fixture, git, initRepo, projectIdA, scope } from './worktree-fixtures'

const REMOVE = ['quarantine_worktree', 'unregister_worktree', 'delete_quarantine'] as const

async function world(prepare?: (repoPath: string, root: string) => void) {
  const f = fixture()
  prepare?.(f.repoPath, f.root)
  const repo = await f.registerRepo()
  const add = async () => {
    const { worktree } = await f.service.createWorktree({
      scope,
      repoId: repo.id,
      projectId: projectIdA,
      baseRef: 'main',
      worktreeBaseDir: f.workspace,
    })
    for (const entry of f.service.leases.list(worktree.id))
      f.service.leases.release({ scope, worktreeId: worktree.id, leaseId: entry.lease.id })
    return worktree
  }
  const worktree = await add()
  const plan = (workSaved = false) =>
    f.service.planCleanup({
      scope,
      worktreeId: worktree.id,
      expectedGeneration: f.service.getWorktree(scope, worktree.id).generation,
      selectedSteps: [...REMOVE],
      ...(workSaved ? { workSaved: true } : {}),
    })
  const session = {
    id: 'ses-1',
    worktreeId: worktree.id,
    executionMode: 'worktree' as const,
    archived: true,
  }
  const environment = createWorktreeSessionEnvironment({
    scope,
    worktrees: f.service,
    sessions: () => [session],
    handoffDir: join(f.dataDir, 'handoff'),
    git: (args, cwd) => runGit(args, { cwd }),
  })
  return {
    f,
    repo,
    add,
    worktree,
    root: worktree.canonicalRoot,
    plan,
    session,
    environment,
  }
}

/** Adds a submodule at `sub` to the repository and commits it. */
function withSubmodule(repoPath: string, root: string): void {
  const library = initRepo(join(root, 'library'))
  git(repoPath, ['-c', 'protocol.file.allow=always', 'submodule', 'add', library, 'sub'])
  git(repoPath, ['commit', '-qam', 'add the submodule'])
}

const checkoutSubmodule = (root: string) =>
  git(root, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'])

const codes = (plan: { blockers: ReadonlyArray<{ code: string }> }) =>
  plan.blockers.map((blocker) => blocker.code)

describe('a worktree whose state git cannot or would not report', () => {
  test('submodule edits count when the git settings ignore them', async () => {
    const { f, root, plan } = await world((repoPath, dir) => {
      withSubmodule(repoPath, dir)
      git(repoPath, ['config', 'submodule.sub.ignore', 'all'])
    })
    try {
      checkoutSubmodule(root)
      writeFileSync(join(root, 'sub', 'README.md'), 'edited in the submodule\n')
      expect((await plan()).facts.dirty).toBe(true)
    } finally {
      f.cleanup()
    }
  })
})

describe('commits no branch holds', () => {
  test('a detached HEAD whose commit a branch holds is removable', async () => {
    const { f, root, plan } = await world()
    try {
      git(root, ['checkout', '-q', '--detach'])
      expect(codes(await plan(true))).toEqual([])
    } finally {
      f.cleanup()
    }
  })
})

describe('a worktree cleaned up with its branch', () => {
  const push = (repoPath: string, dir: string) => {
    const remote = initRepo(join(dir, 'remote.git'), { bare: true })
    // Not named origin: push state is the branch's own upstream.
    git(repoPath, ['remote', 'add', 'upstream', remote])
    git(repoPath, ['push', '-q', '-u', 'upstream', 'main'])
  }
  const commit = (root: string) => git(root, ['commit', '-q', '--allow-empty', '-m', 'work'])
  const planAll = (f: Awaited<ReturnType<typeof world>>['f'], worktreeId: string) =>
    f.service.planCleanup({
      scope,
      worktreeId,
      expectedGeneration: 1,
      selectedSteps: [...REMOVE, 'delete_branch'],
    })

  test('is kept when a commit landed, pushed or not, after the plan was shown', async () => {
    const { f, root, worktree } = await world(push)
    try {
      git(root, ['push', '-q', '-u', 'upstream', 'HEAD'])
      const plan = await planAll(f, worktree.id)
      commit(root)
      git(root, ['push', '-q', 'upstream', 'HEAD'])
      await expect(
        f.service.commitCleanup({ scope, plan, digest: plan.digest })
      ).rejects.toMatchObject({ code: 'plan_stale' })
      expect(existsSync(root)).toBe(true)
      commit(root)
      expect(codes(await planAll(f, worktree.id))).toContain('unpushed')
    } finally {
      f.cleanup()
    }
  })
})

describe('a worktree deleted with its session keeps what it held', () => {
  test('an untouched submodule, pinned to a commit on no branch, does not stop the delete', async () => {
    const { f, root, environment, session } = await world((repoPath, dir) => {
      withSubmodule(repoPath, dir)
      const library = join(dir, 'library')
      const sub = join(repoPath, 'sub')
      git(library, ['checkout', '-q', '--detach'])
      git(library, ['commit', '-q', '--allow-empty', '-m', 'off every branch'])
      git(sub, ['-c', 'protocol.file.allow=always', 'fetch', '-q', 'origin', 'HEAD'])
      git(sub, ['checkout', '-q', 'FETCH_HEAD'])
      git(repoPath, ['commit', '-qam', 'pin'])
    })
    try {
      // The worktree's own clone fetched just the pinned commit, as a shallow update does.
      expect(checkoutSubmodule(root).code).toBe(0)
      expect(git(join(root, 'sub'), ['branch', '-r', '--contains', 'HEAD']).stdout).toBe('')
      await environment.remove(session)
      expect(existsSync(root)).toBe(false)
    } finally {
      f.cleanup()
    }
  })
})

describe('another worktree of the repository whose folder is away', () => {
  test('a worktree removed with git outside the app is marked for recovery', async () => {
    const { f, repo, add, worktree } = await world()
    try {
      const other = await add()
      await f.service.refreshRepo({ scope, repoId: repo.id })
      rmSync(other.canonicalRoot, { recursive: true })
      git(repo.canonicalRoot, ['worktree', 'remove', worktree.canonicalRoot])
      // One folder gone without git being told must not hide the other from the scan.
      await f.service.refreshRepo({ scope, repoId: repo.id })
      expect(f.service.getWorktree(scope, worktree.id).lifecycle).toBe('recovery_required')
    } finally {
      f.cleanup()
    }
  })
})
