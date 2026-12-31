// Large authority fixtures and operation counts for the project/session register.
// Hermetic: each fixture is a disposable SQLite store in a temp directory and a mock host.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DevAuthorityError } from '../shell/src/dev-runtime/authority'
import { createDurableSqliteStore } from '../shell/src/dev-runtime/host-store'
import { authorityStoreFile } from '../shell/src/dev-runtime/project-session/store-file'
import {
  registerProjectSessionRuntime,
  type ProjectSessionRuntime,
} from '../shell/src/dev-runtime/project-session/register'
import type {
  ArchiveRecord,
  DevCommand,
  DevRuntimePage,
  Project,
  RuntimeSession,
  Scope,
} from '../../../packages/types/src/dev-runtime'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const uuid = (prefix: string, index: number) =>
  `${prefix}0000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`

const compareIds = (left: { id: string }, right: { id: string }) =>
  left.id < right.id ? -1 : left.id > right.id ? 1 : 0

type OpCount = { calls: number; work: number }
type OpCounts = Record<string, OpCount>

const calls = (counts: OpCounts, name: string) => counts[name]?.calls ?? 0
const work = (counts: OpCounts, name: string) => counts[name]?.work ?? 0

/** Counts built-in JSON and array operations during one synchronous call. */
function countOperations(run: () => void): OpCounts {
  const counts: OpCounts = {}
  const bump = (name: string, amount = 0) => {
    const entry = (counts[name] ??= { calls: 0, work: 0 })
    entry.calls += 1
    entry.work += amount
  }
  const originalStringify = JSON.stringify
  const originalParse = JSON.parse
  const methods = [
    'map',
    'filter',
    'find',
    'findIndex',
    'some',
    'slice',
    'toSorted',
    'sort',
    'flatMap',
    'flat',
    'forEach',
    'reduce',
    'at',
  ] as const
  const originals = new Map<string, unknown>()
  const prototype = Array.prototype as unknown as Record<string, unknown>
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    bump('json.stringify')
    return originalStringify(...args)
  }) as typeof JSON.stringify
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    bump('json.parse')
    return originalParse(...args)
  }) as typeof JSON.parse
  for (const method of methods) {
    const original = prototype[method]
    originals.set(method, original)
    if (typeof original !== 'function') continue
    prototype[method] = function (this: unknown[], ...args: unknown[]) {
      const result = (original as (...input: unknown[]) => unknown).apply(this, args)
      const amount =
        method === 'slice'
          ? Array.isArray(result)
            ? result.length
            : 0
          : method === 'at'
            ? 0
            : this.length
      bump(`array.${method}`, amount)
      return result
    }
  }
  try {
    run()
  } finally {
    JSON.stringify = originalStringify
    JSON.parse = originalParse
    for (const [method, original] of originals) prototype[method] = original
  }
  return counts
}

function command(operation: DevCommand['operation'], body: unknown): DevCommand {
  return {
    schemaVersion: 1,
    operation,
    requestId: `request-${operation}`,
    nonce: 'test-nonce',
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    scope,
    capabilities: ['dev.session.read', 'dev.session.manage'],
    body,
  } as DevCommand
}

function provider(
  runtime: ProjectSessionRuntime,
  operation: keyof ProjectSessionRuntime['providers'] & string
) {
  const handler = runtime.providers[operation as DevCommand['operation']]
  if (!handler) throw new Error(`provider missing for ${operation}`)
  return handler
}

function listSessions(runtime: ProjectSessionRuntime, body: unknown) {
  return provider(
    runtime,
    'dev.session.list'
  )(command('dev.session.list', body)) as DevRuntimePage<RuntimeSession>
}

function listProjects(runtime: ProjectSessionRuntime) {
  return provider(
    runtime,
    'dev.project.list'
  )(command('dev.project.list', {})) as DevRuntimePage<Project>
}

function expectCode(run: () => unknown, code: DevAuthorityError['code']) {
  try {
    run()
  } catch (error) {
    if (error instanceof DevAuthorityError) {
      expect(error.code).toBe(code)
      return
    }
    throw error
  }
  throw new Error(`expected DevAuthorityError ${code}`)
}

type Fixture = Readonly<{
  dataDir: string
  projectIds: readonly string[]
  repoIds: readonly string[]
  bookmarks: readonly string[]
  worktreeIds: readonly string[]
  projects: readonly Project[]
  sessions: readonly RuntimeSession[]
  archiveRecords: readonly ArchiveRecord[]
  latestArchivedAt: ReadonlyMap<string, string>
  cleanup(): void
}>

function makeFixture(
  options: Readonly<{ projects?: number; sessions?: number; worktrees?: number }> = {}
): Fixture {
  const projectCount = options.projects ?? 150
  const sessionCount = options.sessions ?? 900
  const worktreeCount = options.worktrees ?? 10
  const projectIds = Array.from({ length: projectCount }, (_, index) => uuid('a', index + 1))
  const repoIds = Array.from({ length: projectCount }, (_, index) => uuid('c', index + 1))
  const bookmarks = Array.from({ length: projectCount }, (_, index) => uuid('d', index + 1))
  const worktreeIds = Array.from({ length: worktreeCount }, (_, index) => uuid('e', index + 1))
  const bindings = projectIds.map((projectId, index) => ({
    projectId,
    repoIds: [repoIds[index]!],
    repos: [
      {
        repoId: repoIds[index]!,
        rootBookmarkId: bookmarks[index]!,
        canonicalRoot: `/tmp/adea-fixture/repo-${index}`,
      },
    ],
    lifecycle: 'ready' as const,
    version: 1,
  }))
  const projects: Project[] = bindings.map((binding) => ({
    id: binding.projectId,
    scope,
    repoIds: binding.repoIds,
    repos: binding.repos,
    lifecycle: binding.lifecycle,
    version: binding.version,
  }))
  const sessions = Array.from({ length: sessionCount }, (_, index) => ({
    id: uuid('b', ((index * 7919) % 0xfffffff) + 1),
    scope,
    projectId: projectIds[index % projectCount]!,
    repoId: repoIds[index % projectCount]!,
    worktreeId: worktreeIds[index % worktreeCount]!,
    displayName: `Session ${index}`,
    lifecycle: 'ready' as const,
    archived: index % 5 === 0,
    hasActivity: true,
    projection: 'structured' as const,
    generation: 1,
    version: 1,
  }))
  const seen = new Set<string>()
  for (let index = 0; index < sessions.length; index += 1) {
    while (seen.has(sessions[index]!.id)) sessions[index]!.id = uuid('b', index + 1)
    seen.add(sessions[index]!.id)
  }
  const archiveRecords: ArchiveRecord[] = []
  const latestArchivedAt = new Map<string, string>()
  for (const session of sessions) {
    if (!session.archived) continue
    const older = new Date(1_700_000_000_000 + archiveRecords.length * 1000).toISOString()
    const newer = new Date(1_700_000_000_000 + archiveRecords.length * 1000 + 500).toISOString()
    for (const archivedAt of [older, newer]) {
      const record: ArchiveRecord = {
        id: uuid('f', archiveRecords.length + 1),
        scope,
        runtimeSessionId: session.id,
        worktreeId: session.worktreeId,
        state: 'archived',
        archivedAt,
        archivedBy: 'desktop-owner',
        generation: 1,
      }
      archiveRecords.push(record)
      latestArchivedAt.set(session.id, archivedAt)
    }
  }
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-ops-'))
  const store = createDurableSqliteStore({
    file: authorityStoreFile(dataDir, scope),
    schemaVersion: 3,
    readableSchemaVersions: [2],
    label: 'project/session authority',
    scope,
  })
  store.save([
    {
      scope,
      projects: bindings,
      sessions: [],
      archiveRecords,
      sessionCreates: [],
    },
  ])
  store.commit({ upserts: sessions.map((session) => ({ id: session.id, value: session })) })
  return {
    dataDir,
    projectIds,
    repoIds,
    bookmarks,
    worktreeIds,
    projects,
    sessions,
    archiveRecords,
    latestArchivedAt,
    cleanup: () => rmSync(dataDir, { recursive: true, force: true }),
  }
}

const openRuntime = (dataDir: string) =>
  registerProjectSessionRuntime({
    authority: { registerCommandProvider() {} },
    dataDir,
    scope,
  })

describe('project/session register large-fixture behavior', () => {
  test('unchanged refresh preserves ordering, filters, status and archive metadata within bounded operations', () => {
    const fixture = makeFixture()
    try {
      const runtime = openRuntime(fixture.dataDir)
      const sorted = fixture.sessions.toSorted(compareIds)
      const live = sorted.filter((session) => !session.archived)
      const archived = sorted.filter((session) => session.archived)

      // Project list/get keep insertion order and project identity.
      expect(listProjects(runtime).items).toEqual(fixture.projects)
      const targetProject = fixture.projects[10]!
      expect(
        provider(
          runtime,
          'dev.project.get'
        )(command('dev.project.get', { projectId: targetProject.id }))
      ).toEqual(targetProject)

      // Every live page concatenates in exact code-unit id order with a keyset cursor.
      const liveIds: string[] = []
      let cursor: string | undefined
      do {
        const page = listSessions(runtime, {
          archived: false,
          limit: 137,
          ...(cursor === undefined ? {} : { cursor }),
        })
        liveIds.push(...page.items.map((session) => session.id))
        cursor = page.nextCursor
      } while (cursor !== undefined)
      expect(liveIds).toEqual(live.map((session) => session.id))

      // Archive pages carry the latest archivedAt per session.
      const archivedPage = listSessions(runtime, { archived: true, limit: 50 })
      expect(archivedPage.items.map((session) => session.id)).toEqual(
        archived.slice(0, 50).map((session) => session.id)
      )
      for (const item of archivedPage.items) {
        expect(item.archivedAt).toBe(fixture.latestArchivedAt.get(item.id))
      }

      // Project/worktree filters apply before pagination and preserve id ordering.
      const filteredBody = {
        projectId: fixture.projectIds[6]!,
        worktreeId: fixture.worktreeIds[6]!,
        archived: false,
        limit: 50,
      }
      const filteredExpected = sorted.filter(
        (session) =>
          session.projectId === filteredBody.projectId &&
          session.worktreeId === filteredBody.worktreeId &&
          !session.archived
      )
      expect(filteredExpected.length).toBeGreaterThan(0)
      expect(listSessions(runtime, filteredBody).items.map((session) => session.id)).toEqual(
        filteredExpected.map((session) => session.id)
      )

      // A single named session lists alone; a missing id lists nothing.
      const singled = live[10]!
      expect(
        listSessions(runtime, {
          runtimeSessionId: singled.id,
          archived: false,
          limit: 50,
        }).items.map((session) => session.id)
      ).toEqual([singled.id])
      expect(listSessions(runtime, { runtimeSessionId: uuid('9', 99), limit: 50 }).items).toEqual(
        []
      )
      expect(
        provider(
          runtime,
          'dev.session.get'
        )(command('dev.session.get', { runtimeSessionId: singled.id }))
      ).toEqual(singled)

      // Read-only side projections keep record order and exact views.
      expect(runtime.localSessions().map((session) => session.id)).toEqual(
        fixture.sessions.map((session) => session.id)
      )
      expect(runtime.workspaceDeletionBlockers()).toEqual(
        fixture.sessions
          .filter((session) => !session.archived && session.lifecycle === 'ready')
          .map((session) => session.id)
      )
      const repoId = fixture.repoIds[7]!
      expect(runtime.findRepoBindings(repoId)).toEqual([
        {
          repoId,
          rootBookmarkId: fixture.bookmarks[7]!,
          canonicalRoot: '/tmp/adea-fixture/repo-7',
          projectId: fixture.projectIds[7]!,
        },
      ])

      // Warm reads do not serialize, parse, filter, sort, find or copy the whole inventory.
      const liveOps = countOperations(() => listSessions(runtime, { archived: false, limit: 50 }))
      expect(calls(liveOps, 'json.stringify')).toBe(0)
      expect(calls(liveOps, 'json.parse')).toBe(0)
      expect(calls(liveOps, 'array.filter')).toBe(0)
      expect(calls(liveOps, 'array.toSorted')).toBe(0)
      expect(calls(liveOps, 'array.sort')).toBe(0)
      expect(calls(liveOps, 'array.find')).toBe(0)
      expect(work(liveOps, 'array.map')).toBeLessThanOrEqual(50)

      const archivedOps = countOperations(() =>
        listSessions(runtime, { archived: true, limit: 50 })
      )
      expect(calls(archivedOps, 'json.stringify')).toBe(0)
      expect(calls(archivedOps, 'array.filter')).toBe(0)
      expect(calls(archivedOps, 'array.toSorted')).toBe(0)
      expect(work(archivedOps, 'array.map')).toBeLessThanOrEqual(50)

      const filteredOps = countOperations(() => listSessions(runtime, filteredBody))
      expect(calls(filteredOps, 'array.filter')).toBe(0)
      expect(calls(filteredOps, 'array.toSorted')).toBe(0)
      expect(work(filteredOps, 'array.map')).toBeLessThanOrEqual(filteredExpected.length)

      const sessionGetOps = countOperations(() =>
        provider(
          runtime,
          'dev.session.get'
        )(command('dev.session.get', { runtimeSessionId: singled.id }))
      )
      expect(calls(sessionGetOps, 'array.find')).toBe(0)
      expect(work(sessionGetOps, 'array.find')).toBe(0)

      const projectGetOps = countOperations(() =>
        provider(
          runtime,
          'dev.project.get'
        )(command('dev.project.get', { projectId: targetProject.id }))
      )
      expect(calls(projectGetOps, 'array.find')).toBe(0)
      expect(work(projectGetOps, 'array.map')).toBe(0)

      const repoOps = countOperations(() => runtime.findRepoBindings(repoId))
      expect(calls(repoOps, 'array.flatMap')).toBe(0)
      expect(work(repoOps, 'array.map')).toBeLessThanOrEqual(1)

      const blockers = runtime.workspaceDeletionBlockers()
      const blockerOps = countOperations(() => runtime.workspaceDeletionBlockers())
      expect(calls(blockerOps, 'array.filter')).toBe(0)
      expect(calls(blockerOps, 'array.map')).toBe(0)
      expect(work(blockerOps, 'array.slice')).toBeLessThanOrEqual(blockers.length)

      const listProjectsOps = countOperations(() => listProjects(runtime))
      expect(work(listProjectsOps, 'array.map')).toBeLessThanOrEqual(fixture.projects.length)

      // Reopening unchanged validation does not serialize every stored scope again.
      const openOps = countOperations(() => {
        openRuntime(fixture.dataDir)
      })
      expect(calls(openOps, 'json.stringify')).toBeLessThanOrEqual(4)
      expect(calls(openOps, 'json.parse')).toBeLessThanOrEqual(fixture.sessions.length + 8)
      expect(work(openOps, 'array.map')).toBeLessThanOrEqual(
        fixture.sessions.length + fixture.projects.length
      )
      expect(calls(openOps, 'array.find')).toBe(0)

      // A project update no longer reprojects every project or rescans every session.
      const before = listProjects(runtime).items[0]!
      const upsertOps = countOperations(() => {
        runtime.upsertProject({ ...before, version: before.version + 1 })
      })
      expect(calls(upsertOps, 'array.filter')).toBe(0)
      expect(work(upsertOps, 'array.map')).toBeLessThanOrEqual(fixture.projects.length)
      expect(
        provider(runtime, 'dev.project.get')(command('dev.project.get', { projectId: before.id }))
      ).toMatchObject({ id: before.id, version: before.version + 1 })
    } finally {
      fixture.cleanup()
    }
  }, 30_000)

  test('cached views invalidate across archive, rename, unarchive, delete, project and repo mutations', () => {
    const fixture = makeFixture({ projects: 5, sessions: 30, worktrees: 3 })
    try {
      const runtime = openRuntime(fixture.dataDir)
      const project = fixture.projects[0]!
      const live = fixture.sessions.toSorted(compareIds).find((session) => !session.archived)!
      const archive = provider(runtime, 'dev.session.archive')
      const rename = provider(runtime, 'dev.session.rename')
      const unarchive = provider(runtime, 'dev.session.unarchive')
      const remove = provider(runtime, 'dev.session.delete')
      const getSession = provider(runtime, 'dev.session.get')

      // Warm every derived view.
      expect(listSessions(runtime, { archived: false, limit: 50 }).items).toHaveLength(24)
      expect(runtime.workspaceDeletionBlockers()).toContain(live.id)
      expect(listProjects(runtime).items).toHaveLength(5)

      const archived = archive(
        command('dev.session.archive', {
          runtimeSessionId: live.id,
          expectedGeneration: live.generation,
          reason: 'operations test',
        })
      ) as ArchiveRecord
      expect(archived.state).toBe('archived')
      expect(
        listSessions(runtime, { archived: false, limit: 50 }).items.map((s) => s.id)
      ).not.toContain(live.id)
      const archivedPage = listSessions(runtime, { archived: true, limit: 50 })
      const archivedItem = archivedPage.items.find((session) => session.id === live.id)
      expect(archivedItem?.archivedAt).toBe(archived.archivedAt)
      expect(runtime.workspaceDeletionBlockers()).not.toContain(live.id)

      const renamed = rename(
        command('dev.session.rename', {
          runtimeSessionId: live.id,
          expectedGeneration: live.generation,
          displayName: '  Renamed   session  ',
        })
      ) as RuntimeSession
      expect(renamed.displayName).toBe('Renamed session')
      expect(
        listSessions(runtime, { archived: true, limit: 50 }).items.find((s) => s.id === live.id)
          ?.displayName
      ).toBe('Renamed session')
      expect(
        (getSession(command('dev.session.get', { runtimeSessionId: live.id })) as RuntimeSession)
          .displayName
      ).toBe('Renamed session')

      unarchive(
        command('dev.session.unarchive', {
          runtimeSessionId: live.id,
          expectedGeneration: live.generation,
        })
      )
      expect(listSessions(runtime, { archived: false, limit: 50 }).items).toContainEqual(
        expect.objectContaining({ id: live.id, archived: false })
      )
      expect(
        listSessions(runtime, { archived: true, limit: 50 }).items.map((s) => s.id)
      ).not.toContain(live.id)
      expect(runtime.workspaceDeletionBlockers()).toContain(live.id)

      // Delete requires archiving; deleting one session updates the archive metadata view.
      archive(
        command('dev.session.archive', {
          runtimeSessionId: live.id,
          expectedGeneration: live.generation,
        })
      )
      remove(
        command('dev.session.delete', {
          runtimeSessionId: live.id,
          expectedGeneration: live.generation,
        })
      )
      expectCode(
        () => getSession(command('dev.session.get', { runtimeSessionId: live.id })),
        'not_found'
      )
      const remainingArchived = fixture.sessions.find(
        (session) => session.archived && session.id !== live.id
      )!
      expect(
        listSessions(runtime, { archived: true, limit: 50 }).items.find(
          (session) => session.id === remainingArchived.id
        )?.archivedAt
      ).toBe(fixture.latestArchivedAt.get(remainingArchived.id))

      // Project and repository mutations invalidate project/root/repo indexes.
      runtime.addLocalRepo({
        projectId: project.id,
        rootBookmarkId: uuid('d', 9001),
        canonicalRoot: '/tmp/adea-fixture/extra',
      })
      const updated = provider(
        runtime,
        'dev.project.get'
      )(command('dev.project.get', { projectId: project.id })) as Project
      expect(updated.repoIds).toHaveLength(2)
      expect(updated.version).toBe(project.version + 1)
      const newRepoId = updated.repoIds[1]!
      expect(runtime.findRepoBindings(newRepoId)).toEqual([
        {
          repoId: newRepoId,
          rootBookmarkId: uuid('d', 9001),
          canonicalRoot: '/tmp/adea-fixture/extra',
          projectId: project.id,
        },
      ])
      expectCode(
        () =>
          runtime.addLocalRepo({
            projectId: fixture.projects[1]!.id,
            rootBookmarkId: uuid('d', 9001),
            canonicalRoot: '/tmp/adea-fixture/other',
          }),
        'identity_mismatch'
      )
      expect(
        (
          provider(
            runtime,
            'dev.project.get'
          )(command('dev.project.get', { projectId: fixture.projects[1]!.id })) as Project
        ).repoIds
      ).toEqual(fixture.projects[1]!.repoIds)
    } finally {
      fixture.cleanup()
    }
  }, 30_000)

  test('scope validation still fails closed on reordered or extra keys and validates remote history in one pass', () => {
    const localSession = (id: string, sessionScope: unknown): RuntimeSession =>
      ({
        id,
        scope: sessionScope,
        projectId: uuid('a', 1),
        repoId: uuid('c', 1),
        worktreeId: uuid('e', 1),
        lifecycle: 'ready',
        archived: false,
        projection: 'structured',
        generation: 1,
        version: 1,
      }) as RuntimeSession
    const remote = (id: string, ownerInstanceId: string) => ({
      kind: 'control_plane_remote' as const,
      id,
      scope,
      lifecycle: 'active' as const,
      archived: false,
      projection: 'remote_read_only' as const,
      generation: 1,
      version: 1,
      remote: {
        intentId: scope.accountId,
        delegationId: 'dlg_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        childExecutionId: 'exe_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        childAttemptId: 'att_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        runtimeConnectionId: 'rtc_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        nativeSessionId: 'ses_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        ownerInstanceId,
      },
    })
    const seed = (
      sessions: readonly unknown[],
      history?: readonly { sessionId: string; ownerInstanceIds: readonly string[] }[]
    ) => {
      const dataDir = mkdtempSync(join(tmpdir(), 'adea-ps-scope-'))
      const store = createDurableSqliteStore({
        file: authorityStoreFile(dataDir, scope),
        schemaVersion: 3,
        readableSchemaVersions: [2],
        label: 'project/session authority',
        scope,
      })
      store.save([
        {
          scope,
          projects: [],
          sessions: [],
          archiveRecords: [],
          sessionCreates: [],
          ...(history === undefined ? {} : { remoteOwnerHistory: history }),
        },
      ])
      store.commit({
        upserts: sessions.map((value) => ({ id: (value as { id: string }).id, value })),
      })
      return dataDir
    }

    for (const badScope of [
      {
        workspaceId: scope.workspaceId,
        accountId: scope.accountId,
        runtimeNodeId: scope.runtimeNodeId,
      },
      { ...scope, extra: 'not allowed' },
    ]) {
      const dataDir = seed([localSession(uuid('b', 1), badScope)])
      try {
        expectCode(() => openRuntime(dataDir), 'corrupt_state')
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    }

    const remoteSessions = Array.from({ length: 30 }, (_, index) =>
      remote(uuid('9', index + 1), uuid('8', index + 1))
    )
    const history = remoteSessions.map((session, index) => ({
      sessionId: session.id,
      ownerInstanceIds: [uuid('7', index + 1)],
    }))
    const localSessions = Array.from({ length: 60 }, (_, index) =>
      localSession(uuid('b', index + 1), scope)
    )
    const remoteData = seed([...localSessions, ...remoteSessions], history)
    try {
      const openOps = countOperations(() => {
        openRuntime(remoteData)
      })
      // History lookup is indexed, not a find over every session per history row.
      expect(calls(openOps, 'array.find')).toBe(0)
      expect(calls(openOps, 'json.stringify')).toBeLessThanOrEqual(4)
      const runtime = openRuntime(remoteData)
      expect(runtime.localSessions().map((session) => session.id)).toEqual(
        localSessions.map((session) => session.id)
      )
      expect(runtime.getRemoteSession(remoteSessions[0]!.id)).toMatchObject({
        id: remoteSessions[0]!.id,
        lifecycle: 'disconnected',
      })
    } finally {
      rmSync(remoteData, { recursive: true, force: true })
    }

    const invalidHistory = seed(
      [remote(uuid('9', 1), uuid('8', 1))],
      [{ sessionId: uuid('9', 1), ownerInstanceIds: [uuid('8', 1)] }]
    )
    try {
      expectCode(() => openRuntime(invalidHistory), 'corrupt_state')
    } finally {
      rmSync(invalidHistory, { recursive: true, force: true })
    }
  }, 30_000)
})
