// Git facts the worktree cleanup preflight observes: porcelain classification
// (only unmerged pairs are conflicts), the no-upstream unpushed count (argv
// split, unknown on failure), and the checkout repository's common dir for
// the post-prune registration check.
import { describe, expect, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { parsePorcelainStatus, repoCommonDirFor } from '../shell/src/dev-runtime/worktrees/service'
import {
  createCleanupWorktreeFacts,
  type CleanupWorktreeFactsInput,
} from '../shell/src/dev-runtime/resources/cleanup-facts'
import { gitRevParse } from '../shell/src/dev-runtime/worktrees/git-run'
import { computeCleanupBlockers } from '../shell/src/dev-runtime/worktrees/cleanup-plan'
import { git, projectIdA, scope, fixture } from './worktree-fixtures'

describe('porcelain status classification', () => {
  test('every unmerged pair is a conflict', () => {
    for (const pair of ['UU', 'AA', 'DD', 'AU', 'UA', 'DU', 'UD']) {
      expect(parsePorcelainStatus(`${pair} file.txt\n`)).toEqual({
        conflicted: true,
        dirty: false,
        untracked: false,
      })
    }
  })

  test('staged adds, deletes, and other changes are dirty, not conflicted', () => {
    for (const line of [
      'A  added.txt',
      'D  gone.txt',
      'AM both.txt',
      ' M edited.txt',
      'R  a -> b',
    ]) {
      expect(parsePorcelainStatus(`${line}\n`)).toEqual({
        conflicted: false,
        dirty: true,
        untracked: false,
      })
    }
  })

  test('untracked entries are untracked only; empty output is clean', () => {
    expect(parsePorcelainStatus('?? new.txt\n')).toEqual({
      conflicted: false,
      dirty: false,
      untracked: true,
    })
    expect(parsePorcelainStatus('')).toEqual({ conflicted: false, dirty: false, untracked: false })
  })
})

describe('repository common dir', () => {
  test('a bare managed repository is its own common dir; a checkout uses .git', () => {
    expect(repoCommonDirFor({ canonicalRoot: '/r/bare', layout: 'bare_managed' })).toBe('/r/bare')
    expect(repoCommonDirFor({ canonicalRoot: '/r/checkout' })).toBe('/r/checkout/.git')
  })
})

async function createdWorktree(f: ReturnType<typeof fixture>) {
  const repo = await f.registerRepo()
  const created = await f.service.createWorktree({
    scope,
    repoId: repo.id,
    projectId: projectIdA,
    baseRef: 'main',
    worktreeBaseDir: f.workspace,
  })
  const worktree = created.worktree
  const lease = f.service.leases.list(worktree.id)[0]!
  f.service.leases.release({ scope, worktreeId: worktree.id, leaseId: lease.lease.id })
  return worktree
}

describe('cleanup working tree status', () => {
  const blockersOf = async (
    f: ReturnType<typeof fixture>,
    worktree: Awaited<ReturnType<typeof createdWorktree>>
  ) =>
    (
      await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: ['quarantine_worktree'],
      })
    ).blockers.map((blocker) => blocker.detail)

  test('untracked files block even when the git settings hide them from status', async () => {
    const f = fixture()
    try {
      const worktree = await createdWorktree(f)
      git(f.repoPath, ['config', 'status.showUntrackedFiles', 'no'])
      expect(await blockersOf(f, worktree)).not.toContain('working tree has untracked files')
      writeFileSync(join(worktree.canonicalRoot, 'new.txt'), 'work\n')
      expect(await blockersOf(f, worktree)).toContain('working tree has untracked files')
    } finally {
      f.cleanup()
    }
  })

  test('a status git cannot read blocks instead of reading as clean', async () => {
    const f = fixture()
    try {
      const worktree = await createdWorktree(f)
      const index = git(worktree.canonicalRoot, ['rev-parse', '--git-path', 'index']).stdout.trim()
      writeFileSync(index, 'not an index')
      expect(await blockersOf(f, worktree)).toContain('working tree has uncommitted modifications')
    } finally {
      f.cleanup()
    }
  })
})

describe('no-upstream unpushed commits', () => {
  test('counts the commits no remote ref contains', async () => {
    const f = fixture()
    try {
      // A remote-tracking ref for main: only the worktree's own commit is unpushed.
      git(f.repoPath, ['update-ref', 'refs/remotes/origin/main', 'main'])
      const worktree = await createdWorktree(f)
      writeFileSync(join(worktree.canonicalRoot, 'work.txt'), 'local work\n')
      git(worktree.canonicalRoot, ['add', '.'])
      git(worktree.canonicalRoot, ['commit', '-q', '-m', 'local'])
      const plan = await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: ['quarantine_worktree'],
      })
      expect(plan.facts.upstreamKnown).toBe(false)
      expect(plan.facts.unpushedCommits).toBe(1)
    } finally {
      f.cleanup()
    }
  })

  test('a branch name that reads like an option is counted as a branch', async () => {
    const f = fixture()
    try {
      const worktree = await createdWorktree(f)
      git(f.repoPath, ['update-ref', 'refs/heads/--output=named', 'main'])
      git(worktree.canonicalRoot, ['symbolic-ref', 'HEAD', 'refs/heads/--output=named'])
      const facts = createCleanupWorktreeFacts({
        scope,
        worktrees: {
          getWorktree: () => ({ ...worktree, branchRef: 'refs/heads/--output=named' }),
          leases: { list: () => [] },
        } as unknown as CleanupWorktreeFactsInput['worktrees'],
      })
      expect((await facts(worktree.id))?.pushed).toBe('false')
      expect(existsSync(join(worktree.canonicalRoot, 'named'))).toBe(false)
    } finally {
      f.cleanup()
    }
  })

  test('a base ref that reads like an option is refused', async () => {
    const f = fixture()
    try {
      await expect(gitRevParse(f.repoPath, '--git-dir')).rejects.toThrow()
      expect(await gitRevParse(f.repoPath, 'main')).toMatch(/^[0-9a-f]{40}$/)
    } finally {
      f.cleanup()
    }
  })

  test('an unmeasurable count is unknown (null), never zero', async () => {
    const f = fixture()
    try {
      const worktree = await createdWorktree(f)
      // The recorded branch no longer resolves, so rev-list fails.
      git(f.repoPath, ['update-ref', '-d', worktree.branchRef!])
      const plan = await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: ['quarantine_worktree'],
      })
      expect(plan.facts.unpushedCommits).toBeNull()
      expect(plan.blockers.map((blocker) => blocker.code)).toContain('unpushed')
    } finally {
      f.cleanup()
    }
  })

  test('an unknown count blocks even when the upstream comparison is clean', () => {
    const blockers = computeCleanupBlockers({
      worktreeId: 'w',
      generation: 1,
      provenance: 'adea',
      lifecycle: 'ready',
      canonicalRoot: '/w',
      repoPath: '/r',
      dirty: false,
      untracked: false,
      conflicted: false,
      upstreamKnown: true,
      ahead: 0,
      behind: 0,
      unpushedCommits: null,
      detachedCommits: 0,
      isDefaultBranch: false,
      isProtectedBranch: false,
      hasLiveLeases: false,
      attachedOwnedResources: [],
      nestedWorktrees: [],
      identityProven: true,
      gitdirProven: true,
      dangerous: false,
      trashRootUsable: true,
    })
    expect(blockers.map((blocker) => blocker.code)).toEqual(['unpushed'])
  })
})

describe('commits on a detached HEAD', () => {
  test('block the cleanup, saved work or not, until a branch holds them', async () => {
    const f = fixture()
    try {
      const worktree = await createdWorktree(f)
      const root = worktree.canonicalRoot
      git(f.repoPath, ['branch', '--set-upstream-to=main', `adea/${worktree.name}`])
      git(root, ['checkout', '-q', '--detach'])
      const plan = (workSaved: boolean) =>
        f.service.planCleanup({
          scope,
          worktreeId: worktree.id,
          expectedGeneration: worktree.generation,
          selectedSteps: ['quarantine_worktree', 'unregister_worktree', 'delete_quarantine'],
          workSaved,
        })
      // Detached at a commit the branch has: nothing is lost.
      expect((await plan(false)).blockers).toEqual([])

      writeFileSync(join(root, 'work.txt'), 'local work\n')
      git(root, ['add', '.'])
      git(root, ['commit', '-q', '-m', 'detached'])
      for (const workSaved of [false, true]) {
        const blocked = await plan(workSaved)
        expect(blocked.facts.detachedCommits).toBe(1)
        expect(blocked.blockers.map((blocker) => blocker.code)).toEqual(['unpushed'])
      }

      git(root, ['branch', 'keep'])
      expect((await plan(false)).blockers).toEqual([])
    } finally {
      f.cleanup()
    }
  })
})

describe('checkout repository prune verification', () => {
  test('a registration entry that survives the prune fails the unregister step', async () => {
    const f = fixture()
    try {
      const worktree = await createdWorktree(f)
      git(f.repoPath, ['branch', '--set-upstream-to=main', `adea/${worktree.name}`])
      const adminDir = join(f.repoPath, '.git', 'worktrees')
      // Unregister without quarantine: the checkout still exists, so
      // `git worktree prune` keeps its entry under `<repo>/.git/worktrees`.
      const plan = await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: ['unregister_worktree'],
      })
      expect(plan.blockers).toHaveLength(0)
      const outcome = await f.service.commitCleanup({ scope, plan, digest: plan.digest }).then(
        (result) => ({ state: result.state as string, code: '' }),
        (error: { code?: string }) => ({ state: 'rejected', code: error.code ?? '' })
      )
      expect(outcome).not.toMatchObject({ state: 'completed' })
      expect(existsSync(adminDir)).toBe(true)
      expect(
        git(f.repoPath, ['worktree', 'list', '--porcelain']).stdout.includes(worktree.canonicalRoot)
      ).toBe(true)
      expect(f.service.getWorktree(scope, worktree.id).lifecycle).not.toBe('cleaned')
    } finally {
      f.cleanup()
    }
  })
})
