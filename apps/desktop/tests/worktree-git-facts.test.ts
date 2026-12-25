// Git facts the worktree cleanup preflight observes: porcelain classification
// (only unmerged pairs are conflicts), the no-upstream unpushed count (argv
// split, unknown on failure), and the checkout repository's common dir for
// the post-prune registration check.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  createWorktreeService,
  parsePorcelainStatus,
  repoCommonDirFor,
} from '../shell/src/dev-runtime/worktrees/service'
import {
  createCleanupWorktreeFacts,
  type CleanupWorktreeFactsInput,
} from '../shell/src/dev-runtime/resources/cleanup-facts'
import { gitRevParse } from '../shell/src/dev-runtime/worktrees/git-run'
import { computeCleanupBlockers } from '../shell/src/dev-runtime/worktrees/cleanup-plan'
import { git, initRepo, projectIdA, scope, fixture } from './worktree-fixtures'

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

async function createdWorktree(f: ReturnType<typeof fixture>, branchName?: string) {
  const repo = await f.registerRepo()
  const created = await f.service.createWorktree({
    scope,
    repoId: repo.id,
    projectId: projectIdA,
    baseRef: 'main',
    worktreeBaseDir: f.workspace,
    ...(branchName ? { branchName } : {}),
  })
  const worktree = created.worktree
  const lease = f.service.leases.list(worktree.id)[0]!
  f.service.leases.release({ scope, worktreeId: worktree.id, leaseId: lease.lease.id })
  return worktree
}

/** The removal a deleted session runs: its files were saved, the branch stays. */
function planRemoval(
  f: ReturnType<typeof fixture>,
  worktree: Awaited<ReturnType<typeof createdWorktree>>,
  workSaved = false
) {
  return f.service.planCleanup({
    scope,
    worktreeId: worktree.id,
    expectedGeneration: worktree.generation,
    selectedSteps: ['quarantine_worktree', 'unregister_worktree', 'delete_quarantine'],
    ...(workSaved ? { workSaved: true } : {}),
  })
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

  test('a worktree nobody committed in goes with its branch, a minute after it was made', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const { worktree } = await f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir: f.workspace,
      })
      const service = createWorktreeService({
        dataDir: f.dataDir,
        runtimeNodeId: scope.runtimeNodeId,
        roots: f.roots,
        clock: () => new Date(Date.now() + 61_000),
      })
      const plan = await service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: [
          'quarantine_worktree',
          'unregister_worktree',
          'delete_quarantine',
          'delete_branch',
        ],
      })
      expect(plan.blockers).toEqual([])
      expect((await service.commitCleanup({ scope, plan, digest: plan.digest })).state).toBe(
        'completed'
      )
      expect(git(f.repoPath, ['branch', '--format=%(refname:short)']).stdout.trim()).toBe('main')
      // The sidebar lists what is live, and the deleted worktree is not.
      expect(
        service.listWorktrees({ scope, archived: false }).map((record) => record.id)
      ).not.toContain(worktree.id)
      expect(service.listWorktrees({ scope }).map((record) => record.id)).toContain(worktree.id)
    } finally {
      f.cleanup()
    }
  })

  test('a branch that only points to this one does not keep its commits', async () => {
    const f = fixture()
    try {
      const worktree = await createdWorktree(f)
      git(worktree.canonicalRoot, ['commit', '-q', '--allow-empty', '-m', 'local'])
      git(f.repoPath, ['symbolic-ref', 'refs/heads/alias', worktree.branchRef!])
      expect((await planRemoval(f, worktree)).facts.unpushedCommits).toBe(1)
      git(f.repoPath, ['branch', 'copy', worktree.branchRef!])
      expect((await planRemoval(f, worktree)).facts.unpushedCommits).toBe(0)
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

describe('the branch a removal looks at', () => {
  /** One commit of its own on top of a main every remote has. */
  async function withOwnCommit(f: ReturnType<typeof fixture>, branchName: string) {
    git(f.repoPath, ['update-ref', 'refs/remotes/origin/main', 'main'])
    const worktree = await createdWorktree(f, branchName)
    writeFileSync(join(worktree.canonicalRoot, 'work.txt'), 'work\n')
    git(worktree.canonicalRoot, ['add', '.'])
    git(worktree.canonicalRoot, ['commit', '-q', '-m', 'local'])
    return worktree
  }

  test('a tag of the same name never hides unpushed commits', async () => {
    const f = fixture()
    try {
      const worktree = await withOwnCommit(f, 'v2')
      git(f.repoPath, ['tag', 'v2', 'main'])
      expect((await planRemoval(f, worktree)).facts.unpushedCommits).toBe(1)
    } finally {
      f.cleanup()
    }
  })

  test('a file of the same name still lets the commits be counted', async () => {
    const f = fixture()
    try {
      writeFileSync(join(f.repoPath, 'docs'), 'a file\n')
      const worktree = await withOwnCommit(f, 'docs')
      expect((await planRemoval(f, worktree)).facts.unpushedCommits).toBe(1)
    } finally {
      f.cleanup()
    }
  })

  test('a finished, pushed worktree is deleted with its branch', async () => {
    const f = fixture()
    try {
      const remote = initRepo(join(f.root, 'remote'), { bare: true })
      git(f.repoPath, ['remote', 'add', 'origin', remote])
      const worktree = await withOwnCommit(f, 'done')
      git(worktree.canonicalRoot, ['push', '-q', '-u', 'origin', 'HEAD'])
      const plan = await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: [
          'quarantine_worktree',
          'unregister_worktree',
          'delete_quarantine',
          'delete_branch',
        ],
      })
      expect(plan.blockers).toEqual([])
      const result = await f.service.commitCleanup({ scope, plan, digest: plan.digest })
      expect(result.state).toBe('completed')
      expect(f.service.getWorktree(scope, worktree.id).lifecycle).toBe('cleaned')
      expect(git(f.repoPath, ['branch', '--list', 'done']).stdout).toBe('')
    } finally {
      f.cleanup()
    }
  })

  test('a branch another checkout is on is kept', async () => {
    const f = fixture()
    try {
      const remote = initRepo(join(f.root, 'remote'), { bare: true })
      git(f.repoPath, ['remote', 'add', 'origin', remote])
      const worktree = await withOwnCommit(f, 'done')
      git(worktree.canonicalRoot, ['push', '-q', '-u', 'origin', 'HEAD'])
      git(worktree.canonicalRoot, ['checkout', '-q', '--detach'])
      expect(git(f.repoPath, ['checkout', '-q', 'done']).code).toBe(0)
      const plan = await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: ['quarantine_worktree', 'unregister_worktree', 'delete_branch'],
      })
      expect(plan.blockers).toEqual([])
      const result = await f.service.commitCleanup({ scope, plan, digest: plan.digest })
      expect(result.stepResults).toContainEqual(
        expect.objectContaining({ step: 'delete_branch', state: 'skipped' })
      )
      // Without its branch the checkout would have no commit and show every file as new.
      expect(git(f.repoPath, ['rev-parse', '--verify', '--quiet', 'HEAD']).code).toBe(0)
      expect(git(f.repoPath, ['status', '--porcelain']).stdout).toBe('')
    } finally {
      f.cleanup()
    }
  })
})

describe('work a removal would delete', () => {
  test('untracked files count whatever the person set status to show', async () => {
    const f = fixture()
    try {
      const worktree = await createdWorktree(f)
      git(f.repoPath, ['config', 'status.showUntrackedFiles', 'no'])
      writeFileSync(join(worktree.canonicalRoot, 'notes.txt'), 'work\n')
      const plan = await planRemoval(f, worktree)
      expect(plan.facts.untracked).toBe(true)
      expect(plan.blockers.map((blocker) => blocker.detail)).toContain(
        'working tree has untracked files'
      )
    } finally {
      f.cleanup()
    }
  })

  test('a status git cannot read refuses the plan instead of reading as clean', async () => {
    const f = fixture()
    try {
      const worktree = await createdWorktree(f)
      writeFileSync(join(worktree.canonicalRoot, 'README.md'), 'edited\n')
      writeFileSync(join(f.repoPath, '.git', 'worktrees', worktree.name, 'index'), 'damaged')
      await expect(planRemoval(f, worktree)).rejects.toMatchObject({ code: 'recovery_required' })
      expect(existsSync(join(worktree.canonicalRoot, 'README.md'))).toBe(true)
    } finally {
      f.cleanup()
    }
  })

  test('commits on no branch keep the worktree, even when its files were saved', async () => {
    const f = fixture()
    try {
      const worktree = await createdWorktree(f)
      const root = worktree.canonicalRoot
      git(root, ['checkout', '-q', '--detach'])
      writeFileSync(join(root, 'work.txt'), 'work\n')
      git(root, ['add', '.'])
      git(root, ['commit', '-q', '-m', 'on no branch'])
      const blocked = await planRemoval(f, worktree, true)
      expect(blocked.blockers.map((blocker) => blocker.detail)).toEqual([
        '1 commit(s) are on no branch; make a branch for them first',
      ])
      // On a branch they outlive the worktree.
      git(root, ['branch', 'keep'])
      expect((await planRemoval(f, worktree, true)).blockers).toEqual([])
    } finally {
      f.cleanup()
    }
  })
})

/** Commits a delete of the folder, as a deleted Worktree session asks for it. */
async function removeWorktree(
  f: ReturnType<typeof fixture>,
  worktree: { id: string; generation: number }
) {
  const plan = await f.service.planCleanup({
    scope,
    worktreeId: worktree.id,
    expectedGeneration: worktree.generation,
    selectedSteps: ['quarantine_worktree', 'unregister_worktree', 'delete_quarantine'],
    workSaved: true,
  })
  expect(plan.blockers).toEqual([])
  return await f.service.commitCleanup({ scope, plan, digest: plan.digest })
}

describe('changes the person hid from git status', () => {
  test.each(['skip-worktree', 'assume-unchanged'])(
    'a file marked %s and changed keeps the worktree',
    async (mark) => {
      const f = fixture()
      try {
        const worktree = await createdWorktree(f)
        const cwd = worktree.canonicalRoot
        const hidden = async () => (await planRemoval(f, worktree, true)).facts.hiddenChanges
        writeFileSync(join(cwd, 'ä b.json'), '{}\n')
        git(cwd, ['add', '.'])
        git(cwd, ['commit', '-qm', 'config'])
        git(cwd, ['update-index', `--${mark}`, 'ä b.json', 'README.md'])
        expect(await hidden()).toEqual([])
        // One git shows, which is saved first, and one it does not.
        writeFileSync(join(cwd, 'ä b.json'), '{"key":"mine"}\n')
        git(cwd, ['update-index', `--no-${mark}`, 'README.md'])
        writeFileSync(join(cwd, 'README.md'), 'shown\n')
        const plan = await planRemoval(f, worktree, true)
        expect(plan.facts.hiddenChanges).toHaveLength(1)
        expect(plan.blockers.map((blocker) => blocker.code)).toEqual(['cleanup_blocked'])
        // The mark itself is the person's own and stays.
        expect(git(cwd, ['ls-files', '-v']).stdout).toMatch(/^[a-zS] /m)
      } finally {
        f.cleanup()
      }
    }
  )
})

describe('what a removal leaves alone', () => {
  test('another worktree whose folder is away for now stays registered', async () => {
    const f = fixture()
    try {
      const away = join(f.workspace, 'away')
      git(f.repoPath, ['worktree', 'add', '-q', '--detach', away])
      const worktree = await createdWorktree(f)
      // Its drive is not mounted, or it was moved by hand.
      renameSync(away, join(f.root, 'elsewhere'))
      expect((await removeWorktree(f, worktree)).state).toBe('completed')
      expect(git(f.repoPath, ['worktree', 'list']).stdout).not.toContain(worktree.canonicalRoot)
      renameSync(join(f.root, 'elsewhere'), away)
      expect(git(away, ['status', '--porcelain']).code).toBe(0)
    } finally {
      f.cleanup()
    }
  })
})

describe('a worktree locked in git', () => {
  test('is kept until it is unlocked, even when its files were saved', async () => {
    const f = fixture()
    try {
      const worktree = await createdWorktree(f)
      git(f.repoPath, ['worktree', 'lock', worktree.canonicalRoot])
      const plan = await planRemoval(f, worktree, true)
      expect(plan.blockers.map((blocker) => blocker.code)).toEqual(['cleanup_blocked'])
      git(f.repoPath, ['worktree', 'unlock', worktree.canonicalRoot])
      expect((await removeWorktree(f, worktree)).state).toBe('completed')
      // Nothing keeps the branch checked out in a folder that is gone.
      expect(git(f.repoPath, ['branch', '-D', `adea/${worktree.name}`]).code).toBe(0)
    } finally {
      f.cleanup()
    }
  })
})

describe('a worktree whose folder is missing', () => {
  test('is kept while the folder that held it is missing too', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const base = join(f.workspace, 'drive')
      mkdirSync(base)
      const { worktree } = await f.service.createWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        baseRef: 'main',
        worktreeBaseDir: base,
      })
      renameSync(base, join(f.root, 'unmounted'))
      await expect(planRemoval(f, worktree, true)).rejects.toThrow(
        'the folder that holds the worktree is missing'
      )
    } finally {
      f.cleanup()
    }
  })
})

describe('submodules of a worktree', () => {
  test('changes and unpushed commits in one keep the worktree', async () => {
    const f = fixture()
    try {
      const library = initRepo(join(f.root, 'library'))
      const local = ['-c', 'protocol.file.allow=always']
      git(f.repoPath, [...local, 'submodule', '--quiet', 'add', library, 'lib'])
      // The person hides submodules from status.
      git(f.repoPath, ['config', '-f', '.gitmodules', 'submodule.lib.ignore', 'all'])
      git(f.repoPath, ['add', '.'])
      git(f.repoPath, ['commit', '-q', '-m', 'add a submodule'])
      const worktree = await createdWorktree(f)
      const root = worktree.canonicalRoot
      const submoduleWork = async () => (await planRemoval(f, worktree, true)).facts.submoduleWork
      // Never checked out here: nothing to lose.
      expect(await submoduleWork()).toEqual([])
      git(root, [...local, 'submodule', '--quiet', 'update', '--init'])
      const lib = join(root, 'lib')
      expect(existsSync(join(lib, 'README.md'))).toBe(true)
      expect(await submoduleWork()).toEqual([])

      writeFileSync(join(lib, 'README.md'), 'edited\n')
      expect(await submoduleWork()).toEqual(['lib'])
      git(lib, ['commit', '-qam', 'work'])
      expect(await submoduleWork()).toEqual(['lib'])
      // The project pointing at the commit does not save it either.
      git(root, ['commit', '-q', '-m', 'bump', '--', 'lib'])
      const plan = await planRemoval(f, worktree, true)
      expect(plan.blockers.map((blocker) => blocker.detail)).toEqual([
        'submodule work is saved nowhere else, push it first: lib',
      ])

      git(lib, ['push', '-q', 'origin', 'HEAD:refs/heads/work'])
      expect((await removeWorktree(f, worktree)).state).toBe('completed')
    } finally {
      f.cleanup()
    }
    // Several plans and a removal, each made of many git commands.
  }, 20_000)

  test('commits in one the branch no longer has keep the worktree', async () => {
    const f = fixture()
    try {
      const worktree = await createdWorktree(f)
      const root = worktree.canonicalRoot
      const library = initRepo(join(f.root, 'library'))
      const add = ['-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', library]
      git(root, ['checkout', '-q', '-b', 'with-lib'])
      git(root, [...add, 'lib'])
      git(root, ['commit', '-q', '-m', 'add a submodule'])
      const lib = join(root, 'lib')
      const submoduleWork = async () => (await planRemoval(f, worktree, true)).facts.submoduleWork
      const back = `adea/${worktree.name}`
      git(root, ['checkout', '-q', back])
      // Its folder stays, untracked, with nothing in it that the library lacks.
      expect(await submoduleWork()).toEqual([])
      git(lib, ['commit', '-q', '--allow-empty', '-m', 'work'])
      expect(await submoduleWork()).toEqual(['lib'])
      // A clone that never got as far as a commit holds nothing.
      rmSync(join(f.repoPath, '.git', 'worktrees', worktree.name, 'modules', 'lib'), {
        recursive: true,
      })
      git(root, [
        'init',
        '-q',
        '--bare',
        join(f.repoPath, '.git', 'worktrees', worktree.name, 'modules', 'half'),
      ])
      expect(await submoduleWork()).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('a clone in an ignored folder keeps the worktree while it has work no remote has', async () => {
    const f = fixture()
    try {
      writeFileSync(join(f.repoPath, '.gitignore'), 'vendor/\n')
      git(f.repoPath, ['add', '.'])
      git(f.repoPath, ['commit', '-q', '-m', 'ignore vendor'])
      const worktree = await createdWorktree(f)
      const library = initRepo(join(f.root, 'library'))
      const inner = join(worktree.canonicalRoot, 'vendor', 'org', 'library')
      git(worktree.canonicalRoot, ['clone', '-q', library, inner])
      const submoduleWork = async () => (await planRemoval(f, worktree, true)).facts.submoduleWork
      expect(await submoduleWork()).toEqual([])
      git(inner, ['commit', '-q', '--allow-empty', '-m', 'work'])
      expect(await submoduleWork()).toEqual(['vendor/org/library'])
      git(inner, ['push', '-q', 'origin', 'HEAD:refs/heads/work'])
      expect(await submoduleWork()).toEqual([])
      writeFileSync(join(inner, 'README.md'), 'set aside\n')
      expect(await submoduleWork()).toEqual(['vendor/org/library'])
      git(inner, ['stash', '-q'])
      expect(await submoduleWork()).toEqual(['vendor/org/library'])
      git(inner, ['stash', 'drop', '-q'])
      expect(await submoduleWork()).toEqual([])

      // Six folders down.
      const deep = join(worktree.canonicalRoot, 'vendor', 'a', 'b', 'c', 'd', 'library')
      git(worktree.canonicalRoot, ['clone', '-q', library, deep])
      expect(await submoduleWork()).toEqual([])
      git(deep, ['commit', '-q', '--allow-empty', '-m', 'deep work'])
      expect(await submoduleWork()).toEqual(['vendor/a/b/c/d/library'])
      // A tag made here is all that names the work.
      git(deep, ['tag', 'kept'])
      git(deep, ['reset', '-q', '--hard', 'origin/HEAD'])
      expect(await submoduleWork()).toEqual(['vendor/a/b/c/d/library'])
      // A release fetched as a tag is saved where it came from.
      git(deep, ['push', '-q', 'origin', 'kept'])
      rmSync(deep, { recursive: true })
      git(worktree.canonicalRoot, ['clone', '-q', library, deep])
      git(deep, ['checkout', '-q', 'kept'])
      expect(await submoduleWork()).toEqual([])
    } finally {
      f.cleanup()
    }
  }, 20_000)

  test('a repository committed as a plain folder keeps the worktree', async () => {
    const f = fixture()
    try {
      const worktree = await createdWorktree(f)
      // `git add .` over a cloned repository records only its commit: no `.gitmodules`, no files.
      initRepo(join(worktree.canonicalRoot, 'tools', 'inner copy'))
      git(worktree.canonicalRoot, ['add', '.'])
      git(worktree.canonicalRoot, ['commit', '-q', '-m', 'add a repository'])
      const plan = await planRemoval(f, worktree, true)
      expect(plan.facts.dirty).toBe(false)
      expect(plan.blockers.map((blocker) => blocker.detail)).toEqual([
        'submodule work is saved nowhere else, push it first: tools/inner copy',
      ])
    } finally {
      f.cleanup()
    }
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
