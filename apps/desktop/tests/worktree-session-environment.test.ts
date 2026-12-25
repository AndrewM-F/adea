// A Worktree session's own worktree on the archive shelf (#336 Q32, omarchy recheck): archived and
// restored with its session; deleted with it only after its uncommitted and untracked files are in
// the handoff folder, while its branch and commits stay. Over a real repository and the real
// worktree service.
import { describe, expect, spyOn, test } from 'bun:test'
import * as fsp from 'node:fs/promises'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
import { fixture, git, initRepo, projectIdA, scope } from './worktree-fixtures'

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
    git: (args, cwd, options) => runGit(args, { cwd, ...options }),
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

  test('an edit made while the work was saved keeps the worktree', async () => {
    const { f, handoffDir, session, sessions, worktree } = await world()
    try {
      const file = join(worktree.canonicalRoot, 'notes.md')
      writeFileSync(file, 'first\n')
      const environment = createWorktreeSessionEnvironment({
        scope,
        worktrees: {
          ...f.service,
          planCleanup: (input) => {
            writeFileSync(file, 'first, and more\n')
            return f.service.planCleanup(input)
          },
        },
        sessions: () => sessions,
        handoffDir,
        git: (args, cwd, options) => runGit(args, { cwd, ...options }),
      })
      await expect(environment.remove(session)).rejects.toThrow('changed while they were saved')
      expect(readFileSync(file, 'utf8')).toBe('first, and more\n')
    } finally {
      f.cleanup()
    }
  })

  test('the saved work is on the disk before the worktree goes', async () => {
    const { f, environment, handoffDir, session, worktree } = await world()
    const flushed: string[] = []
    const { open } = fsp
    const spy = spyOn(fsp, 'open').mockImplementation((async (...args: Parameters<typeof open>) => {
      const handle = await open(...args)
      const { sync } = handle
      handle.sync = () => {
        if (existsSync(worktree.canonicalRoot)) flushed.push(String(args[0]))
        return sync.call(handle)
      }
      return handle
    }) as typeof open)
    try {
      writeFileSync(join(worktree.canonicalRoot, 'README.md'), 'changed\n')
      writeFileSync(join(worktree.canonicalRoot, 'notes.md'), 'untracked\n')
      await environment.remove(session)
      const savedTo = join(handoffDir, worktree.id)
      expect(flushed).toContain(join(savedTo, 'changes.diff'))
      expect(flushed).toContain(join(savedTo, 'untracked', 'notes.md'))
    } finally {
      spy.mockRestore()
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

  test('a session whose folder was already deleted by hand can still be deleted', async () => {
    const { f, environment, session, worktree, find } = await world()
    try {
      rmSync(worktree.canonicalRoot, { recursive: true })
      expect(await environment.readWork(session)).toMatchObject({ uncommitted: 0, untracked: 0 })
      await environment.remove(session)
      expect(find().lifecycle).toBe('cleaned')
      expect(git(f.repoPath, ['worktree', 'list']).stdout).not.toContain(worktree.canonicalRoot)
      // The branch stays, free to be checked out again.
      expect(git(f.repoPath, ['branch', '-D', worktree.branchRef!.slice(11)]).code).toBe(0)
    } finally {
      f.cleanup()
    }
  })

  test('a deleted folder that was on commits of no branch is kept registered', async () => {
    const { f, environment, session, worktree } = await world()
    try {
      const root = worktree.canonicalRoot
      git(root, ['checkout', '-q', '--detach'])
      git(root, ['commit', '-q', '--allow-empty', '-m', 'on no branch'])
      rmSync(root, { recursive: true })
      await expect(environment.remove(session)).rejects.toThrow('on no branch')
    } finally {
      f.cleanup()
    }
  })

  test('the saved changes apply again, whatever the text or the diff settings', async () => {
    const { f, environment, handoffDir, session, worktree } = await world()
    try {
      const root = worktree.canonicalRoot
      const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])
      git(f.repoPath, ['config', 'diff.external', 'true'])
      git(f.repoPath, ['config', 'diff.noprefix', 'true'])
      git(f.repoPath, ['config', 'color.ui', 'always'])
      git(f.repoPath, ['config', 'diff.context', '0'])
      const lines = '1\n2\n3\n4\n'
      for (const folder of [root, f.repoPath]) writeFileSync(join(folder, 'long.txt'), lines)
      git(root, ['add', '.'])
      git(root, ['commit', '-q', '-m', 'long'])
      writeFileSync(join(root, 'long.txt'), '1\n2\nnew\n3\n4\n')
      writeFileSync(join(root, 'README.md'), latin1)
      await environment.remove(session)
      git(f.repoPath, ['apply', join(handoffDir, worktree.id, 'changes.diff')])
      expect(readFileSync(join(f.repoPath, 'long.txt'), 'utf8')).toBe('1\n2\nnew\n3\n4\n')
      expect(readFileSync(join(f.repoPath, 'README.md'))).toEqual(latin1)
    } finally {
      f.cleanup()
    }
  })

  test('changes that are not UTF-8 are saved byte for byte, whatever way git shows diffs', async () => {
    const { f, environment, handoffDir, session, worktree } = await world()
    try {
      const root = worktree.canonicalRoot
      git(root, ['config', 'color.ui', 'always'])
      const text = Buffer.from('caf\xe9\n', 'latin1')
      writeFileSync(join(root, 'README.md'), text)
      await environment.remove(session)
      const patch = join(handoffDir, worktree.id, 'changes.diff')
      git(f.repoPath, ['checkout', '-q', '--detach', worktree.branchRef!])
      expect(git(f.repoPath, ['apply', patch]).code).toBe(0)
      expect(readFileSync(join(f.repoPath, 'README.md'))).toEqual(text)
    } finally {
      f.cleanup()
    }
  })

  test('a repository of its own inside the worktree is saved too', async () => {
    const { f, environment, handoffDir, session, worktree } = await world()
    try {
      initRepo(join(worktree.canonicalRoot, 'nested'))
      await environment.remove(session)
      const saved = join(handoffDir, worktree.id, 'untracked', 'nested')
      expect(git(saved, ['log', '-1', '--format=%s']).stdout.trim()).toBe('initial')
    } finally {
      f.cleanup()
    }
  })

  test('a change staged and then undone in the file does not hold the delete', async () => {
    const { f, environment, handoffDir, session, worktree } = await world()
    try {
      const file = join(worktree.canonicalRoot, 'README.md')
      const before = readFileSync(file)
      writeFileSync(file, 'staged\n')
      git(worktree.canonicalRoot, ['add', 'README.md'])
      writeFileSync(file, before)
      await environment.remove(session)
      expect(existsSync(worktree.canonicalRoot)).toBe(false)
      expect(readFileSync(join(handoffDir, worktree.id, 'changes.diff'), 'utf8')).toContain(
        '+staged'
      )
    } finally {
      f.cleanup()
    }
  })

  test('a version staged under a later change is saved beside it', async () => {
    const { f, environment, handoffDir, session, worktree } = await world()
    try {
      const file = join(worktree.canonicalRoot, 'README.md')
      writeFileSync(file, 'staged\n')
      git(worktree.canonicalRoot, ['add', 'README.md'])
      writeFileSync(file, 'later\n')
      await environment.remove(session)
      const saved = (name: string) => readFileSync(join(handoffDir, worktree.id, name), 'utf8')
      expect(saved('changes.diff')).toContain('+later')
      expect(saved('staged.diff')).toContain('+staged')
    } finally {
      f.cleanup()
    }
  })

  test('a file staged and then deleted is saved as it was staged', async () => {
    const { f, environment, handoffDir, session, worktree } = await world()
    try {
      const root = worktree.canonicalRoot
      writeFileSync(join(root, 'plan.md'), 'the plan\n')
      git(root, ['add', 'plan.md'])
      rmSync(join(root, 'plan.md'))
      writeFileSync(join(root, 'README.md'), 'edited\n')
      await environment.remove(session)
      const saved = join(handoffDir, worktree.id)
      expect(readFileSync(join(saved, 'changes.diff'), 'utf8')).not.toContain('the plan')
      expect(readFileSync(join(saved, 'staged.diff'), 'utf8')).toContain('+the plan')
    } finally {
      f.cleanup()
    }
  })

  test.skipIf(process.platform !== 'linux')(
    'an untracked file whose name is not UTF-8 is saved under its own name',
    async () => {
      const { f, environment, handoffDir, session, worktree } = await world()
      try {
        const made = Bun.spawnSync(
          [
            'sh',
            '-c',
            'd=$(printf "caf\\351"); mkdir "$d"; echo menu > "$d/menu.txt"; ln -s menu.txt "$d/link"',
          ],
          { cwd: worktree.canonicalRoot }
        )
        expect(made.exitCode).toBe(0)
        await environment.remove(session)
        const read = Bun.spawnSync(
          ['sh', '-c', 'd=$(printf "caf\\351"); cat "$d/menu.txt"; readlink "$d/link"'],
          { cwd: join(handoffDir, worktree.id, 'untracked') }
        )
        expect(read.stdout.toString()).toBe('menu\nmenu.txt\n')
        expect(existsSync(worktree.canonicalRoot)).toBe(false)
      } finally {
        f.cleanup()
      }
    }
  )

  test('a worktree with very many untracked files can be read and deleted', async () => {
    const { f, environment, handoffDir, session, worktree } = await world()
    try {
      // 3,200 long paths: some 11 MB of names, as a `node_modules` that nothing ignores has.
      const deep = Array.from({ length: 14 }, () => 'x'.repeat(250)).join('/')
      mkdirSync(join(worktree.canonicalRoot, deep), { recursive: true })
      for (let at = 0; at < 3_200; at += 1)
        writeFileSync(join(worktree.canonicalRoot, deep, `${at}`), '')
      expect((await environment.readWork(session))?.untracked).toBe(3_200)
      await environment.remove(session)
      expect(existsSync(join(handoffDir, worktree.id, 'untracked', deep, '3199'))).toBe(true)
      expect(existsSync(worktree.canonicalRoot)).toBe(false)
    } finally {
      f.cleanup()
    }
  }, 30_000)

  test('files on a new branch with no commit yet are saved', async () => {
    const { f, environment, handoffDir, session, worktree } = await world()
    try {
      const root = worktree.canonicalRoot
      git(root, ['checkout', '-q', '--orphan', 'pages'])
      writeFileSync(join(root, 'index.html'), 'page\n')
      git(root, ['add', 'index.html'])
      await environment.remove(session)
      const saved = readFileSync(join(handoffDir, worktree.id, 'changes.diff'), 'utf8')
      expect(saved).toContain('+page')
      expect(existsSync(root)).toBe(false)
    } finally {
      f.cleanup()
    }
  })

  test('an untracked repository inside the worktree is saved with its files', async () => {
    const { f, environment, handoffDir, session, worktree } = await world()
    try {
      const nested = join(worktree.canonicalRoot, 'nested')
      mkdirSync(nested)
      git(nested, ['init', '-q'])
      writeFileSync(join(nested, 'a.txt'), 'a\n')
      await environment.remove(session)
      expect(existsSync(worktree.canonicalRoot)).toBe(false)
      const saved = join(handoffDir, worktree.id, 'untracked', 'nested')
      expect(readFileSync(join(saved, 'a.txt'), 'utf8')).toBe('a\n')
      expect(existsSync(join(saved, '.git', 'HEAD'))).toBe(true)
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
    expect(countWorktreeStatus('?? "caf\\303\\251 \\\\ \\t.txt"\n').files).toEqual([
      'café \\ \t.txt',
    ])
    expect(countWorktreeStatus(' M a\nA  b\n?? c d\nR  e -> f\n?? "g\\"h"\n')).toEqual({
      uncommitted: 3,
      untracked: 2,
      // Named for the delete confirm (#344): a rename by its new path, git's quoting undone.
      files: ['a', 'b', 'c d', 'f', 'g"h'],
    })
    // Letters outside ASCII, a tab, and an arrow that is part of one file's name.
    expect(
      countWorktreeStatus('?? "caf\\303\\251 x.txt"\n M "a\\tb"\n?? "to -> do.md"\n').files
    ).toEqual(['café x.txt', 'a\tb', 'to -> do.md'])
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
