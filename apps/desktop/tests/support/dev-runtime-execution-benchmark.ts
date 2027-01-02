// Large hermetic fixture and warm/count benchmarks for the Local and
// Worktree execution providers: repository resolution, prerequisite readiness,
// provider prepare/resume/stop and the worktree session environment.
import { spyOn } from 'bun:test'
import * as fs from 'node:fs'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { HostPrerequisiteReport } from '../../../../packages/types/src/dev-runtime-prerequisites'
import {
  repoForBase,
  storedSessionContext,
  withPrerequisites,
} from '../../shell/src/dev-runtime/execution/common'
import { createLocalExecutionProvider } from '../../shell/src/dev-runtime/execution/local-provider'
import { machinePrerequisitesOf } from '../../shell/src/dev-runtime/execution/prerequisites'
import { createWorktreeExecutionProvider } from '../../shell/src/dev-runtime/execution/worktree-provider'
import {
  countWorktreeStatus,
  createWorktreeSessionEnvironment,
  porcelainPaths,
  stagedAndChanged,
  unquoteGitPath,
  type WorktreeEnvironmentSession,
} from '../../shell/src/dev-runtime/execution/worktree-session-environment'
import type { PrerequisiteService } from '../../shell/src/prerequisites/service'
import {
  createWorktreeService,
  type RepoRecord,
  type WorktreeRecord,
} from '../../shell/src/dev-runtime/worktrees/service'
import type { RootBookmarkAuthority } from '../../shell/src/dev-runtime/roots'
import { deviceFolderHostId } from '../../../../packages/types/src/machine-host'
import type {
  MachinePrerequisite,
  MachinePrerequisites,
} from '../../../../packages/types/src/machine-prerequisites'
import type { SessionExecutionContext } from '../../../../packages/types/src/execution-mode'

export const PERFORMANCE_SCOPE = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
} as const
export const PERFORMANCE_HOST_ID = deviceFolderHostId(PERFORMANCE_SCOPE.runtimeNodeId)
export const PERFORMANCE_PROJECT = '00000000-0000-4000-8000-00000000aaaa'
export const PERFORMANCE_FACTS = {
  hostId: PERFORMANCE_HOST_ID,
  reachable: true,
} as const

export const EXECUTION_PERF_FIXTURE = {
  repos: 1_200,
  targetRepoIndex: 1_150,
  worktrees: 620,
  leases: 420,
  sessions: 500,
  prerequisiteItems: 512,
  statusLines: 24_000,
  statusUntracked: 1_200,
} as const

export type ExecutionOperationCounts = {
  jsonParse: number
  filterCalls: number
  filterElements: number
  mapCalls: number
  mapElements: number
  someCalls: number
  someElements: number
  realpathSync: number
  existsSync: number
  lstatSync: number
  readFileSync: number
  prereqReads: number
  spawns: number
}

export type ExecutionWarmStats = Readonly<{
  median: number
  p95: number
  min: number
  max: number
  samples: number
}>

export type ExecutionPerformanceFixture = Readonly<{
  root: string
  dataDir: string
  workspace: string
  baseRoot: string
  repos: readonly RepoRecord[]
  prerequisites: MachinePrerequisites
  providers: {
    local: ReturnType<typeof createLocalExecutionProvider>
    worktree: ReturnType<typeof createWorktreeExecutionProvider>
  }
  contexts: {
    local: SessionExecutionContext
    worktree: SessionExecutionContext
    worktreeUnique: SessionExecutionContext
  }
  environment: ReturnType<typeof createWorktreeSessionEnvironment>
  prerequisiteMapping: MachinePrerequisites
  sessions: readonly WorktreeEnvironmentSession[]
  sessionUnique: WorktreeEnvironmentSession
  sessionShared: WorktreeEnvironmentSession
  statusOutput: string
  statusLines: readonly string[]
  counts: {
    prerequisiteReads: number
    mappingReads: number
    gitCalls: number
  }
  dispose(): void
}>

const iso = '2026-01-02T00:00:00.000Z'
const padding = (value: number, width: number) => String(value).padStart(width, '0')
const repoId = (index: number) => `repo-${padding(index, 5)}`
const worktreeId = (index: number) => `wt-${padding(index, 5)}`

function repoRecord(index: number, canonicalRoot: string, target: boolean): RepoRecord {
  const projectIds = target
    ? [
        ...Array.from(
          { length: 48 },
          (_, project) => `00000000-0000-4000-8000-${padding(project, 12)}`
        ),
        PERFORMANCE_PROJECT,
      ]
    : [`00000000-0000-4000-8000-${padding(index + 1000, 12)}`]
  return {
    id: repoId(index),
    scope: PERFORMANCE_SCOPE,
    kind: 'git',
    lifecycle: 'ready',
    canonicalRoot,
    rootIdentity: { mtimeNs: '1', size: '1' },
    rootBookmarkId: `bookmark-${padding(index, 5)}`,
    defaultRef: 'refs/heads/main',
    projectIds,
    version: 1,
    updatedAt: iso,
  } as RepoRecord
}

function worktreeRecord(input: {
  id: string
  repoId: string
  projectId: string
  name: string
  canonicalRoot: string
  kind: 'primary' | 'managed'
  archived: boolean
}): WorktreeRecord {
  return {
    id: input.id,
    scope: PERFORMANCE_SCOPE,
    projectId: input.projectId,
    repoId: input.repoId,
    kind: input.kind,
    name: input.name,
    branchRef: input.kind === 'primary' ? 'refs/heads/main' : `refs/heads/adea/${input.name}`,
    canonicalRoot: input.canonicalRoot,
    rootIdentity: { mtimeNs: '1', size: '1' },
    provenance: input.kind === 'primary' ? 'external' : 'adea',
    ...(input.kind === 'primary' ? {} : { baseRef: 'main' }),
    headRef: input.kind === 'primary' ? 'refs/heads/main' : `refs/heads/adea/${input.name}`,
    headSha: '0'.repeat(40),
    lifecycle: 'ready',
    bootstrap: { state: 'not_started' },
    archived: input.archived,
    generation: 1,
    version: 1,
    createdAt: iso,
    updatedAt: iso,
  }
}

function prerequisiteItem(index: number): MachinePrerequisite {
  const id = index === EXECUTION_PERF_FIXTURE.prerequisiteItems - 1 ? 'gitbutler' : `tool-${index}`
  const requiredFor =
    index === 0
      ? ['worktree', 'sandbox']
      : index === EXECUTION_PERF_FIXTURE.prerequisiteItems - 1
        ? []
        : ['worktree', 'sandbox']
  return {
    id,
    label: id === 'gitbutler' ? 'GitButler' : `Tool ${index}`,
    requiredFor: requiredFor as MachinePrerequisite['requiredFor'],
    recommendedFor: ['local'],
    state:
      index === 0
        ? 'ready'
        : index === EXECUTION_PERF_FIXTURE.prerequisiteItems - 1
          ? 'missing'
          : 'ready',
    installable: true,
  }
}

function prerequisiteReport(count: number): HostPrerequisiteReport {
  const ids = ['git', 'gitbutler', 'docker-sandboxes'] as const
  const statuses = Array.from({ length: count }, (_, index) => {
    const id = ids[index % ids.length]!
    return {
      id,
      state: id === 'git' ? 'ready' : id === 'gitbutler' ? 'missing' : 'missing',
      ...(id === 'git' ? { reason: 'not_installed' } : { reason: 'outdated' }),
      install: { available: true },
      job: { state: 'idle' },
      deferred: false,
    }
  })
  return {
    host: { platform: 'linux', arch: 'arm64' },
    observedAt: iso,
    prerequisites: statuses,
    modes: [],
  } as unknown as HostPrerequisiteReport
}

export function buildStatusFixture(): { output: string; lines: string[] } {
  const lines: string[] = []
  const untracked = EXECUTION_PERF_FIXTURE.statusUntracked
  const tracked = EXECUTION_PERF_FIXTURE.statusLines - untracked
  for (let index = 0; index < tracked; index += 1) {
    if (index % 17 === 0) {
      lines.push(`R  old/path-${padding(index, 5)}.ts -> src/renamed-${padding(index, 5)}.ts`)
    } else if (index % 23 === 0) {
      lines.push(` M "src/caf\\303\\251-${padding(index, 5)}.ts"`)
    } else {
      lines.push(` M src/module-${index % 240}/file-${padding(index, 5)}.ts`)
    }
  }
  for (let index = 0; index < untracked; index += 1) {
    if (index % 19 === 0) {
      lines.push(`?? "untracked/caf\\303\\251-${padding(index, 5)}.txt"`)
    } else {
      lines.push(`?? untracked/dir-${index % 60}/new-${padding(index, 5)}.txt`)
    }
  }
  return { output: lines.join('\r\n') + '\r\n', lines }
}

export async function createExecutionPerformanceFixture(): Promise<ExecutionPerformanceFixture> {
  const root = mkdtempSync(join(tmpdir(), 'adea-execution-perf-'))
  const dataDir = join(root, 'data')
  const workspace = join(root, 'workspace')
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  mkdirSync(workspace, { recursive: true, mode: 0o700 })
  const baseRoot = join(workspace, 'primary')
  const targetWorktreePath = join(workspace, 'worktree-target')
  const uniqueWorktreePath = join(workspace, 'worktree-unique')
  const sharedWorktreePath = join(workspace, 'worktree-shared')
  for (const folder of [baseRoot, targetWorktreePath, uniqueWorktreePath, sharedWorktreePath])
    mkdirSync(folder, { recursive: true, mode: 0o700 })
  const canonicalBase = realpathSync(baseRoot)

  const repos: RepoRecord[] = []
  for (let index = 0; index < EXECUTION_PERF_FIXTURE.repos; index += 1) {
    const target = index === EXECUTION_PERF_FIXTURE.targetRepoIndex
    repos.push(
      repoRecord(
        index,
        target ? canonicalBase : join(workspace, `repo-${padding(index, 5)}`),
        target
      )
    )
  }
  const targetRepo = repos[EXECUTION_PERF_FIXTURE.targetRepoIndex]!

  const worktrees: WorktreeRecord[] = [
    worktreeRecord({
      id: 'primary-target',
      repoId: targetRepo.id,
      projectId: PERFORMANCE_PROJECT,
      name: 'primary',
      canonicalRoot: canonicalBase,
      kind: 'primary',
      archived: false,
    }),
    worktreeRecord({
      id: 'wt-target',
      repoId: targetRepo.id,
      projectId: PERFORMANCE_PROJECT,
      name: 'target',
      canonicalRoot: realpathSync(targetWorktreePath),
      kind: 'managed',
      archived: false,
    }),
    worktreeRecord({
      id: 'wt-unique',
      repoId: targetRepo.id,
      projectId: PERFORMANCE_PROJECT,
      name: 'unique',
      canonicalRoot: realpathSync(uniqueWorktreePath),
      kind: 'managed',
      archived: false,
    }),
    worktreeRecord({
      id: 'wt-shared',
      repoId: targetRepo.id,
      projectId: PERFORMANCE_PROJECT,
      name: 'shared',
      canonicalRoot: realpathSync(sharedWorktreePath),
      kind: 'managed',
      archived: false,
    }),
  ]
  for (let index = 4; index < EXECUTION_PERF_FIXTURE.worktrees; index += 1) {
    worktrees.push(
      worktreeRecord({
        id: worktreeId(index),
        repoId: repos[index % repos.length]!.id,
        projectId: `00000000-0000-4000-8000-${padding(index, 12)}`,
        name: `filler-${padding(index, 5)}`,
        canonicalRoot: join(workspace, `filler-worktree-${padding(index, 5)}`),
        kind: 'managed',
        archived: false,
      })
    )
  }

  const leases = Array.from({ length: EXECUTION_PERF_FIXTURE.leases }, (_, index) => ({
    id: `lease-${padding(index, 5)}`,
    scope: PERFORMANCE_SCOPE,
    worktreeId: index === 0 ? 'wt-target' : worktreeId(index + 100),
    ownerKind: 'terminal',
    ownerId:
      index === 0 ? 'session:other-session/terminal:t' : `session:session-${index}/terminal:t`,
    generation: 1,
    state: 'active',
    acquiredAt: iso,
    heartbeatAt: new Date().toISOString(),
    expiresAt: '2099-01-01T00:00:00.000Z',
  }))

  mkdirSync(join(dataDir, 'dev-runtime', 'repos'), { recursive: true, mode: 0o700 })
  mkdirSync(join(dataDir, 'dev-runtime', 'worktrees'), { recursive: true, mode: 0o700 })
  writeFileSync(
    join(dataDir, 'dev-runtime', 'repos', 'registry.json'),
    JSON.stringify({ schemaVersion: 1, savedAt: iso, records: repos })
  )
  writeFileSync(
    join(dataDir, 'dev-runtime', 'worktrees', 'worktrees.json'),
    JSON.stringify({ schemaVersion: 1, savedAt: iso, records: worktrees })
  )
  writeFileSync(
    join(dataDir, 'dev-runtime', 'worktrees', 'leases.json'),
    JSON.stringify({ schemaVersion: 1, savedAt: iso, records: leases })
  )

  const service = createWorktreeService({
    dataDir,
    runtimeNodeId: PERFORMANCE_SCOPE.runtimeNodeId,
    roots: {
      listAll: () => [],
      validate: () => {
        throw new Error('unused')
      },
    } as unknown as RootBookmarkAuthority,
  })
  await service.interruptedCreates

  const sessions: WorktreeEnvironmentSession[] = [
    {
      id: 'session-target-unique',
      worktreeId: 'wt-unique',
      executionMode: 'worktree',
      archived: false,
    },
    {
      id: 'session-target-shared',
      worktreeId: 'wt-shared',
      executionMode: 'worktree',
      archived: true,
    },
    ...Array.from({ length: EXECUTION_PERF_FIXTURE.sessions - 2 }, (_, index) => ({
      id: `session-${index}`,
      worktreeId: worktreeId(index + 100),
      executionMode: 'worktree' as const,
      archived: index % 2 === 0,
    })),
    {
      id: 'session-shared-live',
      worktreeId: 'wt-shared',
      executionMode: 'worktree',
      archived: false,
    },
  ]

  const status = buildStatusFixture()
  const counts = {
    prerequisiteReads: 0,
    mappingReads: 0,
    gitCalls: 0,
  }
  const environment = createWorktreeSessionEnvironment({
    scope: PERFORMANCE_SCOPE,
    worktrees: service,
    sessions: () => sessions,
    handoffDir: join(dataDir, 'dev-runtime', 'worktrees', 'handoff'),
    git: async (args) => {
      counts.gitCalls += 1
      if (args[0] === 'status') return { exitCode: 0, stdout: status.output, stderr: '' }
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  })

  const prerequisiteItems = Array.from(
    { length: EXECUTION_PERF_FIXTURE.prerequisiteItems },
    (_, index) => prerequisiteItem(index)
  )
  const prerequisites: MachinePrerequisites = {
    read: async (machineId) => {
      counts.prerequisiteReads += 1
      return { machineId, items: prerequisiteItems, observedAt: iso }
    },
  }
  const gitButler = {
    status: async () => ({
      gitbutler: {
        state: 'installed',
        version: '0.23.2',
        path: '/x/but',
        channel: 'release',
        supported: true,
      },
      testedVersion: '0.23.2',
      downloadMb: 50,
      install: { state: 'idle' },
      worktrees: false,
      worktreesLocked: false,
      consent: 'pending',
      sessionBranches: [],
    }),
    gitButlerMode: () => true,
    install: async () => {
      throw new Error('unused')
    },
    sessions: {
      end: () => undefined,
      branchOf: () => undefined,
    },
  } as unknown as ConstructorParameters<typeof createLocalExecutionProvider>[0]['gitButler']

  const local = createLocalExecutionProvider({
    scope: PERFORMANCE_SCOPE,
    platform: 'linux',
    worktrees: service,
    prerequisites,
    ...(gitButler ? { gitButler } : {}),
  })
  const worktree = createWorktreeExecutionProvider({
    scope: PERFORMANCE_SCOPE,
    platform: 'linux',
    worktrees: service,
    baseDirFor: () => workspace,
    prerequisites,
    gitButlerMode: () => true,
  })
  const mapping = prerequisiteMappingService(prerequisiteReport(128))

  const localContext: SessionExecutionContext = {
    sessionId: 'session-local',
    projectId: PERFORMANCE_PROJECT,
    hostId: PERFORMANCE_HOST_ID,
    mode: 'local',
    resource: { kind: 'checkout', worktreeId: 'primary-target', path: canonicalBase },
    state: 'unknown',
    generation: 0,
  }
  const worktreeContext: SessionExecutionContext = {
    sessionId: 'session-target',
    projectId: PERFORMANCE_PROJECT,
    hostId: PERFORMANCE_HOST_ID,
    mode: 'worktree',
    resource: { kind: 'worktree', worktreeId: 'wt-target', path: realpathSync(targetWorktreePath) },
    state: 'unknown',
    generation: 0,
  }
  const worktreeUniqueContext: SessionExecutionContext = {
    ...worktreeContext,
    sessionId: 'session-target-unique',
    resource: {
      kind: 'worktree',
      worktreeId: 'wt-unique',
      path: realpathSync(uniqueWorktreePath),
    },
  }

  return {
    root,
    dataDir,
    workspace,
    baseRoot: canonicalBase,
    repos,
    prerequisites,
    providers: { local, worktree },
    contexts: {
      local: localContext,
      worktree: worktreeContext,
      worktreeUnique: worktreeUniqueContext,
    },
    environment,
    prerequisiteMapping: mapping.service,
    sessions,
    sessionUnique: sessions[0]!,
    sessionShared: sessions[1]!,
    statusOutput: status.output,
    statusLines: status.lines,
    counts,
    dispose() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/** Status-service adapter over a fixed report, for the snapshot mapping path. */
export function prerequisiteMappingService(report: HostPrerequisiteReport): {
  service: MachinePrerequisites
  reads: () => number
} {
  let reads = 0
  const service = machinePrerequisitesOf(
    {
      status: async () => {
        reads += 1
        return report
      },
      install: async () => {
        throw new Error('unused')
      },
      cancel: async () => {
        throw new Error('unused')
      },
    } as unknown as Pick<PrerequisiteService, 'status' | 'install' | 'cancel'>,
    PERFORMANCE_HOST_ID
  )
  return { service, reads: () => reads }
}

/**
 * Counts JSON parses, array projections/scans, fs probes and git spawns for
 * one operation. Wraps Bun's test spy for node:fs and restores everything in
 * finally, so a failed assertion cannot leak instrumentation.
 */
export async function measureExecutionOperation<T>(
  work: () => T | Promise<T>,
  extras: Readonly<{ reads?: () => number; spawns?: () => number }> = {}
): Promise<{ value: T; counts: ExecutionOperationCounts }> {
  const counts: ExecutionOperationCounts = {
    jsonParse: 0,
    filterCalls: 0,
    filterElements: 0,
    mapCalls: 0,
    mapElements: 0,
    someCalls: 0,
    someElements: 0,
    realpathSync: 0,
    existsSync: 0,
    lstatSync: 0,
    readFileSync: 0,
    prereqReads: 0,
    spawns: 0,
  }
  const originalParse = JSON.parse
  const originalFilter = Array.prototype.filter
  const originalMap = Array.prototype.map
  const originalSome = Array.prototype.some
  const originalRealpath = fs.realpathSync
  const originalExists = fs.existsSync
  const originalLstat = fs.lstatSync
  const originalRead = fs.readFileSync
  const readsBefore = extras.reads?.()
  const spawnsBefore = extras.spawns?.()
  const parseSpy = spyOn(JSON, 'parse').mockImplementation(((
    ...args: Parameters<typeof JSON.parse>
  ) => {
    counts.jsonParse += 1
    return originalParse(...args)
  }) as typeof JSON.parse)
  const realpathSpy = spyOn(fs, 'realpathSync').mockImplementation(((...args: unknown[]) => {
    counts.realpathSync += 1
    return (originalRealpath as unknown as (...values: unknown[]) => unknown)(...args)
  }) as typeof fs.realpathSync)
  const existsSpy = spyOn(fs, 'existsSync').mockImplementation(((...args: unknown[]) => {
    counts.existsSync += 1
    return (originalExists as unknown as (...values: unknown[]) => unknown)(...args)
  }) as typeof fs.existsSync)
  const lstatSpy = spyOn(fs, 'lstatSync').mockImplementation(((...args: unknown[]) => {
    counts.lstatSync += 1
    return (originalLstat as unknown as (...values: unknown[]) => unknown)(...args)
  }) as typeof fs.lstatSync)
  const readSpy = spyOn(fs, 'readFileSync').mockImplementation(((...args: unknown[]) => {
    counts.readFileSync += 1
    return (originalRead as unknown as (...values: unknown[]) => unknown)(...args)
  }) as typeof fs.readFileSync)
  // oxlint-disable-next-line no-extend-native
  Array.prototype.filter = function (this: unknown[], ...args: unknown[]) {
    counts.filterCalls += 1
    counts.filterElements += this.length
    return originalFilter.apply(this, args as never)
  } as typeof Array.prototype.filter
  // oxlint-disable-next-line no-extend-native
  Array.prototype.map = function (this: unknown[], ...args: unknown[]) {
    counts.mapCalls += 1
    counts.mapElements += this.length
    return originalMap.apply(this, args as never)
  } as typeof Array.prototype.map
  // oxlint-disable-next-line no-extend-native
  Array.prototype.some = function (this: unknown[], ...args: unknown[]) {
    counts.someCalls += 1
    counts.someElements += this.length
    return originalSome.apply(this, args as never)
  } as typeof Array.prototype.some
  let restored = false
  const restore = () => {
    if (restored) return
    restored = true
    parseSpy.mockRestore()
    realpathSpy.mockRestore()
    existsSpy.mockRestore()
    lstatSpy.mockRestore()
    readSpy.mockRestore()
    // oxlint-disable-next-line no-extend-native
    Array.prototype.filter = originalFilter
    // oxlint-disable-next-line no-extend-native
    Array.prototype.map = originalMap
    // oxlint-disable-next-line no-extend-native
    Array.prototype.some = originalSome
  }
  try {
    const value = await work()
    counts.prereqReads = (extras.reads?.() ?? 0) - (readsBefore ?? 0)
    counts.spawns = (extras.spawns?.() ?? 0) - (spawnsBefore ?? 0)
    return { value, counts }
  } finally {
    restore()
  }
}

export async function measureWarm(
  work: () => unknown,
  options: Readonly<{ warmup?: number; samples?: number }> = {}
): Promise<ExecutionWarmStats> {
  const warmup = options.warmup ?? 4
  const samples = options.samples ?? 18
  for (let index = 0; index < warmup; index += 1) await work()
  const timings: number[] = []
  for (let index = 0; index < samples; index += 1) {
    const start = performance.now()
    await work()
    timings.push(performance.now() - start)
  }
  timings.sort((left, right) => left - right)
  const at = (fraction: number) =>
    timings[Math.min(timings.length - 1, Math.floor(fraction * timings.length))]!
  return {
    median: at(0.5),
    p95: at(0.95),
    min: timings[0]!,
    max: timings.at(-1)!,
    samples,
  }
}

export async function benchmarkExecutionPaths(
  fixture: ExecutionPerformanceFixture,
  options: Readonly<{ warmup?: number; samples?: number }> = {}
): Promise<Record<string, ExecutionWarmStats>> {
  const stats: Record<string, ExecutionWarmStats> = {}
  stats['resolve.repoForBase'] = await measureWarm(
    () => repoForBase(fixture.repos, PERFORMANCE_PROJECT, fixture.baseRoot),
    options
  )
  const storedSession = {
    id: 'session-local',
    projectId: PERFORMANCE_PROJECT,
    hostId: PERFORMANCE_HOST_ID,
    executionMode: 'local' as const,
    worktreeId: 'primary-target',
    folderPath: fixture.baseRoot,
  }
  stats['resolve.storedSessionContext'] = await measureWarm(
    () => storedSessionContext(storedSession, PERFORMANCE_SCOPE, 'primary'),
    options
  )
  stats['readiness.mappingSnapshot'] = await measureWarm(
    () => fixture.prerequisiteMapping.read(PERFORMANCE_HOST_ID),
    options
  )
  stats['readiness.withPrerequisites'] = await measureWarm(
    () =>
      withPrerequisites(
        { mode: 'worktree', state: 'ready' },
        fixture.prerequisites,
        PERFORMANCE_HOST_ID
      ),
    options
  )
  stats['readiness.localCapability'] = await measureWarm(
    () => fixture.providers.local.capability(PERFORMANCE_FACTS),
    options
  )
  stats['readiness.worktreeCapability'] = await measureWarm(
    () => fixture.providers.worktree.capability(PERFORMANCE_FACTS),
    options
  )
  stats['provider.localPrepare'] = await measureWarm(
    () =>
      fixture.providers.local.prepare({
        sessionId: 'session-local',
        projectId: PERFORMANCE_PROJECT,
        hostId: PERFORMANCE_HOST_ID,
        basePath: fixture.baseRoot,
      }),
    options
  )
  stats['provider.localResume'] = await measureWarm(
    () => fixture.providers.local.resume(fixture.contexts.local),
    options
  )
  stats['provider.worktreeResume'] = await measureWarm(
    () => fixture.providers.worktree.resume(fixture.contexts.worktree),
    options
  )
  stats['provider.worktreeStop'] = await measureWarm(
    () => fixture.providers.worktree.stop(fixture.contexts.worktreeUnique),
    options
  )
  stats['environment.ownedUnique'] = await measureWarm(
    () => fixture.environment.owned(fixture.sessionUnique),
    options
  )
  stats['environment.ownedShared'] = await measureWarm(
    () => fixture.environment.owned(fixture.sessionShared),
    options
  )
  stats['environment.archiveShared'] = await measureWarm(
    () => fixture.environment.archive(fixture.sessionShared),
    options
  )
  stats['environment.readWork'] = await measureWarm(
    () => fixture.environment.readWork(fixture.sessionUnique),
    options
  )
  stats['parser.countWorktreeStatus'] = await measureWarm(
    () => countWorktreeStatus(fixture.statusOutput),
    options
  )
  stats['parser.porcelainPaths'] = await measureWarm(
    () => porcelainPaths(fixture.statusLines),
    options
  )
  stats['parser.stagedAndChanged'] = await measureWarm(
    () => stagedAndChanged(fixture.statusOutput),
    options
  )
  const quotedPath = '"caf\\303\\251/src/\\"quoted\\"\\tpath\\n.txt"'
  stats['parser.unquoteGitPath'] = await measureWarm(() => {
    for (let index = 0; index < 200; index += 1) unquoteGitPath(quotedPath)
  }, options)
  stats['combined.unchanged'] = await measureWarm(async () => {
    repoForBase(fixture.repos, PERFORMANCE_PROJECT, fixture.baseRoot)
    await fixture.providers.local.capability(PERFORMANCE_FACTS)
    await fixture.providers.worktree.capability(PERFORMANCE_FACTS)
    await fixture.providers.local.resume(fixture.contexts.local)
    await fixture.providers.worktree.resume(fixture.contexts.worktree)
    fixture.environment.owned(fixture.sessionUnique)
    fixture.environment.owned(fixture.sessionShared)
    countWorktreeStatus(fixture.statusOutput)
  }, options)
  return stats
}

/** Deterministic operation counts for the measured paths, after one warm call. */
export async function measureExecutionCounts(
  fixture: ExecutionPerformanceFixture
): Promise<Record<string, ExecutionOperationCounts>> {
  const out: Record<string, ExecutionOperationCounts> = {}
  const reads = () => fixture.counts.prerequisiteReads
  const git = () => fixture.counts.gitCalls
  const run = async (name: string, work: () => unknown, extras = { reads, spawns: git }) => {
    await work()
    out[name] = (await measureExecutionOperation(work, extras)).counts
  }
  const zero = { reads: () => 0, spawns: () => 0 }
  await run(
    'readiness.mappingSnapshot',
    () => fixture.prerequisiteMapping.read(PERFORMANCE_HOST_ID),
    { reads: () => 0, spawns: () => 0 }
  )
  await run('resolve.repoForBase', () =>
    repoForBase(fixture.repos, PERFORMANCE_PROJECT, fixture.baseRoot)
  )
  await run('readiness.withPrerequisites', () =>
    withPrerequisites(
      { mode: 'worktree', state: 'ready' },
      fixture.prerequisites,
      PERFORMANCE_HOST_ID
    )
  )
  await run('readiness.localCapability', () =>
    fixture.providers.local.capability(PERFORMANCE_FACTS)
  )
  await run('provider.localPrepare', () =>
    fixture.providers.local.prepare({
      sessionId: 'session-local',
      projectId: PERFORMANCE_PROJECT,
      hostId: PERFORMANCE_HOST_ID,
      basePath: fixture.baseRoot,
    })
  )
  await run(
    'provider.localResume',
    () => fixture.providers.local.resume(fixture.contexts.local),
    zero
  )
  await run(
    'provider.worktreeResume',
    () => fixture.providers.worktree.resume(fixture.contexts.worktree),
    zero
  )
  await run(
    'provider.worktreeStop',
    () => fixture.providers.worktree.stop(fixture.contexts.worktreeUnique),
    zero
  )
  await run('environment.ownedUnique', () => fixture.environment.owned(fixture.sessionUnique), zero)
  await run('environment.ownedShared', () => fixture.environment.owned(fixture.sessionShared), zero)
  await run(
    'environment.archiveShared',
    () => fixture.environment.archive(fixture.sessionShared),
    zero
  )
  await run('environment.readWork', () => fixture.environment.readWork(fixture.sessionUnique), {
    reads: () => 0,
    spawns: () => fixture.counts.gitCalls,
  })
  const parserRun = async (name: string, work: () => unknown) => {
    await work()
    out[name] = (await measureExecutionOperation(work)).counts
  }
  await parserRun('parser.countWorktreeStatus', () => countWorktreeStatus(fixture.statusOutput))
  await parserRun('parser.porcelainPaths', () => porcelainPaths(fixture.statusLines))
  await parserRun('parser.stagedAndChanged', () => stagedAndChanged(fixture.statusOutput))
  return out
}

export function formatWarmStats(entries: Record<string, ExecutionWarmStats>): string {
  return Object.entries(entries)
    .map(
      ([name, stats]) =>
        `${name.padEnd(32)} median=${stats.median.toFixed(3)}ms p95=${stats.p95.toFixed(3)}ms n=${stats.samples}`
    )
    .join('\n')
}

if (import.meta.main) {
  const fixture = await createExecutionPerformanceFixture()
  try {
    const stats = await benchmarkExecutionPaths(fixture)
    console.log(formatWarmStats(stats))
    console.log('\ncounts:')
    const counts = await measureExecutionCounts(fixture)
    for (const [name, entry] of Object.entries(counts))
      console.log(`${name.padEnd(32)} ${JSON.stringify(entry)}`)
  } finally {
    fixture.dispose()
  }
}
