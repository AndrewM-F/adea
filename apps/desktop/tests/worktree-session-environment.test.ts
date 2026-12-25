// A Worktree session's own worktree on the archive shelf (#336 Q32, omarchy recheck): archived and
// restored with its session; deleted with it only after its uncommitted and untracked files are in
// the handoff folder, while its branch and commits stay. Over a real repository and the real
// worktree service.
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  countWorktreeStatus,
  createWorktreeSessionEnvironment,
  type WorktreeEnvironmentSession,
} from '../shell/src/dev-runtime/execution/worktree-session-environment'
import { runGit } from '../shell/src/dev-runtime/worktrees/git-run'
import {
  buildCleanupPlan,
  type CleanupFacts,
} from '../shell/src/dev-runtime/worktrees/cleanup-plan'
import { fixture, git, projectIdA, scope } from './worktree-fixtures'

async function world() {
  const f = fixture()
  const repo = await f.registerRepo()
  const created = await f.service.createWorktree({
    scope,
    repoId: repo.id,
    projectId: projectIdA,
    baseRef: 'main',
    worktreeBaseDir: f.workspace,
  })
  const worktree = created.worktree
  // The session's panes have ended (it is archived): no lease holds the worktree.
  for (const entry of f.service.leases.list(worktree.id))
    f.service.leases.release({ scope, worktreeId: worktree.id, leaseId: entry.lease.id })
  const sessions: WorktreeEnvironmentSession[] = [
    { id: 'ses-1', worktreeId: worktree.id, executionMode: 'worktree', archived: true },
  ]
  const handoffDir = join(f.dataDir, 'handoff')
  const environment = createWorktreeSessionEnvironment({
    scope,
    worktrees: f.service,
    sessions: () => sessions,
    handoffDir,
    git: (args, cwd) => runGit(args, { cwd }),
  })
  const find = () => f.service.getWorktree(scope, worktree.id)
  return { f, worktree, sessions, handoffDir, environment, find, session: sessions[0]! }
}

describe('a Worktree session owns its worktree on the archive shelf', () => {
  test('archive and restore take the worktree with the session', async () => {
    const { f, environment, find, session } = await world()
    try {
      environment.archive(session)
      expect(find().archived).toBe(true)
      environment.restore(session)
      expect(find().archived).toBe(false)
    } finally {
      f.cleanup()
    }
  })

  test('a worktree another live session uses stays listed, and is never deleted', async () => {
    const { f, environment, find, sessions, session, worktree } = await world()
    try {
      sessions.push({ id: 'ses-2', worktreeId: worktree.id, executionMode: 'worktree' })
      environment.archive(session)
      expect(find().archived).toBe(false)
      expect(environment.owned(session)).toBeUndefined()
      expect(await environment.readWork(session)).toBeUndefined()
      expect(await environment.remove(session)).toBeUndefined()
      expect(existsSync(worktree.canonicalRoot)).toBe(true)
    } finally {
      f.cleanup()
    }
  })

  test('a Local session in a checkout has no worktree of its own', async () => {
    const { f, environment, worktree } = await world()
    try {
      const local = { id: 'ses-3', worktreeId: worktree.id, executionMode: 'local' as const }
      expect(environment.owned(local)).toBeUndefined()
    } finally {
      f.cleanup()
    }
  })

  test('delete saves the dirty work, removes the folder and keeps the branch', async () => {
    const { f, environment, handoffDir, session, worktree, find } = await world()
    try {
      const root = worktree.canonicalRoot
      writeFileSync(join(root, 'README.md'), '# changed\n')
      writeFileSync(join(root, 'notes.md'), 'untracked notes\n')
      git(root, ['add', 'README.md'])
      writeFileSync(join(root, 'staged-new.txt'), 'staged new\n')
      git(root, ['add', 'staged-new.txt'])
      git(root, [
        '-c',
        'core.hooksPath=/dev/null',
        'commit',
        '-qm',
        'on the branch',
        '--only',
        'staged-new.txt',
      ])
      const work = await environment.readWork(session)
      const savedTo = join(handoffDir, worktree.id)
      expect(work).toEqual({
        uncommitted: 1,
        untracked: 1,
        savedTo,
        files: ['README.md', 'notes.md'],
      })
      const indexBefore = git(root, ['diff', '--cached', '--name-only']).stdout

      // The worktree is dirty, untracked and unpushed: without the saved work it is refused.
      const refused = await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: find().generation,
        selectedSteps: ['quarantine_worktree', 'unregister_worktree', 'delete_quarantine'],
      })
      expect(refused.blockers.map((blocker) => blocker.code)).toContain('dirty')
      expect(git(root, ['diff', '--cached', '--name-only']).stdout).toBe(indexBefore)

      expect(await environment.remove(session)).toEqual({ savedTo })
      expect(readFileSync(join(savedTo, 'changes.diff'), 'utf8')).toContain('# changed')
      expect(readFileSync(join(savedTo, 'changes.diff'), 'utf8')).not.toContain('notes.md')
      expect(readFileSync(join(savedTo, 'untracked', 'notes.md'), 'utf8')).toBe('untracked notes\n')
      expect(readFileSync(join(savedTo, 'untracked.txt'), 'utf8')).toBe('notes.md\n')
      expect(existsSync(root)).toBe(false)
      // The branch, with its commit, stays in the repository.
      const branch = worktree.branchRef!
      expect(git(f.repoPath, ['log', '-1', '--format=%s', branch]).stdout.trim()).toBe(
        'on the branch'
      )
    } finally {
      f.cleanup()
    }
  })

  test('a part that cannot be saved refuses the delete and keeps the worktree', async () => {
    const { f, worktree, sessions, handoffDir } = await world()
    try {
      writeFileSync(join(worktree.canonicalRoot, 'README.md'), '# changed\n')
      const environment = createWorktreeSessionEnvironment({
        scope,
        worktrees: f.service,
        sessions: () => sessions,
        handoffDir,
        git: async (args, cwd) =>
          args[0] === 'diff'
            ? { exitCode: 128, stdout: '', stderr: 'fatal: bad object' }
            : runGit(args, { cwd }),
      })
      await expect(environment.remove(sessions[0]!)).rejects.toThrow('could not be saved')
      expect(existsSync(worktree.canonicalRoot)).toBe(true)
    } finally {
      f.cleanup()
    }
  })

  test('a changed submodule keeps the worktree, whatever its ignore setting; an unchanged one goes', async () => {
    const { f, environment, session, worktree } = await world()
    try {
      const root = worktree.canonicalRoot
      const local = ['-c', 'protocol.file.allow=always', '-c', 'core.hooksPath=/dev/null']
      git(root, [...local, 'submodule', '--quiet', 'add', f.repoPath, 'sub'])
      git(root, ['config', '-f', '.gitmodules', 'submodule.sub.ignore', 'all'])
      git(root, ['add', '.gitmodules'])
      git(root, [...local, 'commit', '-qm', 'add a submodule'])
      const file = join(root, 'sub', 'README.md')
      const text = readFileSync(file, 'utf8')
      writeFileSync(file, 'changed in the submodule\n')
      expect(await environment.readWork(session)).toMatchObject({ uncommitted: 1, files: ['sub'] })
      await expect(environment.remove(session)).rejects.toThrow('a submodule has changes')
      expect(readFileSync(file, 'utf8')).toBe('changed in the submodule\n')
      writeFileSync(file, text)
      expect(await environment.remove(session)).toBeDefined()
      expect(existsSync(root)).toBe(false)
    } finally {
      f.cleanup()
    }
  })

  test('the status count tells tracked changes from untracked files', () => {
    expect(countWorktreeStatus(' M a\nA  b\n?? c d\nR  e -> f\n?? "g\\"h"\n')).toEqual({
      uncommitted: 3,
      untracked: 2,
      // Named for the delete confirm (#344): a rename by its new path, git's quoting undone.
      files: ['a', 'b', 'c d', 'f', 'g"h'],
    })
    expect(countWorktreeStatus('')).toEqual({ uncommitted: 0, untracked: 0 })
  })

  test('saved work waives only dirty and push-state blockers, never with a branch delete', () => {
    const facts = {
      worktreeId: 'wt',
      generation: 1,
      provenance: 'adea',
      lifecycle: 'archived',
      canonicalRoot: '/w',
      repoPath: '/r',
      dirty: true,
      untracked: true,
      conflicted: true,
      upstreamKnown: false,
      ahead: null,
      behind: null,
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
    } satisfies CleanupFacts
    const codes = (steps: Parameters<typeof buildCleanupPlan>[0]['selectedSteps'], saved = true) =>
      buildCleanupPlan({ planId: 'p', facts, selectedSteps: steps, workSaved: saved }).blockers.map(
        (blocker) => blocker.code
      )
    expect(codes(['quarantine_worktree', 'unregister_worktree'])).toEqual(['conflicted'])
    expect(codes(['quarantine_worktree', 'delete_branch'])).toEqual([
      'dirty',
      'dirty',
      'conflicted',
      'unpushed',
    ])
    expect(codes(['quarantine_worktree'], false)).toContain('dirty')
  })
})
