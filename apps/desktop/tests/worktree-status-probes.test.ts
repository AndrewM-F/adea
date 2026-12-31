// Worktree status reads (cleanup preflight): read-only probes overlap once
// `git status` answers, the branch tip/upstream share one ref read, the
// checkout's gitdir proof is read once, and only nested siblings are stat'ed.
import { describe, expect, test } from 'bun:test'
import { realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { git, projectIdA, scope, fixture } from './worktree-fixtures'

function trackGitSpawns() {
  const real = Bun.spawn
  const started: string[][] = []
  let running = 0
  let peak = 0
  Bun.spawn = ((command: unknown, ...rest: unknown[]) => {
    const proc = (real as (...args: unknown[]) => ReturnType<typeof real>)(command, ...rest)
    if (Array.isArray(command) && /(^|\/)git$/.test(String(command[0]))) {
      started.push(command.slice(1).map(String))
      running += 1
      peak = Math.max(peak, running)
      void proc.exited.finally(() => {
        running -= 1
      })
    }
    return proc
  }) as unknown as typeof Bun.spawn
  return {
    started,
    get peak() {
      return peak
    },
    restore: () => {
      Bun.spawn = real
    },
  }
}

function interceptCombinedBranchProbe(mode: 'nonzero' | 'empty' | 'incomplete', branch: string) {
  const real = Bun.spawn
  const attempted: string[][] = []
  const fake = (stdout: string, stderr: string, exitCode: number) =>
    ({
      stdout: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(stdout))
          controller.close()
        },
      }),
      stderr: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(stderr))
          controller.close()
        },
      }),
      exited: Promise.resolve(exitCode),
      pid: 0,
      kill() {},
    }) as unknown as Bun.Subprocess
  Bun.spawn = ((command: unknown, ...rest: unknown[]) => {
    if (Array.isArray(command) && /(^|\/)git$/.test(String(command[0]))) {
      const argv = command.slice(1).map(String)
      attempted.push(argv)
      if (
        argv[0] === 'for-each-ref' &&
        argv[1] === '--format=%(refname)%00%(objectname)%00%(upstream)'
      ) {
        if (mode === 'nonzero') return fake('', 'ref read failed\n', 1)
        if (mode === 'empty') return fake('', '', 0)
        return fake(`${branch}\u0000`, '', 0)
      }
    }
    return (real as (...args: unknown[]) => ReturnType<typeof real>)(command, ...rest)
  }) as unknown as typeof Bun.spawn
  return {
    attempted,
    restore: () => {
      Bun.spawn = real
    },
  }
}

async function createdWorktree(f: ReturnType<typeof fixture>) {
  const repo = await f.registerRepo()
  const { worktree } = await f.service.createWorktree({
    scope,
    repoId: repo.id,
    projectId: projectIdA,
    baseRef: 'main',
    worktreeBaseDir: f.workspace,
  })
  const lease = f.service.leases.list(worktree.id)[0]!
  f.service.leases.release({ scope, worktreeId: worktree.id, leaseId: lease.lease.id })
  return { repo, worktree }
}

describe('worktree status probe fan-out', () => {
  test('a branch status overlaps its probes and reads the branch tip once', async () => {
    const f = fixture()
    try {
      const { worktree } = await createdWorktree(f)
      const head = git(worktree.canonicalRoot, ['rev-parse', 'HEAD']).stdout.trim()
      const spawns = trackGitSpawns()
      try {
        const plan = await f.service.planCleanup({
          scope,
          worktreeId: worktree.id,
          expectedGeneration: worktree.generation,
          selectedSteps: ['quarantine_worktree', 'unregister_worktree'],
        })
        expect(plan.facts).toMatchObject({
          worktreeId: worktree.id,
          branchRef: worktree.branchRef,
          headSha: head,
          dirty: false,
          untracked: false,
          conflicted: false,
          upstreamKnown: false,
          ahead: null,
          behind: null,
          unpushedCommits: 0,
          detachedCommits: 0,
          locked: false,
          folderMissing: false,
          gitdirProven: true,
          nestedWorktrees: [],
          submoduleWork: [],
          hiddenChanges: [],
        })
        expect(plan.blockers).toEqual([])
        // One status, one combined branch/upstream ref read, one links read,
        // one unpushed count, one worktree list, one detached check, and the
        // three submodule/hidden/ignored probes.
        expect(spawns.started).toHaveLength(9)
        expect(spawns.started.filter((argv) => argv[0] === 'rev-parse')).toEqual([])
        expect(spawns.started.filter((argv) => argv[0] === 'for-each-ref')).toHaveLength(2)
        expect(spawns.peak).toBeGreaterThanOrEqual(4)
      } finally {
        spawns.restore()
      }
    } finally {
      f.cleanup()
    }
  })

  test('a detached status keeps its facts and skips branch probes', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const external = join(f.workspace, 'detached')
      git(f.repoPath, ['worktree', 'add', '-q', '--detach', external, 'HEAD'])
      writeFileSync(join(external, 'work.txt'), 'work\n')
      git(external, ['add', '.'])
      git(external, ['commit', '-q', '-m', 'detached work'])
      const head = git(external, ['rev-parse', 'HEAD']).stdout.trim()
      const record = await f.service.adoptWorktree({
        scope,
        repoId: repo.id,
        projectId: projectIdA,
        worktreePath: external,
      })
      const spawns = trackGitSpawns()
      try {
        const plan = await f.service.planCleanup({
          scope,
          worktreeId: record.id,
          expectedGeneration: record.generation,
          selectedSteps: ['quarantine_worktree'],
        })
        expect(plan.facts).toMatchObject({
          worktreeId: record.id,
          headSha: head,
          dirty: false,
          untracked: false,
          conflicted: false,
          upstreamKnown: false,
          ahead: null,
          behind: null,
          unpushedCommits: null,
          detachedCommits: 1,
          locked: false,
          folderMissing: false,
          gitdirProven: true,
          nestedWorktrees: [],
          submoduleWork: [],
          hiddenChanges: [],
        })
        expect(plan.facts.branchRef).toBeUndefined()
        expect(plan.blockers.map((blocker) => blocker.code)).toEqual([
          'external_ownership',
          'unpushed',
          'unpushed',
        ])
        expect(plan.blockers.map((blocker) => blocker.detail)).toEqual([
          'external worktrees are never managed-deleted',
          'no upstream is configured; push state is unknown',
          '1 commit(s) are on no branch; make a branch for them first',
        ])
        expect(spawns.started).toHaveLength(6)
        expect(spawns.started.filter((argv) => argv[0] === 'for-each-ref')).toEqual([])
        expect(spawns.peak).toBeGreaterThanOrEqual(3)
      } finally {
        spawns.restore()
      }
    } finally {
      f.cleanup()
    }
  })

  test('locked, moved and malformed statuses keep their facts and failure', async () => {
    const f = fixture()
    try {
      // Locked: git's lock is observed as a fact and blocks destructive steps.
      const locked = await createdWorktree(f)
      git(f.repoPath, ['worktree', 'lock', locked.worktree.canonicalRoot])
      const lockedPlan = await f.service.planCleanup({
        scope,
        worktreeId: locked.worktree.id,
        expectedGeneration: locked.worktree.generation,
        selectedSteps: ['quarantine_worktree'],
      })
      expect(lockedPlan.facts.locked).toBe(true)
      expect(lockedPlan.blockers.map((blocker) => blocker.code)).toEqual(['cleanup_blocked'])

      // Moved by hand: the old record path is missing while its registration
      // moved, and no worktree inside it is reported as nested.
      const moved = await createdWorktree(f)
      const movedTo = join(f.workspace, 'moved-away')
      git(f.repoPath, ['worktree', 'move', moved.worktree.canonicalRoot, movedTo])
      const spawns = trackGitSpawns()
      try {
        const movedPlan = await f.service.planCleanup({
          scope,
          worktreeId: moved.worktree.id,
          expectedGeneration: moved.worktree.generation,
          selectedSteps: ['quarantine_worktree'],
        })
        expect(movedPlan.facts).toMatchObject({
          folderMissing: true,
          identityProven: false,
          gitdirProven: false,
          dirty: false,
          untracked: false,
          nestedWorktrees: [],
          submoduleWork: [],
          hiddenChanges: [],
        })
        expect(movedPlan.facts.detachedCommits).toBe(0)
        // Branch probes (3) plus the worktree list; missing folders skip status,
        // submodule, hidden and detached probes.
        expect(spawns.started).toHaveLength(4)
      } finally {
        spawns.restore()
      }

      // A status git cannot read refuses before any other probe starts.
      const broken = await createdWorktree(f)
      const index = git(broken.worktree.canonicalRoot, [
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        'index',
      ]).stdout.trim()
      writeFileSync(index, 'not a git index\n')
      const failing = trackGitSpawns()
      try {
        await expect(
          f.service.planCleanup({
            scope,
            worktreeId: broken.worktree.id,
            expectedGeneration: broken.worktree.generation,
            selectedSteps: ['quarantine_worktree'],
          })
        ).rejects.toMatchObject({ code: 'recovery_required' })
        expect(failing.started).toHaveLength(1)
        expect(failing.started[0]?.[0]).toBe('status')
      } finally {
        failing.restore()
      }
    } finally {
      f.cleanup()
    }
  })

  for (const mode of ['nonzero', 'empty', 'incomplete'] as const) {
    test(`a ${mode} combined branch read falls back to rev-parse and sees a later commit`, async () => {
      const f = fixture()
      try {
        const { worktree } = await createdWorktree(f)
        const branch = worktree.branchRef!
        const oldHead = worktree.headSha
        writeFileSync(join(worktree.canonicalRoot, 'later.txt'), 'later\n')
        git(worktree.canonicalRoot, ['add', '.'])
        git(worktree.canonicalRoot, ['commit', '-q', '-m', 'later'])
        const head = git(worktree.canonicalRoot, ['rev-parse', 'HEAD']).stdout.trim()
        expect(head).not.toBe(oldHead)
        const probe = interceptCombinedBranchProbe(mode, branch)
        try {
          const plan = await f.service.planCleanup({
            scope,
            worktreeId: worktree.id,
            expectedGeneration: worktree.generation,
            selectedSteps: ['quarantine_worktree', 'unregister_worktree'],
          })
          expect(plan.facts.headSha).toBe(head)
          expect(plan.facts.upstreamKnown).toBe(false)
          expect(plan.facts.unpushedCommits).toBe(1)
          expect(plan.facts.detachedCommits).toBe(0)
          expect(
            plan.blockers.map((blocker) => ({ code: blocker.code, detail: blocker.detail }))
          ).toEqual([{ code: 'unpushed', detail: 'the branch has unpushed commits' }])
          expect(
            probe.attempted.some(
              (argv) =>
                argv[0] === 'rev-parse' && argv.includes('--verify') && argv.includes(branch)
            )
          ).toBe(true)
          expect(
            probe.attempted.some(
              (argv) =>
                argv[0] === 'for-each-ref' &&
                argv.includes('--format=%(upstream)') &&
                argv.includes(branch)
            )
          ).toBe(true)
        } finally {
          probe.restore()
        }
      } finally {
        f.cleanup()
      }
    })
  }

  test('only existing nested worktrees inside the checkout are listed', async () => {
    const f = fixture()
    try {
      const { worktree } = await createdWorktree(f)
      // Both nested worktrees sit in ignored folders so only the nested fact changes.
      writeFileSync(join(f.repoPath, '.git', 'info', 'exclude'), 'nested\ngone\n')
      const inside = join(worktree.canonicalRoot, 'nested')
      git(f.repoPath, ['worktree', 'add', '-q', '--detach', inside, 'HEAD'])
      const gone = join(worktree.canonicalRoot, 'gone')
      git(f.repoPath, ['worktree', 'add', '-q', '--detach', gone, 'HEAD'])
      rmSync(gone, { recursive: true })
      // Many unrelated siblings must not change the nested answer.
      for (let at = 0; at < 12; at += 1) {
        git(f.repoPath, [
          'worktree',
          'add',
          '-q',
          '-b',
          `sibling-${at}`,
          join(f.workspace, `s-${at}`),
          'HEAD',
        ])
      }
      const plan = await f.service.planCleanup({
        scope,
        worktreeId: worktree.id,
        expectedGeneration: worktree.generation,
        selectedSteps: ['quarantine_worktree'],
      })
      expect(plan.facts.nestedWorktrees).toEqual([realpathSync(inside)])
      expect(plan.blockers.map((blocker) => blocker.code)).toEqual(['nested_worktree'])
    } finally {
      f.cleanup()
    }
  })
})
