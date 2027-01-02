// Hermetic host-path bounds for the Dev Runtime composition root (`index.ts`):
// unchanged working state parsed once, external writes and revocations seen on
// the next request, and the wire behavior (list shapes, refusal codes, statuses)
// unchanged. Uses a real channel authority, identity authority and composition
// root over seeded durable stores and a scripted command runner.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import * as nodeFs from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { deviceFolderHostId, type Scope } from '../../../packages/types/src/dev-runtime'
import { createOwnerApprovalVerifier } from '../shell/src/dev-runtime/authority'
import {
  INTERNAL_DISPATCH_MARKER,
  createChannelAuthority,
} from '../shell/src/dev-runtime/channel/authority'
import { createDesktopIdentityAuthority } from '../shell/src/dev-runtime/channel/identity'
import { createChannelGateway } from '../shell/src/dev-runtime/channel/server'
import { createDevRuntimeHost, type DevRuntimeHost } from '../shell/src/dev-runtime'
import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createRepoRegistryStore } from '../shell/src/dev-runtime/repos/registry-store'
import { projectFoldersPath } from '../shell/src/dev-runtime/projects/project-folders'
import { projectInstancesPath } from '../shell/src/dev-runtime/projects/project-instances'
import { authorityStoreFile } from '../shell/src/dev-runtime/project-session/store-file'
import { controlGrantsPath } from '../shell/src/pi-device/control-grants'
import { HARNESS_RUNS_FILE } from '../shell/src/dev-runtime/harness/runs'
import { createCachedHarnessHistory } from '../shell/src/dev-runtime/index-hot-paths'
import { commandFor } from './fixtures/dev-runtime-commands'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const OTHER_SCOPE: Scope = { ...SCOPE, workspaceId: '00000000-0000-4000-8000-000000000099' }
const SESSION = {
  credential: 'c'.repeat(43),
  sessionId: 'sess-index-perf-0000-0001',
  expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
}
const idOf = (prefix: number, index: number) =>
  `00000000-0000-4000-8000-${String(prefix).padStart(4, '0')}${String(index).padStart(8, '0')}`
const REPO_COUNT = 40
const WORKTREES_PER_REPO = 4
const SESSION_COUNT = 60
const RUN_COUNT = 40
const GRANT_COUNT = 128
const SSH_PROJECT = idOf(3, REPO_COUNT + 2)
const MISSING_WORKTREE = 'missing-worktree'

type HostFixture = {
  dataDir: string
  host: DevRuntimeHost
  authority: ReturnType<typeof createChannelAuthority>
  peer: NonNullable<DevRuntimeHost['directPeerDev']>
  worktreeFile: string
  foldersFile: string
  instancesFile: string
  dbFile: string
  runsFile: string
  grantsFile: string
  worktrees: Array<Record<string, unknown>>
  grants: Array<Record<string, unknown>>
  caller: {
    peerId: string
    peerLabel: string
    access: 'full'
  }
  presentCaller: {
    peerId: string
    peerLabel: string
    access: 'full'
  }
}

function seedRun(index: number, state: string, liveTerminal = false) {
  return {
    id: idOf(6, index),
    scope: SCOPE,
    runtimeSessionId: idOf(5, index % SESSION_COUNT),
    terminalId: liveTerminal ? 'tty-live-0000-0001' : `tty-${index}`,
    installationId: idOf(7, index),
    agentProfile: {
      id: 'default',
      version: 1,
      displayName: 'Default',
      capabilityPolicyVersion: 1,
    },
    state,
    generation: 1,
    startedAt: '2026-01-01T00:00:00.000Z',
    ...(state === 'completed' ? { finishedAt: '2026-01-01T00:01:00.000Z' } : {}),
    version: 1,
  }
}

async function bootFixture(): Promise<HostFixture> {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-index-host-perf-'))
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }))
  const stateDir = join(dataDir, 'desktop-state')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(stateDir, 'device.key'), randomBytes(32), { mode: 0o600 })
  const repoDir = join(dataDir, 'fixture-repo')
  mkdirSync(repoDir, { recursive: true })
  const serveDir = join(dataDir, 'serve')
  mkdirSync(serveDir, { recursive: true })

  const repos: Array<Record<string, unknown>> = []
  for (let index = 0; index < REPO_COUNT + 5; index += 1) {
    const foreign = index >= REPO_COUNT
    repos.push({
      id: idOf(1, index),
      scope: foreign ? OTHER_SCOPE : SCOPE,
      kind: 'git',
      lifecycle: 'ready',
      canonicalRoot: repoDir,
      rootIdentity: { mtimeNs: '1', size: '1' },
      rootBookmarkId: idOf(2, index),
      gitCommonDirIdentity: { mtimeNs: '1', size: '1' },
      remote: foreign
        ? `https://example.com/foreign/${index}.git`
        : `https://github.com/org/repo-${index}.git`,
      defaultRef: 'refs/heads/main',
      projectIds: [idOf(3, index)],
      version: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
  }
  createRepoRegistryStore(dataDir).save(repos as never)

  const worktrees: Array<Record<string, unknown>> = []
  for (let index = 0; index < REPO_COUNT; index += 1) {
    for (let slot = 0; slot < WORKTREES_PER_REPO; slot += 1) {
      const worktreeIndex = index * WORKTREES_PER_REPO + slot
      worktrees.push({
        id: idOf(4, worktreeIndex),
        scope: SCOPE,
        projectId: idOf(3, index),
        repoId: idOf(1, index),
        kind: slot === 0 ? 'primary' : 'managed',
        name: `fixture-${worktreeIndex}`,
        canonicalRoot: repoDir,
        rootIdentity: { mtimeNs: '1', size: '1' },
        provenance: 'adea',
        lifecycle: 'ready',
        bootstrap: { state: 'not_started' },
        archived: false,
        generation: 1,
        version: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      })
    }
  }
  // A foreign-scope record named like the missing-looking test id must never resolve here.
  worktrees.push({
    ...worktrees[0],
    id: 'foreign-worktree',
    scope: OTHER_SCOPE,
  })
  const worktreeFile = join(dataDir, 'dev-runtime', 'worktrees', 'worktrees.json')
  mkdirSync(dirname(worktreeFile), { recursive: true, mode: 0o700 })
  writeFileSync(
    worktreeFile,
    JSON.stringify({
      schemaVersion: 1,
      savedAt: '2026-01-01T00:00:00.000Z',
      records: worktrees,
    })
  )

  const runsFile = join(dataDir, HARNESS_RUNS_FILE)
  mkdirSync(dirname(runsFile), { recursive: true, mode: 0o700 })
  const runs = Array.from({ length: RUN_COUNT }, (_, index) =>
    seedRun(index, index === RUN_COUNT - 1 ? 'working' : 'completed', index === RUN_COUNT - 1)
  )
  writeFileSync(
    runsFile,
    `${JSON.stringify({ format: 'adea.harness-runs', version: 1 })}\n${runs
      .map((run) => JSON.stringify({ put: run }))
      .join('\n')}\n`
  )

  const grants: Array<Record<string, unknown>> = []
  for (let index = 0; index < GRANT_COUNT - 1; index += 1) {
    grants.push({
      id: idOf(8, index),
      peerId: `key:peer-${index}`,
      peerLabel: `Peer ${index}`,
      workspaceId: SCOPE.workspaceId,
      access: 'full',
      direction: 'both',
      via: 'direct',
      grantedAt: '2026-01-01T00:00:00.000Z',
      revokedAt: '2026-01-02T00:00:00.000Z',
    })
  }
  grants.push({
    id: idOf(8, GRANT_COUNT - 1),
    peerId: 'key:peer-present',
    peerLabel: 'Present peer',
    workspaceId: SCOPE.workspaceId,
    access: 'full',
    direction: 'both',
    via: 'direct',
    grantedAt: '2026-01-03T00:00:00.000Z',
  })
  const grantsFile = controlGrantsPath(serveDir)
  mkdirSync(dirname(grantsFile), { recursive: true, mode: 0o700 })
  writeFileSync(
    grantsFile,
    JSON.stringify({ version: 1, grants, migrated: [`direct:${SCOPE.workspaceId}`] }),
    { mode: 0o600 }
  )

  const foldersFile = projectFoldersPath(dataDir, SCOPE)
  const instancesFile = projectInstancesPath(dataDir, SCOPE)
  const dbFile = authorityStoreFile(dataDir, SCOPE)
  mkdirSync(dirname(foldersFile), { recursive: true, mode: 0o700 })
  writeFileSync(
    foldersFile,
    JSON.stringify({
      schemaVersion: 1,
      folders: [
        {
          id: idOf(9, 1),
          projectId: SSH_PROJECT,
          hostId: 'ssh:box-a',
          path: '/remote/project',
          addedAt: '2026-01-01T00:00:00.000Z',
          rootId: idOf(10, 1),
        },
      ],
    })
  )

  const identity = createDesktopIdentityAuthority({
    dataDir,
    readSession: () => SESSION,
    verifier: {
      async verifySession() {
        return [SCOPE.workspaceId]
      },
      async verifyNodeEligibility() {},
    },
  })
  const authority = createChannelAuthority({
    shellHost: '127.0.0.1',
    shellOrigin: 'http://127.0.0.1:4799',
    authorizeCommand: async (command) => {
      identity.assertCommandScope(command.scope)
      await identity.ensureNodeEligible()
    },
  })
  const gateway = createChannelGateway({
    authority,
    invoke: async () => ({ ok: true, value: null }),
    shellOrigin: 'http://127.0.0.1:4799',
  })
  await identity.bind({ session: SESSION, claimed: SCOPE })
  const host = createDevRuntimeHost({
    authority,
    gateway,
    dataDir,
    scope: identity.currentScope(),
    identity,
    approvalVerifier: createOwnerApprovalVerifier({ dataDir }),
    credentialStore: createInMemoryVaultKeyStore(),
    runtimeRoot: join(dataDir, 'dev-runtime', 'runtime'),
    runGh: async () => ({ exitCode: 0, stdout: '[]', stderr: '' }),
    runGlab: async () => ({ exitCode: 0, stdout: '[]', stderr: '' }),
    runLsof: () => Promise.resolve(''),
    resolveDns: () => Promise.resolve([]),
    runResourceCommand: async () => ({
      exitCode: 0,
      stdout: '',
      timedOut: false,
      truncated: false,
      spawnFailed: false,
    }),
    serveDataDir: serveDir,
    peerDevBridge: false,
    keepInventoryFresh: false,
  })
  cleanups.push(() => host.dispose())

  const projectSession = host.projectSession!
  for (let index = 0; index < REPO_COUNT; index += 1) {
    projectSession.upsertProject({
      id: idOf(3, index),
      scope: SCOPE,
      repoIds: [idOf(1, index)],
      repos: [{ repoId: idOf(1, index), rootBookmarkId: idOf(2, index), canonicalRoot: repoDir }],
      lifecycle: 'ready',
      version: 1,
    })
  }
  projectSession.upsertProject({
    id: SSH_PROJECT,
    scope: SCOPE,
    repoIds: [],
    lifecycle: 'ready',
    version: 1,
  })
  for (let index = 0; index < SESSION_COUNT; index += 1) {
    const projectIndex = index % REPO_COUNT
    const worktreeIndex = projectIndex * WORKTREES_PER_REPO + (index % WORKTREES_PER_REPO)
    projectSession.upsertSession({
      id: idOf(5, index),
      scope: SCOPE,
      projectId: idOf(3, projectIndex),
      repoId: idOf(1, projectIndex),
      worktreeId: idOf(4, worktreeIndex),
      lifecycle: 'ready',
      archived: false,
      hasActivity: false,
      projection: 'structured',
      generation: 1,
      version: 1,
      hostId: deviceFolderHostId(SCOPE.runtimeNodeId),
      executionMode: 'local',
    })
  }
  await host.harness?.reconciled.catch(() => {})
  await new Promise((resolve) => setTimeout(resolve, 20))
  const peer = host.directPeerDev
  if (!peer) throw new Error('the fixture needs the direct peer host')
  return {
    dataDir,
    host,
    authority,
    peer,
    worktreeFile,
    foldersFile,
    instancesFile,
    dbFile,
    runsFile,
    grantsFile,
    worktrees,
    grants,
    caller: { peerId: 'key:peer-absent', peerLabel: 'Absent', access: 'full' },
    presentCaller: { peerId: 'key:peer-present', peerLabel: 'Present', access: 'full' },
  }
}

const TARGET_FILE_MARKERS = [
  'project-folders/folders-',
  'project-instances/instances-',
  'repos/registry.json',
  'worktrees/worktrees.json',
  'harness/runs.jsonl',
  'harness/runs.json',
  'control-grants.json',
]
const isTargetFile = (path: unknown) =>
  typeof path === 'string' &&
  TARGET_FILE_MARKERS.some((marker) => path.endsWith(marker) || path.includes(marker))
const originalReadFile = nodeFs.readFileSync
const originalSome = Array.prototype.some

async function targetReadsDuring(run: () => Promise<unknown>): Promise<string[]> {
  const reads: string[] = []
  const spy = spyOn(nodeFs, 'readFileSync').mockImplementation(((
    path: unknown,
    ...rest: unknown[]
  ) => {
    if (isTargetFile(path)) reads.push(String(path))
    return (originalReadFile as (...args: unknown[]) => unknown)(path, ...rest)
  }) as never)
  try {
    await run()
  } finally {
    spy.mockRestore()
  }
  return reads
}

const stats = (values: readonly number[]) => {
  const sorted = values.toSorted((left, right) => left - right)
  const at = (fraction: number) =>
    sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1))]!
  return { medianMs: at(0.5), p95Ms: at(0.95) }
}

async function warmTiming(run: () => Promise<unknown>) {
  for (let index = 0; index < 3; index += 1) await run()
  const durations: number[] = []
  for (let index = 0; index < 15; index += 1) {
    const started = performance.now()
    await run()
    durations.push(performance.now() - started)
  }
  return stats(durations)
}

describe('dev runtime host index hot paths', () => {
  test('unchanged repeats keep bounded reads; external changes and revocations are seen at once', async () => {
    const fixture = await bootFixture()
    const { peer, authority, caller, presentCaller } = fixture

    // Peer project list: the SSH-only project is filtered out; repeated reach checks read fresh folders.
    const projectList = () => peer({ v: 1, operation: 'dev.project.list', body: {} }, caller)
    const first = await projectList()
    expect(first.status).toBe(200)
    const firstReply = first.body as { ok: boolean; value: { items: Array<{ id: string }> } }
    expect(firstReply.ok).toBe(true)
    expect(firstReply.value.items).toHaveLength(REPO_COUNT)
    expect(firstReply.value.items.some((item) => item.id === SSH_PROJECT)).toBe(false)
    await projectList()
    const projectReads = await targetReadsDuring(projectList)
    expect(projectReads).toContain(fixture.foldersFile)
    expect(
      projectReads.every((path) => path === fixture.foldersFile || path === fixture.instancesFile)
    ).toBe(true)

    // Removing the SSH folder entry invalidates the folder view: the project lists immediately.
    writeFileSync(fixture.foldersFile, JSON.stringify({ schemaVersion: 1, folders: [] }))
    const second = await projectList()
    const secondReply = second.body as { ok: boolean; value: { items: Array<{ id: string }> } }
    expect(secondReply.ok).toBe(true)
    expect(secondReply.value.items).toHaveLength(REPO_COUNT + 1)
    expect(secondReply.value.items.some((item) => item.id === SSH_PROJECT)).toBe(true)

    // Worktree lookup reads the durable registry once per dispatch, even when metadata is unchanged.
    const gitMissing = commandFor(
      'dev.git.status',
      SCOPE,
      { worktreeId: MISSING_WORKTREE, limit: 1 },
      { resource: { kind: 'worktree', id: MISSING_WORKTREE, generation: 1 } }
    )
    const dispatchGit = () => authority.dispatchLocal(INTERNAL_DISPATCH_MARKER, { ...gitMissing })
    expect((await dispatchGit()) as { ok: boolean; error?: { code: string } }).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    })
    expect(await targetReadsDuring(dispatchGit)).toEqual([fixture.worktreeFile])
    const foreignCommand = commandFor(
      'dev.git.status',
      SCOPE,
      { worktreeId: 'foreign-worktree', limit: 1 },
      { resource: { kind: 'worktree', id: 'foreign-worktree', generation: 1 } }
    )
    const foreignReply = (await authority.dispatchLocal(
      INTERNAL_DISPATCH_MARKER,
      foreignCommand
    )) as {
      ok: boolean
      error?: { code: string }
    }
    expect(foreignReply).toMatchObject({ ok: false, error: { code: 'not_found' } })
    // A record that appears on disk (even one that is not ready) is resolved immediately.
    writeFileSync(
      fixture.worktreeFile,
      JSON.stringify({
        schemaVersion: 1,
        savedAt: '2026-01-02T00:00:00.000Z',
        records: [
          ...fixture.worktrees,
          {
            ...fixture.worktrees[0],
            id: MISSING_WORKTREE,
            scope: SCOPE,
            kind: 'primary',
            lifecycle: 'cleaned',
            generation: 1,
            version: 1,
          },
        ],
      })
    )
    expect(await dispatchGit()).toMatchObject({ ok: false, error: { code: 'invalid_state' } })
    writeFileSync(
      fixture.worktreeFile,
      JSON.stringify({
        schemaVersion: 1,
        savedAt: '2026-01-03T00:00:00.000Z',
        records: fixture.worktrees,
      })
    )
    expect(await dispatchGit()).toMatchObject({ ok: false, error: { code: 'not_found' } })

    // Control grants: an unchanged direct grant stays granted without rescanning; a revoked file is seen.
    const preview = (who: typeof caller) =>
      peer({ v: 1, operation: 'peer.preview.open', body: {} }, who)
    expect(await preview(caller)).toMatchObject({
      status: 403,
      body: { code: 'preview_grant_required' },
    })
    expect(await preview(presentCaller)).toMatchObject({
      status: 400,
      body: { code: 'invalid_preview' },
    })
    const someSpy = spyOn(Array.prototype, 'some')
    let someCalls = 0
    try {
      someSpy.mockImplementation(function (this: unknown[], ...args: never[]) {
        someCalls += 1
        return originalSome.apply(this, args)
      } as never)
      for (let index = 0; index < 10; index += 1)
        expect(await preview(presentCaller)).toMatchObject({
          status: 400,
          body: { code: 'invalid_preview' },
        })
    } finally {
      someSpy.mockRestore()
    }
    expect(someCalls).toBe(0)
    expect(await targetReadsDuring(() => preview(presentCaller))).toEqual([])
    const revokedFile = JSON.stringify({
      version: 1,
      grants: fixture.grants.map((grant) =>
        grant.peerId === 'key:peer-present'
          ? { ...grant, revokedAt: '2026-01-04T00:00:00.000Z' }
          : grant
      ),
      migrated: [`direct:${SCOPE.workspaceId}`],
    })
    writeFileSync(fixture.grantsFile, revokedFile, { mode: 0o600 })
    expect(await preview(presentCaller)).toMatchObject({
      status: 403,
      body: { code: 'preview_grant_required' },
    })

    // Metrics/list unchanged repeats remain wire-equivalent and touch no target store.
    const metrics = commandFor('dev.resources.metrics', SCOPE, {})
    const metricsReply = await authority.dispatchLocal(INTERNAL_DISPATCH_MARKER, metrics)
    expect(metricsReply.ok).toBe(true)
    expect(
      await targetReadsDuring(() => authority.dispatchLocal(INTERNAL_DISPATCH_MARKER, metrics))
    ).toEqual([])

    // Event path: the cached run projection sees the real store and its append/transition invalidations.
    const history = fixture.host.harness!.history
    const reader = createCachedHarnessHistory({
      files: [fixture.runsFile, join(fixture.dataDir, 'dev-runtime', 'harness', 'runs.json')],
      list: () => history.list(),
    })
    const snapshot = reader.snapshot()
    expect(snapshot.runs).toHaveLength(RUN_COUNT)
    expect(
      snapshot.terminalAgents.has(idOf(5, (RUN_COUNT - 1) % SESSION_COUNT), 'tty-live-0000-0001')
    ).toBe(true)
    expect(reader.snapshot()).toBe(snapshot)
    expect(await targetReadsDuring(() => Promise.resolve(reader.snapshot()))).toEqual([])
    const added = {
      ...seedRun(999, 'working'),
      runtimeSessionId: idOf(5, 0),
      terminalId: 'tty-added-live',
    }
    history.append(added as never)
    const afterAppend = reader.snapshot()
    expect(afterAppend.runs).toHaveLength(RUN_COUNT + 1)
    expect(afterAppend).not.toBe(snapshot)
    expect(afterAppend.terminalAgents.has(added.runtimeSessionId, 'tty-added-live')).toBe(true)
    history.observe({
      runId: added.id,
      to: 'completed',
      source: 'harness',
      observedAt: '2026-01-05T00:00:00.000Z',
    })
    expect(reader.snapshot().terminalAgents.has(added.runtimeSessionId, 'tty-added-live')).toBe(
      false
    )
  }, 30_000)

  test('worktree dispatch sees same-size registry edits even with unchanged file metadata', async () => {
    const fixture = await bootFixture()
    const oldId = 'retired-worktree'
    const envelope = (id: string) =>
      JSON.stringify({
        schemaVersion: 1,
        savedAt: '2026-01-02T00:00:00.000Z',
        records: [...fixture.worktrees, { ...fixture.worktrees[0], id, lifecycle: 'cleaned' }],
      })
    // These two harmless fixture files are the same size, and a restore may preserve the mtime.
    const original = envelope(oldId)
    const updated = envelope(MISSING_WORKTREE)
    expect(original.length).toBe(updated.length)
    const mtime = new Date('2026-01-02T00:00:00.000Z')
    const write = (data: string) => {
      writeFileSync(fixture.worktreeFile, data)
      nodeFs.utimesSync(fixture.worktreeFile, mtime, mtime)
    }
    const identity = () => {
      const { dev, ino, size, mtimeNs } = nodeFs.statSync(fixture.worktreeFile, { bigint: true })
      return { dev, ino, size, mtimeNs }
    }
    write(original)
    const before = identity()
    const command = commandFor(
      'dev.git.status',
      SCOPE,
      { worktreeId: MISSING_WORKTREE, limit: 1 },
      { resource: { kind: 'worktree', id: MISSING_WORKTREE, generation: 1 } }
    )
    const dispatch = () => fixture.authority.dispatchLocal(INTERNAL_DISPATCH_MARKER, { ...command })
    expect(await dispatch()).toMatchObject({ ok: false, error: { code: 'not_found' } })
    write(updated)
    expect(identity()).toEqual(before)
    expect(await dispatch()).toMatchObject({ ok: false, error: { code: 'invalid_state' } })
    write(original)
    expect(identity()).toEqual(before)
    expect(await dispatch()).toMatchObject({ ok: false, error: { code: 'not_found' } })
  }, 30_000)

  test.each(['foreign', 'malformed'] as const)(
    'worktree dispatch refuses same-size %s state even with unchanged file metadata',
    async (change) => {
      const fixture = await bootFixture()
      const envelope = (scope: Scope) =>
        JSON.stringify({
          schemaVersion: 1,
          savedAt: '2026-01-02T00:00:00.000Z',
          records: [
            ...fixture.worktrees,
            { ...fixture.worktrees[0], id: MISSING_WORKTREE, scope, lifecycle: 'cleaned' },
          ],
        })
      const original = envelope(SCOPE)
      const foreign = envelope(OTHER_SCOPE)
      const malformed = `[${original.slice(1)}`
      expect(original.length).toBe(foreign.length)
      expect(original.length).toBe(malformed.length)
      const mtime = new Date('2026-01-02T00:00:00.000Z')
      const write = (data: string) => {
        writeFileSync(fixture.worktreeFile, data)
        nodeFs.utimesSync(fixture.worktreeFile, mtime, mtime)
      }
      const identity = () => {
        const { dev, ino, size, mtimeNs } = nodeFs.statSync(fixture.worktreeFile, { bigint: true })
        return { dev, ino, size, mtimeNs }
      }
      write(original)
      const before = identity()
      const command = commandFor(
        'dev.git.status',
        SCOPE,
        { worktreeId: MISSING_WORKTREE, limit: 1 },
        { resource: { kind: 'worktree', id: MISSING_WORKTREE, generation: 1 } }
      )
      const dispatch = () =>
        fixture.authority.dispatchLocal(INTERNAL_DISPATCH_MARKER, { ...command })
      expect(await dispatch()).toMatchObject({ ok: false, error: { code: 'invalid_state' } })
      write(change === 'foreign' ? foreign : malformed)
      expect(identity()).toEqual(before)
      expect(await dispatch()).toMatchObject({
        ok: false,
        error: { code: change === 'foreign' ? 'not_found' : 'corrupt_state' },
      })
      write(original)
      expect(await dispatch()).toMatchObject({ ok: false, error: { code: 'invalid_state' } })
    },
    30_000
  )

  test('worktree dispatch keeps the durable regular-file requirement on repeated reads', async () => {
    const fixture = await bootFixture()
    const command = commandFor(
      'dev.git.status',
      SCOPE,
      { worktreeId: MISSING_WORKTREE, limit: 1 },
      { resource: { kind: 'worktree', id: MISSING_WORKTREE, generation: 1 } }
    )
    const dispatch = () => fixture.authority.dispatchLocal(INTERNAL_DISPATCH_MARKER, { ...command })
    expect(await dispatch()).toMatchObject({ ok: false, error: { code: 'not_found' } })
    const identity = () => {
      const { dev, ino, size, mtimeNs } = nodeFs.statSync(fixture.worktreeFile, { bigint: true })
      return { dev, ino, size, mtimeNs }
    }
    const before = identity()
    // The only target is the same benign fixture file, moved inside its temporary directory.
    const retained = `${fixture.worktreeFile}.retained`
    nodeFs.renameSync(fixture.worktreeFile, retained)
    try {
      nodeFs.symlinkSync(retained, fixture.worktreeFile, 'file')
      expect(identity()).toEqual(before)
      expect(nodeFs.lstatSync(fixture.worktreeFile).isSymbolicLink()).toBe(true)
      expect(await dispatch()).toMatchObject({ ok: false, error: { code: 'corrupt_state' } })
    } finally {
      rmSync(fixture.worktreeFile, { force: true })
      nodeFs.renameSync(retained, fixture.worktreeFile)
    }
    expect(await dispatch()).toMatchObject({ ok: false, error: { code: 'not_found' } })
  }, 30_000)

  test('warm median/p95 stay bounded on the large fixture', async () => {
    const fixture = await bootFixture()
    const projectList = () =>
      fixture.peer({ v: 1, operation: 'dev.project.list', body: {} }, fixture.caller)
    const sessionList = () =>
      fixture.peer({ v: 1, operation: 'dev.session.list', body: { limit: 200 } }, fixture.caller)
    const preview = () =>
      fixture.peer({ v: 1, operation: 'peer.preview.open', body: {} }, fixture.presentCaller)
    const gitMissing = commandFor(
      'dev.git.status',
      SCOPE,
      { worktreeId: MISSING_WORKTREE, limit: 1 },
      { resource: { kind: 'worktree', id: MISSING_WORKTREE, generation: 1 } }
    )
    const dispatch = () =>
      fixture.authority.dispatchLocal(INTERNAL_DISPATCH_MARKER, { ...gitMissing })
    const history = fixture.host.harness!.history
    const reader = createCachedHarnessHistory({
      files: [fixture.runsFile, join(fixture.dataDir, 'dev-runtime', 'harness', 'runs.json')],
      list: () => history.list(),
    })
    reader.snapshot()
    const eventCheck = () => {
      const snapshot = reader.snapshot()
      return snapshot.terminalAgents.has(
        idOf(5, (RUN_COUNT - 1) % SESSION_COUNT),
        'tty-live-0000-0001'
      )
    }
    const results = {
      projectList: await warmTiming(projectList),
      sessionList: await warmTiming(sessionList),
      grantCheck: await warmTiming(preview),
      dispatchLookup: await warmTiming(dispatch),
      eventCheck: await warmTiming(async () => eventCheck()),
    }
    for (const result of Object.values(results)) {
      expect(Number.isFinite(result.medianMs)).toBe(true)
      expect(result.p95Ms).toBeLessThan(250)
    }
    console.log(
      `Dev Runtime index warm bench ${JSON.stringify(
        Object.fromEntries(
          Object.entries(results).map(([key, value]) => [
            key,
            { medianMs: Number(value.medianMs.toFixed(3)), p95Ms: Number(value.p95Ms.toFixed(3)) },
          ])
        )
      )}`
    )
  }, 30_000)
})

describe('repo registry durable freshness', () => {
  const repoIdentity = (file: string) => {
    const { dev, ino, size, mtimeNs } = nodeFs.statSync(file, { bigint: true })
    return [dev, ino, size, mtimeNs]
  }
  const dispatch = (fixture: HostFixture, repoId: string) =>
    fixture.authority.dispatchLocal(
      INTERNAL_DISPATCH_MARKER,
      commandFor(
        'dev.github.pullRequests',
        SCOPE,
        { repoId, state: 'open', limit: 1 },
        {
          resource: { kind: 'repository', id: repoId, generation: 1 },
        }
      )
    )

  test.each(['id change', 'scope move', 'malformed', 'symlink'])(
    'repo registry dispatch revalidates %s with the same cached metadata',
    async (change) => {
      const fixture = await bootFixture()
      const file = join(fixture.dataDir, 'dev-runtime', 'repos', 'registry.json')
      const id = idOf(1, 0)
      const replacementId = idOf(1, 999)
      const raw = nodeFs.readFileSync(file, 'utf8')
      const mtime = new Date('2026-01-02T00:00:00.000Z')
      nodeFs.utimesSync(file, mtime, mtime)
      const initialIdentity = repoIdentity(file)
      // Minimal synthetic git directory with an origin. The fixture's runner returns [] locally.
      const gitDir = join(fixture.dataDir, 'fixture-repo', '.git')
      mkdirSync(join(gitDir, 'objects'), { recursive: true })
      mkdirSync(join(gitDir, 'refs'), { recursive: true })
      writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(
        join(gitDir, 'config'),
        '[remote "origin"]\n\turl = https://github.com/org/fixture.git\n'
      )
      expect(await dispatch(fixture, id)).toMatchObject({ ok: true })
      const retained = `${file}.retained`
      try {
        let next: string | undefined
        if (change === 'id change') next = raw.replace(id, replacementId)
        else if (change === 'scope move')
          next = raw.replace(SCOPE.workspaceId, OTHER_SCOPE.workspaceId)
        else if (change === 'malformed') next = '!' + raw.slice(1)
        if (next !== undefined) {
          expect(next).not.toBe(raw)
          expect(Buffer.byteLength(next)).toBe(Buffer.byteLength(raw))
          writeFileSync(file, next)
          nodeFs.utimesSync(file, mtime, mtime)
        } else {
          nodeFs.renameSync(file, retained)
          nodeFs.symlinkSync(retained, file, 'file')
          expect(nodeFs.lstatSync(file).isSymbolicLink()).toBe(true)
        }
        expect(repoIdentity(file)).toEqual(initialIdentity)
        expect(await dispatch(fixture, id)).toMatchObject({
          ok: false,
          error: {
            code: change === 'id change' || change === 'scope move' ? 'not_found' : 'corrupt_state',
          },
        })
        if (change === 'id change')
          expect(await dispatch(fixture, replacementId)).toMatchObject({
            ok: true,
          })
      } finally {
        if (nodeFs.existsSync(retained)) {
          rmSync(file, { force: true })
          nodeFs.renameSync(retained, file)
        }
      }
    }
  )
  test('repo registry missing dispatch timing', async () => {
    const fixture = await bootFixture()
    const invoke = () => dispatch(fixture, idOf(1, 999))
    expect(await invoke()).toMatchObject({ ok: false, error: { code: 'not_found' } })
    console.log('repo missing timing', JSON.stringify(await warmTiming(invoke)))
  })
})

describe('project-folder inventory freshness', () => {
  test.each(['hide', 'show'])(
    'peer project inventory re-evaluates %s on same-size edit',
    async (direction) => {
      const fixture = await bootFixture()
      const list = () =>
        fixture.peer({ v: 1, operation: 'dev.project.list', body: {} }, fixture.caller)
      const ids = (reply: Awaited<ReturnType<typeof list>>) => {
        expect(reply.status).toBe(200)
        const body = reply.body as { ok: boolean; value: { items: Array<{ id: string }> } }
        expect(body.ok).toBe(true)
        return body.value.items.map((item) => item.id)
      }
      if (direction === 'hide') {
        const raw = nodeFs.readFileSync(fixture.foldersFile, 'utf8')
        writeFileSync(fixture.foldersFile, raw.replace(SSH_PROJECT, idOf(3, 0)))
      }
      const expectBefore = (items: string[]) => {
        if (direction === 'hide') expect(items).toContain(SSH_PROJECT)
        else expect(items).not.toContain(SSH_PROJECT)
      }
      expectBefore(ids(await list()))
      const stamp = new Date('2026-01-06T00:00:00.000Z')
      nodeFs.utimesSync(fixture.foldersFile, stamp, stamp)
      expectBefore(ids(await list()))
      expectBefore(ids(await list()))
      const identity = () => {
        const { dev, ino, size, mtimeNs } = nodeFs.statSync(fixture.foldersFile, { bigint: true })
        return [dev, ino, size, mtimeNs]
      }
      const before = identity()
      const raw = nodeFs.readFileSync(fixture.foldersFile, 'utf8')
      // Replace only the remote folder's projectId, not a local project binding.
      const parsed = JSON.parse(raw) as { folders: Array<{ projectId: string; hostId: string }> }
      const remote = parsed.folders.find((folder) => folder.hostId === 'ssh:box-a')!
      remote.projectId = direction === 'hide' ? SSH_PROJECT : idOf(3, 0)
      const previousId = direction === 'hide' ? idOf(3, 0) : SSH_PROJECT
      const next = raw.replace(
        new RegExp(
          '("projectId"\\s*:\\s*")' + previousId + '("(?=[^{}]*"hostId"\\s*:\\s*"ssh:box-a"))'
        ),
        (_match, prefix: string, suffix: string) => prefix + remote.projectId + suffix
      )
      expect(next).not.toBe(raw)
      expect(Buffer.byteLength(next)).toBe(Buffer.byteLength(raw))
      writeFileSync(fixture.foldersFile, next)
      nodeFs.utimesSync(fixture.foldersFile, stamp, stamp)
      expect(identity()).toEqual(before)
      if (direction === 'hide') expect(ids(await list())).not.toContain(SSH_PROJECT)
      else expect(ids(await list())).toContain(SSH_PROJECT)
    }
  )
  test('peer project inventory fails closed on malformed same-size folder state', async () => {
    const fixture = await bootFixture()
    const list = () =>
      fixture.peer({ v: 1, operation: 'dev.project.list', body: {} }, fixture.caller)
    const stamp = new Date('2026-01-06T00:00:00.000Z')
    await list()
    nodeFs.utimesSync(fixture.foldersFile, stamp, stamp)
    const read = async () => {
      const reply = await list()
      expect(reply.status).toBe(200)
      const body = reply.body as { ok: boolean; value: { items: unknown[] } }
      expect(body.ok).toBe(true)
      return body.value.items
    }
    expect(await read()).toHaveLength(REPO_COUNT)
    const identity = () => {
      const { dev, ino, size, mtimeNs } = nodeFs.statSync(fixture.foldersFile, { bigint: true })
      return [dev, ino, size, mtimeNs]
    }
    const before = identity()
    const raw = nodeFs.readFileSync(fixture.foldersFile, 'utf8')
    writeFileSync(fixture.foldersFile, '!' + raw.slice(1))
    nodeFs.utimesSync(fixture.foldersFile, stamp, stamp)
    expect(identity()).toEqual(before)
    expect(await read()).toHaveLength(0)
  })
})
