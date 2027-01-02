// The Local (adea#327) and Worktree (adea#328) execution providers over disposable repositories
// and the real #165 worktree service: multi-pane sessions, setup failures, persistence across a
// restart, reconnect, safe cleanup, GitButler setup and the #303 owner-only worktree base.
import { afterAll, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { GitButlerState } from '../../../packages/types/src/dev-runtime-gitbutler'
import {
  ExecutionError,
  ExecutionImmutableError,
  type SessionExecutionContext,
} from '../../../packages/types/src/execution-mode'
import { deviceFolderHostId, sshFolderHostId } from '../../../packages/types/src/machine-host'
import type {
  MachinePrerequisite,
  MachinePrerequisites,
} from '../../../packages/types/src/machine-prerequisites'
import {
  createHostExecutionProviders,
  LOCAL_SHARED_FOLDER_NOTE,
  storedSessionContext,
} from '../shell/src/dev-runtime/execution'
import { createLocalExecutionProvider } from '../shell/src/dev-runtime/execution/local-provider'
import { machinePrerequisitesOf } from '../shell/src/dev-runtime/execution/prerequisites'
import type { HostPrerequisiteReport } from '../../../packages/types/src/dev-runtime-prerequisites'
import { createWorktreeExecutionProvider } from '../shell/src/dev-runtime/execution/worktree-provider'
import {
  ensureManagedWorktreeBase,
  proveManagedWorktreeRoot,
} from '../shell/src/dev-runtime/repos/managed'
import { ensureWorktreeBaseDir } from '../shell/src/dev-runtime/worktrees/base-dir'
import { workflowDigest } from '../shell/src/dev-runtime/worktrees/bootstrap'
import { createWorktreeService } from '../shell/src/dev-runtime/worktrees/service'
import type { SessionBranchCoordinator } from '../shell/src/gitbutler/session-branches'
import { approved, fixture, git, initRepo, projectIdA, scope } from './worktree-fixtures'

const scratchRoots: string[] = []
afterAll(() => {
  for (const dir of scratchRoots) rmSync(dir, { recursive: true, force: true })
})

const hostId = deviceFolderHostId(scope.runtimeNodeId)
const facts = { hostId, reachable: true } as const

function gitButlerFake(
  options: Readonly<{ installed?: boolean; mode?: boolean; platform?: string }> = {}
) {
  const ended: string[] = []
  let installs = 0
  const state = (): GitButlerState => ({
    gitbutler: options.installed
      ? {
          state: 'installed',
          version: '0.23.2',
          path: '/x/but',
          channel: 'release',
          supported: true,
        }
      : { state: 'missing' },
    testedVersion: '0.23.2',
    downloadMb: 50,
    install: { state: 'idle' },
    worktrees: !options.mode,
    worktreesLocked: false,
    consent: 'pending',
    sessionBranches: [],
  })
  const sessions = {
    end: (id: string) => ended.push(id),
    branchOf: () => undefined,
  } as unknown as SessionBranchCoordinator
  return {
    ended,
    installs: () => installs,
    host: {
      status: async () => state(),
      gitButlerMode: () => options.mode === true,
      install: async () => {
        installs++
        return state()
      },
      sessions,
    },
  }
}

function prerequisitesFake(items: MachinePrerequisite[]) {
  const installed: string[] = []
  const service: MachinePrerequisites = {
    read: async (machineId) => ({ machineId, items, observedAt: new Date().toISOString() }),
    install: async (machineId, id) => {
      installed.push(id)
      return { machineId, items, observedAt: new Date().toISOString() }
    },
  }
  return { service, installed }
}

function prereq(
  id: string,
  state: MachinePrerequisite['state'],
  requiredFor: MachinePrerequisite['requiredFor'],
  recommendedFor: MachinePrerequisite['recommendedFor'] = []
): MachinePrerequisite {
  return {
    id,
    label: id === 'git' ? 'Git' : 'GitButler',
    requiredFor,
    recommendedFor,
    state,
    installable: true,
  }
}

function headOf(path: string): string {
  return git(path, ['rev-parse', 'HEAD']).stdout.trim()
}

async function codeOf(run: () => unknown): Promise<string> {
  try {
    await run()
  } catch (error) {
    return (error as { code?: string }).code ?? (error as Error).name
  }
  return ''
}

describe('Local provider (#327)', () => {
  test('capability observes an install that finishes while GitButler status is pending', async () => {
    const host = gitButlerFake({ installed: true, mode: true }).host
    const entered = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<void>()
    let state: MachinePrerequisite['state'] = 'installing'
    const local = createLocalExecutionProvider({
      scope,
      platform: 'linux',
      worktrees: {} as never,
      gitButler: {
        ...host,
        status: async () => {
          entered.resolve()
          await finished.promise
          return host.status()
        },
      },
      prerequisites: {
        read: async (machineId) => ({
          machineId,
          observedAt: new Date().toISOString(),
          items: [prereq('gitbutler', state, [], ['local'])],
        }),
      },
    })
    const capability = local.capability(facts)
    await entered.promise
    state = 'ready'
    finished.resolve()
    expect(await capability).toEqual({
      mode: 'local',
      state: 'ready',
      note: LOCAL_SHARED_FOLDER_NOTE,
    })
  })

  test('every Local session and pane shares the base checkout, untouched', async () => {
    const f = fixture()
    try {
      await f.registerRepo()
      const before = headOf(f.repoPath)
      const local = createLocalExecutionProvider({ scope, platform: 'linux', worktrees: f.service })
      const a = await local.prepare({
        sessionId: 's-a',
        projectId: projectIdA,
        hostId,
        basePath: f.repoPath,
      })
      const b = await local.prepare({
        sessionId: 's-b',
        projectId: projectIdA,
        hostId: 'local',
        basePath: f.repoPath,
      })
      expect(a.state).toBe('ready')
      expect(a.mode).toBe('local')
      expect(a.hostId).toBe(hostId)
      expect(b.hostId).toBe(hostId)
      expect(a.resource).toMatchObject({
        kind: 'checkout',
        path: f.repoPath,
        branch: 'refs/heads/main',
      })
      expect(b.resource).toEqual(a.resource)
      // Panes of both sessions write in one folder; each sees the other's change at once.
      writeFileSync(join((a.resource as { path: string }).path, 'agent-a.txt'), 'a\n')
      expect(existsSync(join((b.resource as { path: string }).path, 'agent-a.txt'))).toBe(true)
      expect(headOf(f.repoPath)).toBe(before)
      expect(
        git(f.repoPath, ['worktree', 'list', '--porcelain']).stdout.match(/^worktree /gm)
      ).toHaveLength(1)
    } finally {
      f.cleanup()
    }
  })

  test('capability warns about the shared folder and recommends GitButler only when absent', async () => {
    const f = fixture()
    try {
      const without = createLocalExecutionProvider({
        scope,
        platform: 'darwin',
        worktrees: f.service,
        gitButler: gitButlerFake().host,
      })
      const missing = await without.capability(facts)
      expect(missing.state).toBe('ready')
      expect(missing.state === 'ready' && missing.note).toContain(LOCAL_SHARED_FOLDER_NOTE)
      expect(missing.state === 'ready' && missing.note).toContain('GitButler is recommended')

      const active = createLocalExecutionProvider({
        scope,
        platform: 'darwin',
        worktrees: f.service,
        gitButler: gitButlerFake({ installed: true, mode: true }).host,
      })
      expect(await active.capability(facts)).toEqual({
        mode: 'local',
        state: 'ready',
        note: LOCAL_SHARED_FOLDER_NOTE,
      })
      expect((await active.gitButlerSetup()).state).toBe('active')

      expect(await active.capability({ ...facts, reachable: false })).toMatchObject({
        reason: 'host_offline',
      })
    } finally {
      f.cleanup()
    }
  })

  // adea#327: Local mode without GitButler stays supported, Windows included; only GitButler is
  // unsupported there.
  test('Windows runs Local in the shared checkout without GitButler', async () => {
    const f = fixture()
    try {
      await f.registerRepo()
      const fake = gitButlerFake()
      const windows = createLocalExecutionProvider({
        scope,
        platform: 'win32',
        worktrees: f.service,
        gitButler: fake.host,
      })
      expect(await windows.capability(facts)).toEqual({
        mode: 'local',
        state: 'ready',
        note: LOCAL_SHARED_FOLDER_NOTE,
      })
      expect((await windows.gitButlerSetup()).state).toBe('unsupported')
      expect(await codeOf(() => windows.setUpGitButler({ approved: true }))).toBe(
        'unsupported_mode'
      )
      expect(fake.installs()).toBe(0)
      const a = await windows.prepare({
        sessionId: 's-a',
        projectId: projectIdA,
        hostId,
        basePath: f.repoPath,
      })
      const b = await windows.prepare({
        sessionId: 's-b',
        projectId: projectIdA,
        hostId,
        basePath: f.repoPath,
      })
      expect(a.state).toBe('ready')
      expect(a.resource).toEqual(b.resource)
      expect((a.resource as { path: string }).path).toBe(f.repoPath)
      await windows.remove(await windows.archive(a))
      expect(existsSync(join(f.repoPath, 'README.md'))).toBe(true)
    } finally {
      f.cleanup()
    }
  })

  test('a required prerequisite missing means setup; a recommended one does not', async () => {
    const f = fixture()
    try {
      const noGit = prerequisitesFake([
        prereq('git', 'missing', ['local', 'worktree']),
        prereq('gitbutler', 'missing', [], ['local']),
      ])
      const local = createLocalExecutionProvider({
        scope,
        platform: 'linux',
        worktrees: f.service,
        prerequisites: noGit.service,
      })
      expect(await local.capability(facts)).toMatchObject({
        state: 'needs_setup',
        prerequisites: ['git'],
      })

      const gitOnly = prerequisitesFake([
        prereq('git', 'ready', ['local', 'worktree']),
        prereq('gitbutler', 'missing', [], ['local']),
      ])
      const ready = createLocalExecutionProvider({
        scope,
        platform: 'linux',
        worktrees: f.service,
        prerequisites: gitOnly.service,
      })
      expect((await ready.capability(facts)).state).toBe('ready')
      expect((await ready.gitButlerSetup()).state).toBe('recommended')
    } finally {
      f.cleanup()
    }
  })

  test('GitButler is installed only with explicit approval, through the prerequisite service', async () => {
    const f = fixture()
    try {
      const prereqs = prerequisitesFake([prereq('gitbutler', 'missing', [], ['local'])])
      const fake = gitButlerFake()
      const local = createLocalExecutionProvider({
        scope,
        platform: 'darwin',
        worktrees: f.service,
        gitButler: fake.host,
        prerequisites: prereqs.service,
      })
      expect(await codeOf(() => local.setUpGitButler(undefined as never))).toBe(
        'prerequisite_missing'
      )
      expect(await codeOf(() => local.setUpGitButler({ approved: false } as never))).toBe(
        'prerequisite_missing'
      )
      expect(prereqs.installed).toEqual([])
      await local.setUpGitButler({ approved: true })
      expect(prereqs.installed).toEqual(['gitbutler'])
      expect(fake.installs()).toBe(0)

      // Without the prerequisite service, the GitButler host's own consent-gated installer runs.
      const direct = createLocalExecutionProvider({
        scope,
        platform: 'darwin',
        worktrees: f.service,
        gitButler: fake.host,
      })
      await direct.setUpGitButler({ approved: true })
      expect(fake.installs()).toBe(1)
    } finally {
      f.cleanup()
    }
  })

  test('closing, archiving or removing a Local session never deletes the base checkout', async () => {
    const f = fixture()
    try {
      await f.registerRepo()
      const fake = gitButlerFake({ installed: true, mode: true })
      const local = createLocalExecutionProvider({
        scope,
        platform: 'darwin',
        worktrees: f.service,
        gitButler: fake.host,
      })
      const context = await local.prepare({
        sessionId: 's-1',
        projectId: projectIdA,
        hostId,
        basePath: f.repoPath,
      })
      writeFileSync(join(f.repoPath, 'uncommitted.txt'), 'keep me\n')
      expect(await local.stop(context)).toBe(context)
      const archived = await local.archive(context)
      expect(archived.state).toBe('archived')
      expect(archived.generation).toBe(context.generation + 1)
      await local.remove(archived)
      expect(fake.ended).toEqual(['s-1', 's-1', 's-1'])
      expect(readFileSync(join(f.repoPath, 'uncommitted.txt'), 'utf8')).toBe('keep me\n')
      expect(existsSync(join(f.repoPath, 'README.md'))).toBe(true)
      // The primary record is still there for the next session.
      expect((await local.resume({ ...context, state: 'unknown' })).state).toBe('ready')
    } finally {
      f.cleanup()
    }
  })

  test('a reconnect resumes the exact checkout after a restart, or fails without a substitute', async () => {
    const f = fixture()
    try {
      await f.registerRepo()
      const first = createLocalExecutionProvider({ scope, platform: 'linux', worktrees: f.service })
      const context = await first.prepare({
        sessionId: 's-1',
        projectId: projectIdA,
        hostId,
        basePath: f.repoPath,
      })
      // A restart: a new service over the same data, the session rebuilt from what it stored.
      const restarted = createWorktreeService({
        dataDir: f.dataDir,
        runtimeNodeId: scope.runtimeNodeId,
        roots: f.roots,
      })
      const again = createLocalExecutionProvider({ scope, platform: 'linux', worktrees: restarted })
      const stored = storedSessionContext(
        {
          id: 's-1',
          projectId: projectIdA,
          hostId,
          worktreeId: (context.resource as { worktreeId: string }).worktreeId,
          folderPath: f.repoPath,
        },
        scope,
        'primary'
      )!
      expect(stored.mode).toBe('local')
      const resumed = await again.resume(stored)
      expect(resumed.state).toBe('ready')
      expect(resumed.resource).toMatchObject({ kind: 'checkout', path: f.repoPath })

      // A stored path that is not the checkout's is never swapped for it.
      const moved = await again.resume({
        ...stored,
        resource: { ...stored.resource, path: join(f.workspace, 'elsewhere') } as never,
      })
      expect(moved.state).toBe('failed')
      // The folder gone: failed, never another folder.
      renameSync(f.repoPath, f.repoPath + '-away')
      expect((await again.resume(stored)).state).toBe('failed')
      renameSync(f.repoPath + '-away', f.repoPath)
      expect((await again.resume(stored)).state).toBe('ready')
    } finally {
      f.cleanup()
    }
  })

  test('host and mode are fixed: another machine or mode is refused', async () => {
    const f = fixture()
    try {
      await f.registerRepo()
      const local = createLocalExecutionProvider({ scope, platform: 'linux', worktrees: f.service })
      expect(
        await codeOf(() =>
          local.prepare({
            sessionId: 's',
            projectId: projectIdA,
            hostId: sshFolderHostId('box'),
            basePath: f.repoPath,
          })
        )
      ).toBe('unsupported_mode')
      const context = await local.prepare({
        sessionId: 's',
        projectId: projectIdA,
        hostId,
        basePath: f.repoPath,
      })
      await expect(local.resume({ ...context, mode: 'worktree' })).rejects.toBeInstanceOf(
        ExecutionImmutableError
      )
      expect(
        await codeOf(() => local.resume({ ...context, hostId: deviceFolderHostId('another-node') }))
      ).toBe('unsupported_mode')
      expect(
        await codeOf(() =>
          local.prepare({
            sessionId: 's',
            projectId: projectIdA,
            hostId,
            basePath: join(f.workspace, 'nope'),
          })
        )
      ).toBe('context_unavailable')
    } finally {
      f.cleanup()
    }
  })
})

/** A Worktree provider over the fixture, its worktrees beside the primary checkout. */
function worktreeProvider(
  f: ReturnType<typeof fixture>,
  extra: Partial<Parameters<typeof createWorktreeExecutionProvider>[0]> = {}
) {
  return createWorktreeExecutionProvider({
    scope,
    platform: 'linux',
    worktrees: f.service,
    baseDirFor: () => f.workspace,
    ...extra,
  })
}

const pathOf = (context: SessionExecutionContext) => (context.resource as { path: string }).path
const liveLeases = (
  service: ReturnType<typeof createWorktreeService>,
  context: SessionExecutionContext
) =>
  service.leases
    .list((context.resource as { worktreeId: string }).worktreeId)
    .some((view) => view.effectiveState === 'active')

describe('Worktree provider (#328)', () => {
  test("a New session in Worktree mode lands in the project's .adea/worktrees/<name>", async () => {
    // Andrew, Dec 11: the session worktree was not under `.adea/worktrees`. The provider asks the
    // same base every create path uses (the sidebar's New worktree, a Worktree-sourced sandbox):
    // by default `<project>/.adea/worktrees`, created on first use and excluded from git status.
    const f = fixture()
    try {
      await f.registerRepo()
      const provider = worktreeProvider(f, {
        baseDirFor: (repo) =>
          ensureWorktreeBaseDir({ roots: f.roots, scope, repoCanonicalRoot: repo.canonicalRoot }),
      })
      const context = await provider.prepare({
        sessionId: 's-adea',
        projectId: projectIdA,
        hostId,
        basePath: f.repoPath,
      })
      expect(context.state).toBe('ready')
      const path = pathOf(context)
      const base = join(f.repoPath, '.adea', 'worktrees')
      expect(join(path, '..')).toBe(base)
      expect(existsSync(join(path, '.git'))).toBe(true)
      expect(readFileSync(join(f.repoPath, '.git', 'info', 'exclude'), 'utf8')).toContain('/.adea/')
      expect(git(f.repoPath, ['status', '--porcelain']).stdout).toBe('')
    } finally {
      f.cleanup()
    }
  })

  test('one worktree per session from the chosen ref; every pane shares its path', async () => {
    const f = fixture()
    try {
      await f.registerRepo()
      git(f.repoPath, ['branch', 'release'])
      writeFileSync(join(f.repoPath, 'main-only.txt'), 'main\n')
      git(f.repoPath, ['add', '.'])
      git(f.repoPath, ['commit', '-m', 'main moves on'])
      const primaryHead = headOf(f.repoPath)
      const provider = worktreeProvider(f)
      const a = await provider.prepare({
        sessionId: 's-a',
        projectId: projectIdA,
        hostId,
        basePath: f.repoPath,
        baseRef: 'release',
      })
      expect(a.state).toBe('ready')
      expect(a.resource.kind).toBe('worktree')
      expect(pathOf(a)).not.toBe(f.repoPath)
      expect(existsSync(join(pathOf(a), 'README.md'))).toBe(true)
      expect(existsSync(join(pathOf(a), 'main-only.txt'))).toBe(false)

      // Agent, shell and dev server panes: one path, one lease each.
      const agent = provider.attachPane(a, { kind: 'harness', id: 'claude' })
      const shell = provider.attachPane(a, { kind: 'terminal', id: 't1' })
      const server = provider.attachPane(a, { kind: 'server', id: 'vite' })
      expect(new Set([agent.path, shell.path, server.path])).toEqual(new Set([pathOf(a)]))
      expect(new Set([agent.leaseId, shell.leaseId, server.leaseId]).size).toBe(3)

      // A retried prepare for the same session gets the same worktree, not a second one.
      const retried = await provider.prepare({
        sessionId: 's-a',
        projectId: projectIdA,
        hostId,
        basePath: f.repoPath,
        baseRef: 'release',
      })
      expect(pathOf(retried)).toBe(pathOf(a))
      // Another session gets its own, from the project's default base.
      const b = await provider.prepare({
        sessionId: 's-b',
        projectId: projectIdA,
        hostId,
        basePath: f.repoPath,
      })
      expect(pathOf(b)).not.toBe(pathOf(a))
      expect(existsSync(join(pathOf(b), 'main-only.txt'))).toBe(true)

      // A commit in a session's worktree never touches the base checkout.
      writeFileSync(join(pathOf(a), 'work.txt'), 'work\n')
      git(pathOf(a), ['add', '.'])
      git(pathOf(a), ['commit', '-m', 'session work'])
      expect(headOf(f.repoPath)).toBe(primaryHead)
      expect(existsSync(join(f.repoPath, 'work.txt'))).toBe(false)

      // Stopping the session releases exactly its panes' leases; the worktree stays ready.
      provider.attachPane(b, { kind: 'terminal', id: 'other' })
      const stopped = await provider.stop(a)
      expect(stopped.state).toBe('ready')
      expect(
        f.service.leases
          .list((a.resource as { worktreeId: string }).worktreeId)
          .filter((l) => l.lease.state === 'active')
      ).toHaveLength(0)
      expect(
        f.service.leases
          .list((b.resource as { worktreeId: string }).worktreeId)
          .some((l) => l.lease.ownerId.endsWith('terminal:other'))
      ).toBe(true)
    } finally {
      f.cleanup()
    }
  })

  test('a failed setup keeps the worktree inspectable, and retry finishes it', async () => {
    const f = fixture()
    try {
      const repo = await f.registerRepo()
      const workflow = {
        id: 'wf',
        version: 1,
        steps: [{ id: 'fail', argv: [process.execPath, '-e', 'process.exit(3)'] }],
      }
      const approval = {
        method: 'owner_dialog' as const,
        reference: 'consent',
        approvedAt: new Date().toISOString(),
        canonicalRepoRoot: repo.canonicalRoot,
        workflowDigest: workflowDigest(workflow),
        workflowVersion: 1,
        scope,
      }
      const provider = worktreeProvider(f)
      const context = await provider.prepare({
        sessionId: 's-1',
        projectId: projectIdA,
        hostId,
        basePath: f.repoPath,
        baseRef: 'main',
        bootstrap: { workflow, approval },
      })
      expect(context.state).toBe('failed')
      expect(existsSync(join(pathOf(context), 'README.md'))).toBe(true)
      expect(() => provider.attachPane(context, { kind: 'terminal', id: 't' })).toThrow(
        ExecutionError
      )

      const fixed = {
        ...workflow,
        steps: [{ id: 'ok', argv: [process.execPath, '-e', 'process.exit(0)'] }],
      }
      f.service.bindBootstrap({
        worktreeId: (context.resource as { worktreeId: string }).worktreeId,
        workflow: fixed,
        approval: { ...approval, workflowDigest: workflowDigest(fixed) },
      })
      const retried = await provider.retrySetup(context)
      expect(retried.state).toBe('ready')
      expect(pathOf(retried)).toBe(pathOf(context))
    } finally {
      f.cleanup()
    }
  })

  test('remove never discards uncommitted, unpushed or leased work; archive is lossless', async () => {
    const f = fixture()
    try {
      await f.registerRepo()
      const provider = worktreeProvider(f)
      const context = await provider.prepare({
        sessionId: 's-1',
        projectId: projectIdA,
        hostId,
        basePath: f.repoPath,
        baseRef: 'main',
      })
      const path = pathOf(context)
      const pane = provider.attachPane(context, { kind: 'terminal', id: 't1' })

      // Leased: refused, nothing removed.
      const leased = await provider.remove(context).catch((error) => error)
      expect(leased).toMatchObject({ code: 'provider_failed', providerCode: 'cleanup_blocked' })
      expect(leased.blockers).toContain('leased')

      provider.detachPane(context, pane.leaseId)
      writeFileSync(join(path, 'draft.txt'), 'unsaved\n')
      // Archive keeps every file and the branch; a reconnect sees it archived, not gone.
      const archived = await provider.archive(context)
      expect(archived.state).toBe('archived')
      expect(readFileSync(join(path, 'draft.txt'), 'utf8')).toBe('unsaved\n')
      expect((await provider.resume(archived)).state).toBe('archived')
      expect(() => provider.attachPane(archived, { kind: 'terminal', id: 't2' })).toThrow(
        ExecutionError
      )
      const back = await provider.unarchive(archived)
      expect(back.state).toBe('ready')

      const dirty = await provider.remove(back).catch((error) => error)
      expect(dirty.blockers).toContain('dirty')
      expect(existsSync(join(path, 'draft.txt'))).toBe(true)

      // Committed but not pushed: still refused.
      git(path, ['add', '.'])
      git(path, ['commit', '-m', 'draft'])
      const unpushed = await provider.remove(back).catch((error) => error)
      expect(unpushed.blockers).toContain('unpushed')
      expect(existsSync(path)).toBe(true)

      // Pushed (upstream at the same commit) and nothing running: the worktree goes, the branch stays.
      const branch = (back.resource as { branch?: string }).branch!.replace('refs/heads/', '')
      git(f.repoPath, ['branch', 'pushed', branch])
      git(f.repoPath, ['branch', `--set-upstream-to=pushed`, branch])
      await provider.remove(await provider.stop(back))
      expect(existsSync(path)).toBe(false)
      expect(git(f.repoPath, ['rev-parse', '--verify', branch]).code).toBe(0)
      expect((await provider.resume(back)).state).toBe('failed')
    } finally {
      f.cleanup()
    }
  })

  test('an adopted worktree is the person’s: remove lets go and deletes nothing', async () => {
    const f = fixture()
    try {
      await f.registerRepo()
      const manual = join(f.workspace, 'manual')
      git(f.repoPath, ['worktree', 'add', manual, '-b', 'manual'])
      const provider = worktreeProvider(f)
      const context = await provider.prepare({
        sessionId: 's-1',
        projectId: projectIdA,
        hostId,
        basePath: f.repoPath,
        adoptPath: manual,
      })
      expect(context.state).toBe('ready')
      expect(pathOf(context)).toBe(realpathSync(manual))
      await provider.remove(context)
      expect(existsSync(join(manual, 'README.md'))).toBe(true)
    } finally {
      f.cleanup()
    }
  })

  test('the session reconnects to its exact worktree after a restart, never the base checkout', async () => {
    const f = fixture()
    try {
      await f.registerRepo()
      const context = await worktreeProvider(f).prepare({
        sessionId: 's-1',
        projectId: projectIdA,
        hostId,
        basePath: f.repoPath,
        baseRef: 'main',
      })
      const restarted = createWorktreeService({
        dataDir: f.dataDir,
        runtimeNodeId: scope.runtimeNodeId,
        roots: f.roots,
      })
      const execution = createHostExecutionProviders({
        scope,
        platform: 'linux',
        worktrees: restarted,
        baseDirFor: () => f.workspace,
      })
      const session = {
        id: 's-1',
        projectId: projectIdA,
        hostId,
        executionMode: 'worktree' as const,
        worktreeId: (context.resource as { worktreeId: string }).worktreeId,
        folderPath: pathOf(context),
      }
      const stored = storedSessionContext(session, scope)!
      const resumed = await execution.registry.get('worktree').resume(stored)
      expect(resumed.state).toBe('ready')
      expect(pathOf(resumed)).toBe(pathOf(context))
      expect(resumed.generation).toBe(context.generation)
      // Leases survive the restart; the stopped session releases them.
      expect(liveLeases(restarted, context)).toBe(true)
      expect((await execution.stopSession(session))?.state).toBe('ready')
      expect(liveLeases(restarted, context)).toBe(false)

      // The worktree folder removed by hand: failed, and never the base checkout instead.
      rmSync(pathOf(context), { recursive: true, force: true })
      const gone = await execution.registry.get('worktree').resume(stored)
      expect(gone.state).toBe('failed')
      expect(pathOf(gone)).toBe(pathOf(context))
      expect(() => execution.registry.get('sandbox')).toThrow(ExecutionError)
    } finally {
      f.cleanup()
    }
  })

  test('close, disconnect, stop, archive and delete do different things (adea#338)', async () => {
    const f = fixture()
    try {
      await f.registerRepo()
      const context = await worktreeProvider(f).prepare({
        sessionId: 's-1',
        projectId: projectIdA,
        hostId,
        basePath: f.repoPath,
        baseRef: 'main',
      })
      const execution = createHostExecutionProviders({
        scope,
        platform: 'linux',
        worktrees: f.service,
        baseDirFor: () => f.workspace,
      })
      const session = {
        id: 's-1',
        projectId: projectIdA,
        hostId,
        executionMode: 'worktree' as const,
        worktreeId: (context.resource as { worktreeId: string }).worktreeId,
        folderPath: pathOf(context),
      }
      // Closing a pane and disconnecting a client leave the session's leases alone.
      for (const action of ['close_pane', 'detach_client'] as const) {
        const result = await execution.applySessionLifecycle(action, session)
        expect(result.plan.state).toBe('ready')
        expect(result.context).toBeUndefined()
        expect(liveLeases(f.service, context)).toBe(true)
      }
      // Deleting with unsaved or unproven work is refused before any provider runs.
      for (const work of [
        undefined,
        { dirty: true, unpushed: false },
        { dirty: false, unpushed: true },
      ]) {
        const blocked = await execution.applySessionLifecycle(
          'delete_environment',
          session,
          work ? { work } : {}
        )
        expect(blocked.plan.state).toBe('blocked')
        expect(existsSync(pathOf(context))).toBe(true)
        expect(liveLeases(f.service, context)).toBe(true)
      }
      // Stopping releases the leases and keeps the worktree; archiving keeps it too.
      const stopped = await execution.applySessionLifecycle('stop_session', session)
      expect(stopped.context).toBeDefined()
      expect(liveLeases(f.service, context)).toBe(false)
      expect(existsSync(pathOf(context))).toBe(true)
      const archived = await execution.applySessionLifecycle('archive_session', session)
      expect(archived.context?.state).toBe('archived')
      expect(existsSync(pathOf(context))).toBe(true)
      // The base checkout was never touched.
      expect(git(f.repoPath, ['status', '--porcelain']).stdout.trim()).toBe('')
    } finally {
      f.cleanup()
    }
  })

  test('GitButler managing the checkout still offers worktrees; a refusing guard is still honoured', async () => {
    const f = fixture()
    try {
      await f.registerRepo()
      const open = worktreeProvider(f, { gitButlerMode: () => true })
      expect(await open.capability(facts)).toMatchObject({ state: 'ready' })
      // A guard that refuses (a host that still holds the checkout) fails the session, never
      // falls back to the main checkout.
      const provider = worktreeProvider(f, {
        gitButlerGuard: () => {
          throw new Error('GitButler manages this checkout')
        },
        gitButlerMode: () => true,
      })
      expect(
        await codeOf(() =>
          provider.prepare({
            sessionId: 's',
            projectId: projectIdA,
            hostId,
            basePath: f.repoPath,
            baseRef: 'main',
          })
        )
      ).toBe('unsupported_mode')
      expect(f.service.listWorktrees({ scope }).filter((r) => r.kind !== 'primary')).toHaveLength(0)
    } finally {
      f.cleanup()
    }
  })

  // adea#303: a repository added on its own keeps its session worktrees in ADEA's owner-only
  // folder; they stay readable through their own proven scope and the session works there.
  test('#303: a repository authorized alone gets an owner-only, provable worktree', async () => {
    const f = fixture()
    try {
      const aloneRoot = mkdtempSync(join(tmpdir(), 'adea-alone-'))
      scratchRoots.push(aloneRoot)
      const alone = realpathSync(initRepo(join(aloneRoot, 'alone')))
      const bookmark = f.roots.mint({
        scope,
        label: 'Alone',
        kind: 'repository',
        absolutePath: alone,
        approval: approved(),
      })
      const repo = await f.service.registerRepo({
        scope,
        projectId: projectIdA,
        absolutePath: alone,
        bookmarkId: bookmark.id,
      })
      const provider = worktreeProvider(f, {
        baseDirFor: (r) => ensureManagedWorktreeBase(f.dataDir, r.id),
      })
      const context = await provider.prepare({
        sessionId: 's-1',
        projectId: projectIdA,
        hostId,
        basePath: alone,
        baseRef: 'main',
      })
      expect(context.state).toBe('ready')
      const record = f.service.getWorktree(
        scope,
        (context.resource as { worktreeId: string }).worktreeId
      )
      expect(pathOf(context).startsWith(ensureManagedWorktreeBase(f.dataDir, repo.id))).toBe(true)
      expect(f.service.managedSourceAuthorityRoot(scope, record.id)).toBeDefined()
      expect(
        proveManagedWorktreeRoot({
          dataDir: f.dataDir,
          repoId: repo.id,
          name: record.name,
          canonicalRoot: record.canonicalRoot,
          rootIdentity: record.rootIdentity,
        })
      ).toBe(record.canonicalRoot)
      expect(readFileSync(join(pathOf(context), 'README.md'), 'utf8')).toBe('# fixture\n')
      // Commits and terminals use the selected checkout, not the primary one.
      const head = headOf(alone)
      writeFileSync(join(pathOf(context), 'x.txt'), 'x\n')
      git(pathOf(context), ['add', '.'])
      git(pathOf(context), ['commit', '-m', 'in worktree'])
      expect(headOf(alone)).toBe(head)
      expect(provider.attachPane(context, { kind: 'terminal', id: 't' }).path).toBe(pathOf(context))
    } finally {
      f.cleanup()
    }
  })
})

// The providers read this machine's #330 prerequisite service through the contract's interface.
describe('prerequisites from the #330 service', () => {
  const report = (gitState: 'ready' | 'missing'): HostPrerequisiteReport =>
    ({
      host: { platform: 'macos', arch: 'arm64' },
      observedAt: '2026-12-07T00:00:00.000Z',
      prerequisites: [
        {
          id: 'git',
          state: gitState,
          ...(gitState === 'missing' ? { reason: 'not_installed' } : { version: '2.47.0' }),
          install: { available: true },
          job: { state: 'idle' },
          deferred: false,
        },
        {
          id: 'gitbutler',
          state: 'missing',
          reason: 'outdated',
          install: { available: true },
          job: { state: 'idle' },
          deferred: false,
        },
        {
          id: 'docker-sandboxes',
          state: 'missing',
          install: { available: true },
          job: { state: 'running', phase: 'downloading', percent: 40, startedAt: 'x' },
          deferred: false,
        },
      ],
      modes: [],
    }) as unknown as HostPrerequisiteReport

  test('maps states and mode needs, gates Worktree on Git, never Local, and installs by id', async () => {
    let gitState: 'ready' | 'missing' = 'missing'
    const installed: string[] = []
    const service = {
      status: async () => report(gitState),
      install: async (id: string) => {
        installed.push(id)
        return report(gitState)
      },
      cancel: async () => report(gitState),
    }
    const machine = machinePrerequisitesOf(service as never, hostId)
    const snapshot = await machine.read(hostId)
    expect(snapshot.items.map((item) => [item.id, item.state])).toEqual([
      ['git', 'missing'],
      ['gitbutler', 'outdated'],
      ['docker-sandboxes', 'installing'],
    ])
    expect(snapshot.items[0]).toMatchObject({
      label: 'Git',
      requiredFor: ['worktree'],
      recommendedFor: ['local', 'sandbox'],
    })
    expect(snapshot.items[2]?.percent).toBe(40)
    await expect(machine.read(deviceFolderHostId('another-node'))).rejects.toThrow()

    const f = fixture()
    try {
      const local = createLocalExecutionProvider({
        scope,
        platform: 'linux',
        worktrees: f.service,
        prerequisites: machine,
      })
      const worktree = createWorktreeExecutionProvider({
        scope,
        platform: 'linux',
        worktrees: f.service,
        baseDirFor: () => f.workspace,
        prerequisites: machine,
      })
      // Local works in any folder: Git missing does not stop it.
      expect((await local.capability(facts)).state).toBe('ready')
      expect(await worktree.capability(facts)).toMatchObject({
        state: 'needs_setup',
        prerequisites: ['git'],
      })
      gitState = 'ready'
      expect((await worktree.capability(facts)).state).toBe('ready')
      await local.setUpGitButler({ approved: true })
      expect(installed).toEqual(['gitbutler'])
    } finally {
      f.cleanup()
    }
  })
})
