// Execution provider resolution, readiness, environment and status-parser
// hot paths: exact provider/ordering/refusal/security semantics and bounded
// operands, allocations, parses, fs probes and spawns on large fixtures.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ExecutionError,
  type ExecutionModeCapability,
} from '../../../packages/types/src/execution-mode'
import { deviceFolderHostId } from '../../../packages/types/src/machine-host'
import type {
  MachinePrerequisite,
  MachinePrerequisites,
  MachinePrerequisiteSnapshot,
} from '../../../packages/types/src/machine-prerequisites'
import {
  repoForBase,
  readPrerequisite,
  storedSessionContext,
  withPrerequisiteItems,
  withPrerequisites,
} from '../shell/src/dev-runtime/execution/common'
import { createLocalExecutionProvider } from '../shell/src/dev-runtime/execution/local-provider'
import { machinePrerequisitesOf } from '../shell/src/dev-runtime/execution/prerequisites'
import {
  countWorktreeStatus,
  createWorktreeSessionEnvironment,
  porcelainPaths,
  stagedAndChanged,
  unquoteGitPath,
} from '../shell/src/dev-runtime/execution/worktree-session-environment'
import type { HostPrerequisiteReport } from '../../../packages/types/src/dev-runtime-prerequisites'
import type { PrerequisiteService } from '../shell/src/prerequisites/service'
import type { RepoRecord } from '../shell/src/dev-runtime/worktrees/service'
import {
  benchmarkExecutionPaths,
  createExecutionPerformanceFixture,
  EXECUTION_PERF_FIXTURE,
  measureExecutionCounts,
  measureExecutionOperation,
  PERFORMANCE_FACTS,
  PERFORMANCE_HOST_ID,
  PERFORMANCE_PROJECT,
  PERFORMANCE_SCOPE,
  prerequisiteMappingService,
  type ExecutionPerformanceFixture,
} from './support/dev-runtime-execution-benchmark'

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function repo(
  id: string,
  canonicalRoot: string,
  lifecycle: RepoRecord['lifecycle'],
  projectIds: readonly string[]
): RepoRecord {
  return {
    id,
    scope: PERFORMANCE_SCOPE,
    kind: 'git',
    lifecycle,
    canonicalRoot,
    rootIdentity: { mtimeNs: '1', size: '1' },
    rootBookmarkId: `bookmark-${id}`,
    projectIds,
    version: 1,
    updatedAt: '2026-01-02T00:00:00.000Z',
  } as RepoRecord
}

function prereq(
  id: string,
  state: MachinePrerequisite['state'],
  requiredFor: MachinePrerequisite['requiredFor'],
  extra: Partial<MachinePrerequisite> = {}
): MachinePrerequisite {
  return { id, label: id, requiredFor, state, installable: true, ...extra }
}

function serviceOf(
  read: MachinePrerequisites['read']
): MachinePrerequisites & { reads: () => number } {
  let reads = 0
  return {
    read: async (machineId, options) => {
      reads += 1
      return read(machineId, options)
    },
    reads: () => reads,
  }
}

describe('execution provider resolution and readiness semantics', () => {
  test('repoForBase keeps project preference over fallback order and skips unavailable records', () => {
    const root = realpathSync(scratch('adea-exec-resolve-'))
    const unavailable = repo('unavailable', root, 'unavailable', [PERFORMANCE_PROJECT])
    const fallback = repo('fallback', root, 'ready', ['project-other'])
    const laterFallback = repo('later', root, 'ready', ['project-other-2'])
    const project = repo('project', root, 'ready', ['project-other', PERFORMANCE_PROJECT])
    expect(
      repoForBase([unavailable, fallback, project, laterFallback], PERFORMANCE_PROJECT, root)
    ).toBe(project)
    expect(repoForBase([unavailable, fallback, laterFallback], PERFORMANCE_PROJECT, root)).toBe(
      fallback
    )
    expect(() => repoForBase([unavailable], PERFORMANCE_PROJECT, root)).toThrow(ExecutionError)
    expect(() => repoForBase([fallback], PERFORMANCE_PROJECT, join(root, 'missing'))).toThrow(
      ExecutionError
    )
  })

  test('prerequisite gating keeps missing order, unsupported precedence and exact hints', () => {
    const ready: ExecutionModeCapability = { mode: 'worktree', state: 'ready' }
    const missing = [
      prereq('git', 'missing', ['worktree'], { label: 'Git' }),
      prereq('docker', 'unsupported', ['worktree'], { label: 'Docker Sandboxes' }),
    ]
    expect(withPrerequisiteItems(ready, missing)).toEqual({
      mode: 'worktree',
      state: 'unsupported',
      reason: 'platform',
      hint: 'Git, Docker Sandboxes cannot run on this machine.',
    })
    expect(withPrerequisiteItems(ready, [missing[0]!])).toEqual({
      mode: 'worktree',
      state: 'needs_setup',
      prerequisites: ['git'],
      hint: 'Git is needed.',
    })
    expect(withPrerequisiteItems(ready, [prereq('git', 'unknown', ['worktree'])])).toBe(ready)
    const alreadyReady: ExecutionModeCapability = { mode: 'local', state: 'ready', note: 'note' }
    expect(withPrerequisiteItems(alreadyReady, [])).toBe(alreadyReady)
    expect(
      withPrerequisiteItems(
        { mode: 'local', state: 'needs_setup', prerequisites: [], hint: '' },
        missing
      )
    ).toEqual({
      mode: 'local',
      state: 'needs_setup',
      prerequisites: [],
      hint: '',
    })
  })

  test('withPrerequisites and readPrerequisite handle absent/failed reads without blocking', async () => {
    const capability: ExecutionModeCapability = { mode: 'worktree', state: 'ready' }
    expect(await withPrerequisites(capability, undefined, PERFORMANCE_HOST_ID)).toBe(capability)
    const failed = serviceOf(async () => {
      throw new Error('offline')
    })
    expect(await withPrerequisites(capability, failed, PERFORMANCE_HOST_ID)).toBe(capability)
    expect(await readPrerequisite(failed, PERFORMANCE_HOST_ID, 'git')).toBeUndefined()
    expect(await readPrerequisite(undefined, PERFORMANCE_HOST_ID, 'git')).toBeUndefined()
    const snapshot: MachinePrerequisiteSnapshot = {
      machineId: PERFORMANCE_HOST_ID,
      observedAt: '2026-01-02T00:00:00.000Z',
      items: [
        prereq('git', 'missing', ['worktree']),
        prereq('docker', 'unsupported', ['worktree']),
      ],
    }
    const works = serviceOf(async () => snapshot)
    expect(await withPrerequisites(capability, works, PERFORMANCE_HOST_ID)).toMatchObject({
      state: 'unsupported',
      hint: 'git, docker cannot run on this machine.',
    })
  })

  test('Local capability reads the prerequisite snapshot once and preserves failure precedence', async () => {
    const readiness = prereq('gitbutler', 'missing', [], {
      label: 'GitButler',
      detail: 'install failed detail',
    })
    const baseItems = [
      prereq('git', 'ready', ['worktree']),
      ...Array.from({ length: 120 }, (_, index) => prereq(`extra-${index}`, 'ready', ['worktree'])),
      readiness,
    ]
    const snapshot = (items: MachinePrerequisite[]): MachinePrerequisiteSnapshot => ({
      machineId: PERFORMANCE_HOST_ID,
      observedAt: '2026-01-02T00:00:00.000Z',
      items,
    })
    const readyService = serviceOf(async () => snapshot(baseItems))
    const local = createLocalExecutionProvider({
      scope: PERFORMANCE_SCOPE,
      platform: 'linux',
      worktrees: {} as never,
      prerequisites: readyService,
    })
    const ready = await local.capability(PERFORMANCE_FACTS)
    expect(ready).toEqual({
      mode: 'local',
      state: 'ready',
      note: "Sessions share this folder and see each other's changes. GitButler is recommended to keep their commits apart.",
    })
    expect(readyService.reads()).toBe(1)

    const installingService = serviceOf(async () =>
      snapshot([prereq('gitbutler', 'installing', [], { label: 'GitButler' })])
    )
    const installing = createLocalExecutionProvider({
      scope: PERFORMANCE_SCOPE,
      platform: 'linux',
      worktrees: {} as never,
      prerequisites: installingService,
    })
    expect((await installing.gitButlerSetup()).state).toBe('installing')
    expect(installingService.reads()).toBe(1)
    expect(await installing.capability(PERFORMANCE_FACTS)).toMatchObject({ state: 'ready' })
    expect(installingService.reads()).toBe(2)

    const failedService = serviceOf(async () =>
      snapshot([prereq('gitbutler', 'failed', [], { label: 'GitButler', detail: 'boom' })])
    )
    const failed = createLocalExecutionProvider({
      scope: PERFORMANCE_SCOPE,
      platform: 'linux',
      worktrees: {} as never,
      prerequisites: failedService,
    })
    expect(await failed.capability(PERFORMANCE_FACTS)).toMatchObject({ state: 'ready' })
    expect((await failed.gitButlerSetup()).state).toBe('failed')
    expect((await failed.gitButlerSetup()).detail).toBe('boom')

    let attempts = 0
    const flaky = createLocalExecutionProvider({
      scope: PERFORMANCE_SCOPE,
      platform: 'linux',
      worktrees: {} as never,
      prerequisites: {
        read: async () => {
          attempts += 1
          if (attempts === 1) throw new Error('transient')
          return snapshot([prereq('gitbutler', 'installing', [], { label: 'GitButler' })])
        },
      },
    })
    expect(await flaky.capability(PERFORMANCE_FACTS)).toMatchObject({ state: 'ready' })
    expect(attempts).toBe(2)

    const missingGit = createLocalExecutionProvider({
      scope: PERFORMANCE_SCOPE,
      platform: 'linux',
      worktrees: {} as never,
      prerequisites: serviceOf(async () =>
        snapshot([prereq('git', 'missing', ['local', 'worktree'], { label: 'Git' })])
      ),
    })
    expect(await missingGit.capability(PERFORMANCE_FACTS)).toEqual({
      mode: 'local',
      state: 'needs_setup',
      prerequisites: ['git'],
      hint: 'Git is needed.',
    })
  })

  test('machinePrerequisitesOf maps every status field and refuses foreign or unknown ids', async () => {
    const report = {
      host: { platform: 'linux', arch: 'arm64' },
      observedAt: '2026-01-02T00:00:00.000Z',
      prerequisites: [
        {
          id: 'git',
          state: 'ready',
          version: '2.47.0',
          install: { available: false },
          job: { state: 'idle' },
          deferred: false,
        },
        {
          id: 'gitbutler',
          state: 'missing',
          reason: 'outdated',
          message: 'Update GitButler',
          install: { available: true },
          job: { state: 'running', phase: 'downloading', percent: 40, startedAt: 'x' },
          deferred: false,
        },
        {
          id: 'docker-sandboxes',
          state: 'unsupported',
          reason: 'platform',
          install: { available: false },
          job: { state: 'idle' },
          deferred: false,
        },
      ],
      modes: [],
    } as unknown as HostPrerequisiteReport
    const statusCalls: number[] = []
    const machine = machinePrerequisitesOf(
      {
        status: async () => {
          statusCalls.push(1)
          return report
        },
        install: async () => report,
        cancel: async () => report,
      } as unknown as Pick<PrerequisiteService, 'status' | 'install' | 'cancel'>,
      PERFORMANCE_HOST_ID
    )
    const snapshot = await machine.read(PERFORMANCE_HOST_ID)
    expect(snapshot.machineId).toBe(PERFORMANCE_HOST_ID)
    expect(snapshot.items).toEqual([
      expect.objectContaining({
        id: 'git',
        label: 'Git',
        requiredFor: ['worktree'],
        recommendedFor: ['local', 'sandbox'],
        state: 'ready',
        version: '2.47.0',
        installable: false,
      }),
      expect.objectContaining({
        id: 'gitbutler',
        label: 'GitButler',
        requiredFor: [],
        recommendedFor: ['local'],
        state: 'installing',
        detail: 'Update GitButler',
        percent: 40,
        installable: true,
      }),
      expect.objectContaining({
        id: 'docker-sandboxes',
        requiredFor: ['sandbox'],
        recommendedFor: [],
        state: 'unsupported',
      }),
    ])
    expect(Object.isFrozen(snapshot.items[0]!.requiredFor)).toBe(true)
    await expect(machine.read(deviceFolderHostId('other-node'))).rejects.toThrow('machine')
    await expect(machine.install?.(PERFORMANCE_HOST_ID, 'unknown')).rejects.toThrow(
      'unknown prerequisite'
    )
    const controller = new AbortController()
    controller.abort()
    await expect(
      machine.read(PERFORMANCE_HOST_ID, { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(statusCalls).toHaveLength(1)

    const mapping = prerequisiteMappingService(report)
    const measured = await measureExecutionOperation(async () =>
      mapping.service.read(PERFORMANCE_HOST_ID)
    )
    expect(measured.value.items).toHaveLength(report.prerequisites.length)
    expect(measured.counts.filterCalls).toBe(0)
    expect(measured.counts.mapCalls).toBe(0)
  })

  test('storedSessionContext keeps its mode/host/resource projection and refusal rules', () => {
    const base = {
      id: 'session-1',
      projectId: PERFORMANCE_PROJECT,
      worktreeId: 'wt-1',
      folderPath: '/repo',
    }
    expect(storedSessionContext(base, PERFORMANCE_SCOPE, 'primary')).toEqual({
      sessionId: 'session-1',
      projectId: PERFORMANCE_PROJECT,
      hostId: PERFORMANCE_HOST_ID,
      mode: 'local',
      resource: { kind: 'checkout', worktreeId: 'wt-1', path: '/repo' },
      state: 'unknown',
      generation: 0,
    })
    expect(
      storedSessionContext({ ...base, executionMode: 'worktree' }, PERFORMANCE_SCOPE)
    ).toMatchObject({
      mode: 'worktree',
      resource: { kind: 'worktree', worktreeId: 'wt-1', path: '/repo' },
    })
    expect(
      storedSessionContext({ ...base, executionMode: 'sandbox' }, PERFORMANCE_SCOPE)
    ).toBeUndefined()
    expect(
      storedSessionContext({ ...base, worktreeId: undefined }, PERFORMANCE_SCOPE)
    ).toBeUndefined()
    expect(
      storedSessionContext({ ...base, folderPath: undefined }, PERFORMANCE_SCOPE)
    ).toBeUndefined()
  })
})

describe('worktree environment parsing and delete safety', () => {
  test('unquoteGitPath and porcelainPaths keep git quoting, renames, arrows and limits', () => {
    expect(unquoteGitPath('plain/path.txt')).toBe('plain/path.txt')
    expect(unquoteGitPath('"caf\\303\\251 \\\\ \\t.txt"')).toBe('café \\ \t.txt')
    expect(unquoteGitPath('"a\\303\\251\\tb"')).toBe('aé\tb')
    expect(unquoteGitPath('"\\351"')).toBe('\ufffd')
    expect(unquoteGitPath('"\\12x"')).toBe('12x')
    expect(unquoteGitPath('"\\q\\n\\r\\a\\b\\f\\v"')).toBe('q\n\r\u0007\b\f\v')
    expect(porcelainPaths([' M a', 'R  e -> f', '?? "to -> do.md"'])).toEqual([
      'a',
      'f',
      'to -> do.md',
    ])
    const many = Array.from({ length: 30 }, (_, index) => ` M file-${index}`)
    expect(porcelainPaths(many)).toHaveLength(20)
    expect(porcelainPaths(many).at(-1)).toBe('file-19')
    const tricky = Array.from({ length: 22 }, (_, index) => `?? "f\\303\\251-${index}"`)
    expect(porcelainPaths(tricky)).toHaveLength(20)
    expect(porcelainPaths(tricky)[0]).toBe('fé-0')
  })

  test('countWorktreeStatus parses CRLF, blank lines, renames and truncates only the file list', () => {
    expect(countWorktreeStatus('')).toEqual({ uncommitted: 0, untracked: 0 })
    expect(countWorktreeStatus('\r\n \r\n\t\n')).toEqual({ uncommitted: 0, untracked: 0 })
    expect(countWorktreeStatus('?? "caf\\303\\251 \\\\ \\t.txt"\n')).toEqual({
      uncommitted: 0,
      untracked: 1,
      files: ['café \\ \t.txt'],
    })
    expect(countWorktreeStatus(' M a\r\nA  b\r\n?? c d\r\nR  e -> f\r\n?? "g\\"h"\r\n')).toEqual({
      uncommitted: 3,
      untracked: 2,
      files: ['a', 'b', 'c d', 'f', 'g"h'],
    })
    expect(stagedAndChanged('MM a\n')).toBe(true)
    expect(stagedAndChanged('?? a\n M b\n')).toBe(false)
  })

  test('delete refuses a listed untracked path that escapes the copy folder', async () => {
    const root = scratch('adea-exec-escape-')
    const worktreeRoot = join(root, 'worktree')
    const handoff = join(root, 'handoff')
    mkdirSync(worktreeRoot, { recursive: true })
    const canonicalRoot = realpathSync(worktreeRoot)
    const record = {
      id: 'wt-escape',
      scope: PERFORMANCE_SCOPE,
      projectId: PERFORMANCE_PROJECT,
      repoId: 'repo-escape',
      kind: 'managed',
      name: 'escape',
      canonicalRoot,
      rootIdentity: { mtimeNs: '1', size: '1' },
      provenance: 'adea',
      lifecycle: 'ready',
      bootstrap: { state: 'not_started' },
      archived: false,
      generation: 1,
      version: 1,
      createdAt: '2026-01-02T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    }
    const gitCalls: string[][] = []
    const environment = createWorktreeSessionEnvironment({
      scope: PERFORMANCE_SCOPE,
      worktrees: {
        listRepos: () => [{ id: 'repo-escape' }],
        getWorktree: () => record,
        archiveWorktree: () => record,
        unarchiveWorktree: () => record,
        planCleanup: async () => {
          throw new Error('must not plan a cleanup for an escaping path')
        },
        commitCleanup: async () => {
          throw new Error('must not commit a cleanup for an escaping path')
        },
      } as never,
      sessions: () => [
        { id: 'ses-escape', worktreeId: record.id, executionMode: 'worktree', archived: true },
      ],
      handoffDir: handoff,
      git: async (args) => {
        gitCalls.push([...args])
        if (args[0] === 'ls-files') return { exitCode: 0, stdout: '../escape\0', stderr: '' }
        if (args[0] === 'status' && args.includes('-z'))
          return { exitCode: 0, stdout: '?? ../escape\0', stderr: '' }
        if (args[0] === 'status' && args.includes('--porcelain=v2'))
          return { exitCode: 0, stdout: '', stderr: '' }
        if (args[0] === 'status') return { exitCode: 0, stdout: '?? ../escape\n', stderr: '' }
        throw new Error(`unexpected git ${args.join(' ')}`)
      },
    })
    const session = {
      id: 'ses-escape',
      worktreeId: record.id,
      executionMode: 'worktree' as const,
      archived: true,
    }
    await expect(environment.remove(session)).rejects.toThrow('could not be saved; it is kept')
    expect(gitCalls).toHaveLength(4)
    expect(gitCalls.map((args) => args[0])).toEqual(['status', 'status', 'status', 'ls-files'])
    expect(existsSync(join(handoff, 'escape'))).toBe(false)
    expect(existsSync(join(root, 'escape'))).toBe(false)
    expect(existsSync(canonicalRoot)).toBe(true)
  })
})

describe('execution providers on a large hermetic fixture', () => {
  let fixture: ExecutionPerformanceFixture
  let counts: Awaited<ReturnType<typeof measureExecutionCounts>>
  beforeAll(async () => {
    fixture = await createExecutionPerformanceFixture()
    counts = await measureExecutionCounts(fixture)
  })
  afterAll(() => {
    fixture.dispose()
  })

  test('operation counts stay bounded across resolve, readiness, provider and environment paths', async () => {
    expect(counts['resolve.repoForBase']).toMatchObject({
      jsonParse: 0,
      filterCalls: 0,
      filterElements: 0,
      realpathSync: 1,
      existsSync: 0,
      spawns: 0,
    })
    expect(counts['readiness.mappingSnapshot']).toMatchObject({
      jsonParse: 0,
      filterCalls: 0,
      filterElements: 0,
      mapCalls: 0,
      mapElements: 0,
    })
    expect(counts['readiness.withPrerequisites']).toMatchObject({
      filterCalls: 0,
      filterElements: 0,
      prereqReads: 1,
    })
    expect(counts['readiness.localCapability']).toMatchObject({
      filterCalls: 0,
      filterElements: 0,
      prereqReads: 1,
    })
    expect(counts['provider.localPrepare']!.filterCalls).toBeLessThanOrEqual(1)
    expect(counts['provider.localPrepare']!.filterElements).toBeLessThanOrEqual(
      EXECUTION_PERF_FIXTURE.repos
    )
    expect(counts['provider.localResume']).toMatchObject({
      realpathSync: 1,
      existsSync: 2,
      lstatSync: 1,
      readFileSync: 1,
      spawns: 0,
    })
    expect(counts['provider.worktreeResume']).toMatchObject({
      realpathSync: 1,
      existsSync: 2,
      lstatSync: 1,
      readFileSync: 1,
      spawns: 0,
    })
    expect(counts['provider.worktreeStop']!.filterCalls).toBeLessThanOrEqual(1)
    expect(counts['provider.worktreeStop']!.filterElements).toBeLessThanOrEqual(
      EXECUTION_PERF_FIXTURE.leases
    )
    expect(counts['provider.worktreeStop']!.mapCalls).toBeLessThanOrEqual(2)
    expect(counts['provider.worktreeStop']!.existsSync).toBeLessThanOrEqual(4)
    expect(counts['provider.worktreeStop']!.readFileSync).toBeLessThanOrEqual(2)
    expect(counts['provider.worktreeStop']!.spawns).toBe(0)

    for (const name of ['environment.ownedUnique', 'environment.ownedShared']) {
      expect(counts[name]!.jsonParse).toBeLessThanOrEqual(1)
      expect(counts[name]!.filterCalls).toBeLessThanOrEqual(1)
      expect(counts[name]!.filterElements).toBeLessThanOrEqual(EXECUTION_PERF_FIXTURE.repos)
      expect(counts[name]!.someCalls).toBeLessThanOrEqual(EXECUTION_PERF_FIXTURE.repos)
    }
    expect(counts['environment.archiveShared']!.filterCalls).toBeLessThanOrEqual(1)
    expect(counts['environment.archiveShared']!.filterElements).toBeLessThanOrEqual(
      EXECUTION_PERF_FIXTURE.repos
    )
    expect(counts['environment.readWork']).toMatchObject({ spawns: 1 })
    expect(counts['environment.readWork']!.filterCalls).toBeLessThanOrEqual(1)
    expect(counts['environment.readWork']!.filterElements).toBeLessThanOrEqual(
      EXECUTION_PERF_FIXTURE.repos
    )
    expect(counts['environment.readWork']!.mapCalls).toBeLessThanOrEqual(2)

    for (const name of [
      'parser.countWorktreeStatus',
      'parser.porcelainPaths',
      'parser.stagedAndChanged',
    ]) {
      expect(counts[name]).toMatchObject({
        jsonParse: 0,
        filterCalls: 0,
        filterElements: 0,
        mapCalls: 0,
        mapElements: 0,
        someCalls: 0,
        spawns: 0,
      })
    }
    const parsed = countWorktreeStatus(fixture.statusOutput)
    expect(parsed).toMatchObject({
      uncommitted: EXECUTION_PERF_FIXTURE.statusLines - EXECUTION_PERF_FIXTURE.statusUntracked,
      untracked: EXECUTION_PERF_FIXTURE.statusUntracked,
    })
    expect(parsed.files).toHaveLength(20)
    const work = await fixture.environment.readWork(fixture.sessionUnique)
    expect(work?.files).toHaveLength(20)
    expect(work?.untracked).toBe(EXECUTION_PERF_FIXTURE.statusUntracked)
  })

  test('unchanged repeats keep identical results and counts', async () => {
    const run = async <T>(work: () => T | Promise<T>) =>
      measureExecutionOperation(work, {
        reads: () => fixture.counts.prerequisiteReads,
        spawns: () => fixture.counts.gitCalls,
      })
    const checks = [
      async () => fixture.environment.owned(fixture.sessionUnique),
      async () => fixture.environment.owned(fixture.sessionShared),
      async () => fixture.providers.local.capability(PERFORMANCE_FACTS),
      async () => fixture.providers.worktree.resume(fixture.contexts.worktree),
      async () => countWorktreeStatus(fixture.statusOutput),
      async () => porcelainPaths(fixture.statusLines),
      async () => fixture.environment.readWork(fixture.sessionUnique),
    ]
    for (const check of checks) {
      const first = await run(check)
      const second = await run(check)
      expect(JSON.stringify(second.value)).toBe(JSON.stringify(first.value))
      expect(second.counts).toEqual(first.counts)
    }
    const localFirst = await fixture.providers.local.capability(PERFORMANCE_FACTS)
    const localSecond = await fixture.providers.local.capability(PERFORMANCE_FACTS)
    expect(localSecond).toEqual(localFirst)
  })

  test('warm median and p95 stay within a generous bound across hot paths', async () => {
    const stats = await benchmarkExecutionPaths(fixture, { warmup: 2, samples: 8 })
    for (const [name, value] of Object.entries(stats)) {
      expect(Number.isFinite(value.median), name).toBe(true)
      expect(Number.isFinite(value.p95), name).toBe(true)
      expect(value.median, name).toBeGreaterThanOrEqual(0)
      expect(value.p95, name).toBeLessThan(250)
    }
    expect(stats['resolve.repoForBase']!.samples).toBe(8)
    expect(stats['combined.unchanged']!.p95).toBeLessThan(250)
  })
})
