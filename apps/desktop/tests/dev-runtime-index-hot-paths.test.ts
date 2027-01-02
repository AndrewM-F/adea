// Correctness, security and deterministic operation bounds for the Dev Runtime
// composition root's hot-path helpers (`index-hot-paths.ts`): unchanged files
// stay cached, every input change is seen on the next call, peer refs resolve
// with one index per call, grants are indexed by their store revision, and
// session-input agent checks avoid rescanning and deep-copying run history.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { HarnessRun, HarnessRunState, Scope } from '../../../packages/types/src/dev-runtime'
import { deviceFolderHostId } from '../../../packages/types/src/dev-runtime'
import { terminalHostsAgent } from '../shell/src/dev-runtime/project-session/archive-policy'
import { HARNESS_RUNS_FILE, createRunHistoryStore } from '../shell/src/dev-runtime/harness/runs'
import {
  createCachedHarnessHistory,
  createControlGrantGate,
  createIdentityMemo,
  createKeyedIdentityMemo,
  createPeerRefHostResolver,
  createTerminalAgentIndex,
  fileIdentity,
  projectPlacementActivity,
  sessionResourceModeOf,
  type ControlGrantLike,
} from '../shell/src/dev-runtime/index-hot-paths'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup()
})

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const OTHER_SCOPE: Scope = { ...SCOPE, workspaceId: '00000000-0000-4000-8000-000000000099' }
const OTHER_NODE: Scope = { ...SCOPE, runtimeNodeId: '00000000-0000-4000-8000-000000000098' }

function runOf(index: number, overrides: Partial<HarnessRun> = {}): HarnessRun {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    scope: SCOPE,
    runtimeSessionId: `00000000-0000-4000-9000-${String(index % 3).padStart(12, '0')}`,
    installationId: '00000000-0000-4000-8000-00000000aaaa',
    agentProfile: {
      id: 'default',
      version: 1,
      displayName: 'Default',
      capabilityPolicyVersion: 1,
    },
    state: 'working',
    generation: 1,
    startedAt: '2026-01-01T00:00:00.000Z',
    version: 1,
    ...overrides,
  }
}

describe('identity memo caches', () => {
  test('an unchanged file is loaded once, a write invalidates at once, and chmod is not a change', () => {
    const dir = scratch('adea-index-memo-')
    const path = join(dir, 'state.json')
    writeFileSync(path, 'one')
    let loads = 0
    const memo = createIdentityMemo({
      identity: () => fileIdentity(path),
      load: () => {
        loads += 1
        return `value-${loads}`
      },
    })
    expect(memo.get()).toBe('value-1')
    expect(memo.get()).toBe('value-1')
    expect(loads).toBe(1)
    // Durable store reads chmod their files; that metadata write must not drop the cache.
    chmodSync(path, 0o640)
    expect(memo.get()).toBe('value-1')
    expect(loads).toBe(1)
    // An atomic replacement (the durable-store write shape) is seen immediately.
    writeFileSync(`${path}.tmp`, 'two')
    renameSync(`${path}.tmp`, path)
    expect(memo.get()).toBe('value-2')
    expect(loads).toBe(2)
    // Missing -> created is also observed.
    rmSync(path)
    expect(memo.get()).toBe('value-3')
    expect(loads).toBe(3)
    writeFileSync(path, 'three')
    expect(memo.get()).toBe('value-4')
    expect(loads).toBe(4)
  })

  test('a stable failure is not re-run, a changed file re-runs it, and a racing write is not cached', () => {
    const dir = scratch('adea-index-memo-failure-')
    const path = join(dir, 'state.json')
    writeFileSync(path, 'one')
    let loads = 0
    let fail = true
    const memo = createIdentityMemo({
      identity: () => fileIdentity(path),
      load: () => {
        loads += 1
        if (fail) throw new Error('refused')
        return loads
      },
    })
    expect(() => memo.get()).toThrow('refused')
    expect(() => memo.get()).toThrow('refused')
    expect(loads).toBe(1)
    fail = false
    writeFileSync(path, 'changed')
    expect(memo.get()).toBe(2)
    expect(loads).toBe(2)
    // A loader that changes the file underneath itself returns its value but leaves nothing stale cached.
    const racingPath = join(dir, 'racing.json')
    writeFileSync(racingPath, 'a')
    let racingLoads = 0
    const racing = createIdentityMemo({
      identity: () => fileIdentity(racingPath),
      load: () => {
        racingLoads += 1
        writeFileSync(racingPath, `b${racingLoads}`)
        return racingLoads
      },
    })
    expect(racing.get()).toBe(1)
    expect(racing.get()).toBe(2)
    expect(racingLoads).toBe(2)
  })

  test('a keyed view is shared across keys while its inputs are unchanged and rebuilds on change', () => {
    let version = 'v1'
    let loads = 0
    const memo = createKeyedIdentityMemo({
      identity: () => version,
      load: (key: string) => {
        loads += 1
        return `${key}:${version}`
      },
    })
    expect(memo.get('a')).toBe('a:v1')
    expect(memo.get('a')).toBe('a:v1')
    expect(memo.get('b')).toBe('b:v1')
    expect(memo.get('a')).toBe('a:v1')
    expect(loads).toBe(2)
    version = 'v2'
    expect(memo.get('a')).toBe('a:v2')
    expect(memo.get('b')).toBe('b:v2')
    expect(memo.get('a')).toBe('a:v2')
    expect(loads).toBe(4)
    memo.invalidate()
    expect(memo.get('a')).toBe('a:v2')
    expect(loads).toBe(5)
  })
})

describe('peer ref host resolution', () => {
  type Ref = { kind: 'session' | 'project' | 'worktree' | 'terminal'; id: string }
  const ref = (kind: Ref['kind'], id: string): Ref => ({ kind, id })

  function fixture() {
    const terminals = Array.from({ length: 300 }, (_, index) => ({
      terminalId: `term-${index}`,
      runtimeSessionId: `session-${index % 150}`,
    }))
    // A duplicate terminal id keeps the first entry, as Array.find did.
    terminals.push({ terminalId: 'term-1', runtimeSessionId: 'session-999' })
    const roots = Array.from({ length: 200 }, (_, index) => ({
      id: `root-${index}`,
      runtimeSessionId: `location-${index}`,
      hostId: index % 2 === 0 ? ('ssh:box-a' as const) : ('direct:box-b' as const),
    }))
    roots.push({ id: 'root-1', runtimeSessionId: 'location-999', hostId: 'ssh:duplicate-later' })
    const sessions = new Map<string, { hostId?: 'local' | 'ssh:box-a' | 'direct:box-b' }>()
    for (let index = 0; index < 150; index += 1) {
      sessions.set(
        `session-${index}`,
        index % 5 === 0 ? {} : { hostId: index % 7 === 0 ? 'ssh:box-a' : 'local' }
      )
    }
    const worktrees = new Set(Array.from({ length: 60 }, (_, index) => `worktree-${index}`))
    const folders = new Map<string, Array<{ hostId: 'local' | 'ssh:box-a' | 'direct:box-b' }>>()
    for (let index = 0; index < 80; index += 1) {
      folders.set(
        `project-${index}`,
        index % 3 === 0
          ? [{ hostId: 'local' }, { hostId: 'ssh:box-a' }]
          : [{ hostId: index % 2 === 0 ? 'ssh:box-a' : 'direct:box-b' }]
      )
    }
    return { terminals, roots, sessions, worktrees, folders }
  }

  function reference(data: ReturnType<typeof fixture>, refs: readonly Ref[]) {
    const sessionHost = (id: string) =>
      data.sessions.get(id)?.hostId ??
      data.roots.find((root) => root.runtimeSessionId === id)?.hostId
    return refs
      .flatMap((entry) => {
        if (entry.kind === 'session') return [sessionHost(entry.id)]
        if (entry.kind === 'terminal') {
          const found = data.terminals.find((candidate) => candidate.terminalId === entry.id)
          return found ? [sessionHost(found.runtimeSessionId)] : []
        }
        if (entry.kind === 'worktree')
          return data.worktrees.has(entry.id)
            ? []
            : [data.roots.find((root) => root.id === entry.id)?.hostId]
        return (data.folders.get(entry.id) ?? []).map((folder) => folder.hostId)
      })
      .filter((host): host is NonNullable<typeof host> => host !== undefined)
  }

  test('matches the flatMap/filter projection exactly and indexes once per call', () => {
    const data = fixture()
    const counts = {
      terminals: 0,
      roots: 0,
      folders: 0,
      sessions: 0,
      worktrees: 0,
      folderIds: [] as string[],
    }
    const resolve = createPeerRefHostResolver({
      session: (id) => {
        counts.sessions += 1
        return data.sessions.get(id)
      },
      terminals: () => {
        counts.terminals += 1
        return data.terminals
      },
      worktreeExists: (id) => {
        counts.worktrees += 1
        return data.worktrees.has(id)
      },
      roots: () => {
        counts.roots += 1
        return data.roots
      },
      folders: (id) => {
        counts.folders += 1
        counts.folderIds.push(id)
        return data.folders.get(id)
      },
    })
    const refs: Ref[] = [
      ...Array.from({ length: 240 }, (_, index) => ref('terminal', `term-${index}`)),
      ...Array.from({ length: 80 }, (_, index) => ref('session', `session-${index}`)),
      ...Array.from({ length: 50 }, (_, index) => ref('worktree', `worktree-${index}`)),
      ...Array.from({ length: 30 }, (_, index) => ref('worktree', `root-${index}`)),
      ...Array.from({ length: 90 }, (_, index) => ref('project', `project-${index % 45}`)),
      ref('project', 'missing-project'),
      ref('session', 'missing-session'),
      ref('terminal', 'missing-terminal'),
    ]
    const actual = resolve(refs)
    expect(actual).toEqual(reference(data, refs))
    expect(counts.terminals).toBe(1)
    expect(counts.roots).toBe(1)
    expect(counts.folders).toBe(46)
    expect(new Set(counts.folderIds).size).toBe(46)
    expect(counts.sessions).toBe(80 + 240 + 1)
  })

  test('does not touch roots when every session names its host and skips worktree/error edge cases safely', () => {
    let rootCalls = 0
    let terminalCalls = 0
    const resolver = createPeerRefHostResolver({
      session: (id) =>
        id === 'known' ? { hostId: deviceFolderHostId(SCOPE.runtimeNodeId) } : undefined,
      terminals: () => {
        terminalCalls += 1
        return []
      },
      worktreeExists: (id) => id === 'recorded',
      roots: () => {
        rootCalls += 1
        return []
      },
      folders: () => undefined,
    })
    expect(resolver([ref('session', 'known'), ref('worktree', 'recorded')])).toEqual([
      deviceFolderHostId(SCOPE.runtimeNodeId),
    ])
    expect(terminalCalls).toBe(0)
    expect(rootCalls).toBe(0)
    // A missing worktree consults roots by id; a missing session consults roots by its location session.
    expect(resolver([ref('worktree', 'ssh-root'), ref('session', 'location')])).toEqual([])
    expect(rootCalls).toBe(1)
    expect(terminalCalls).toBe(0)
    // A throwing worktree/root lookup still propagates to the peer gate's fail-closed catch.
    const throwing = createPeerRefHostResolver({
      session: () => undefined,
      terminals: () => undefined,
      worktreeExists: () => {
        throw new Error('corrupt')
      },
      roots: () => undefined,
      folders: () => undefined,
    })
    expect(() => throwing([ref('worktree', 'x')])).toThrow('corrupt')
  })
})

describe('control grant gate', () => {
  const grants: Array<ControlGrantLike & Record<string, unknown>> = [
    {
      peerId: 'key:direct-full',
      via: 'direct',
      access: 'full',
      direction: 'both',
      workspaceId: 'ws',
    },
    { peerId: 'key:direct-view', via: 'direct', access: 'view', workspaceId: 'ws' },
    { peerId: 'key:account-full', via: 'account', access: 'full', workspaceId: 'ws' },
    {
      peerId: 'key:target-full',
      via: 'direct',
      access: 'full',
      target: 'ssh:box',
      workspaceId: 'ws',
    },
    {
      peerId: 'key:revoked-full',
      via: 'direct',
      access: 'full',
      revokedAt: '2026-01-02T00:00:00.000Z',
      workspaceId: 'ws',
    },
  ]
  const referenceFullDirect = (list: readonly ControlGrantLike[], peerId: string) =>
    list.some(
      (grant) =>
        grant.peerId === peerId &&
        grant.via === 'direct' &&
        grant.access === 'full' &&
        grant.target === undefined &&
        grant.revokedAt === undefined
    )
  const referenceGranted = (list: readonly ControlGrantLike[], peerId: string) =>
    list.some(
      (grant) =>
        grant.peerId === peerId && grant.target === undefined && grant.revokedAt === undefined
    )

  test('matches the scanned predicates and stops reading grant fields on unchanged repeats', () => {
    let reads = 0
    const watched = grants.map((grant) => {
      const copy = {} as ControlGrantLike & Record<string, unknown>
      for (const key of ['peerId', 'via', 'access', 'target', 'revokedAt'] as const) {
        Object.defineProperty(copy, key, {
          enumerable: true,
          get() {
            reads += 1
            return grant[key]
          },
        })
      }
      return copy
    })
    let source: readonly ControlGrantLike[] = watched
    const gate = createControlGrantGate(() => source)
    const peers = [
      'key:direct-full',
      'key:direct-view',
      'key:account-full',
      'key:target-full',
      'key:revoked-full',
      'key:absent',
    ]
    for (const peerId of peers) {
      expect(gate.fullDirectGrant(peerId)).toBe(referenceFullDirect(grants, peerId))
      expect(gate.granted(peerId)).toBe(referenceGranted(grants, peerId))
    }
    const readsAfterBuild = reads
    for (let index = 0; index < 100; index += 1) {
      for (const peerId of peers) {
        expect(gate.fullDirectGrant(peerId)).toBe(referenceFullDirect(grants, peerId))
        expect(gate.granted(peerId)).toBe(referenceGranted(grants, peerId))
      }
    }
    expect(reads).toBe(readsAfterBuild)
    // A new store revision (the store's new frozen array) is seen on the very next check.
    source = [...grants, { peerId: 'key:new', via: 'direct', access: 'full', workspaceId: 'ws' }]
    expect(gate.fullDirectGrant('key:new')).toBe(true)
    expect(gate.granted('key:new')).toBe(true)
    source = grants.map((grant) =>
      grant.peerId === 'key:direct-full'
        ? { ...grant, revokedAt: '2026-01-04T00:00:00.000Z' }
        : grant
    )
    expect(gate.fullDirectGrant('key:direct-full')).toBe(false)
    expect(gate.granted('key:direct-full')).toBe(false)
    expect(gate.fullDirectGrant('key:account-full')).toBe(false)
    expect(gate.granted('key:account-full')).toBe(true)
  })
})

describe('session input agent index and history snapshot', () => {
  const states: readonly HarnessRunState[] = [
    'resolving',
    'starting',
    'working',
    'awaiting_input',
    'awaiting_approval',
    'completed',
    'failed',
    'cancelled',
    'disconnected',
    'unknown',
  ]

  test('matches terminalHostsAgent across every state and reads each run once', () => {
    const plainRuns: Array<Pick<HarnessRun, 'runtimeSessionId' | 'terminalId' | 'state'>> = []
    for (let index = 0; index < 120; index += 1) {
      plainRuns.push({
        runtimeSessionId: `session-${index % 7}`,
        terminalId: index % 11 === 0 ? undefined : `terminal-${index % 13}`,
        state: states[index % states.length]!,
      })
    }
    plainRuns.push({ runtimeSessionId: 'a\u0000b', terminalId: 'c', state: 'working' })
    plainRuns.push({ runtimeSessionId: 'a', terminalId: 'b\u0000c', state: 'working' })
    let fieldReads = 0
    const watched = plainRuns.map((run) => {
      const copy = {} as Pick<HarnessRun, 'runtimeSessionId' | 'terminalId' | 'state'>
      for (const key of ['runtimeSessionId', 'terminalId', 'state'] as const) {
        Object.defineProperty(copy, key, {
          enumerable: true,
          get() {
            fieldReads += 1
            return run[key]
          },
        })
      }
      return copy
    })
    const index = createTerminalAgentIndex(watched)
    expect(fieldReads).toBeLessThanOrEqual(plainRuns.length * 3)
    fieldReads = 0
    const queries: Array<[string, string]> = [
      ['a\u0000b', 'c'],
      ['a', 'b\u0000c'],
      ['session-1', 'terminal-1'],
      ['session-1', 'terminal-2'],
      ['session-0', 'missing'],
    ]
    for (let repeat = 0; repeat < 100; repeat += 1) {
      for (const [session, terminal] of queries) {
        expect(index.has(session, terminal)).toBe(terminalHostsAgent(plainRuns, session, terminal))
      }
    }
    expect(fieldReads).toBe(0)
  })

  test('caches an unchanged run store projection and invalidates on append and state transition', () => {
    const dir = scratch('adea-index-history-')
    const scope = SCOPE
    const history = createRunHistoryStore({ dataDir: dir, scope })
    const reader = createCachedHarnessHistory({
      files: [join(dir, HARNESS_RUNS_FILE), join(dir, 'dev-runtime', 'harness', 'runs.json')],
      list: () => history.list(),
    })
    const empty = reader.snapshot()
    expect(empty.runs).toEqual([])
    expect(reader.snapshot()).toBe(empty)
    const live = runOf(1, { state: 'working', terminalId: 'tty-1' })
    history.append(live)
    const first = reader.snapshot()
    expect(first.runs).toHaveLength(1)
    expect(first.terminalAgents.has(live.runtimeSessionId, 'tty-1')).toBe(true)
    const cloneSpy = spyOn(globalThis, 'structuredClone')
    try {
      const repeated = reader.snapshot()
      expect(repeated).toBe(first)
      expect(cloneSpy).not.toHaveBeenCalled()
      expect(repeated.terminalAgents.has(live.runtimeSessionId, 'tty-1')).toBe(true)
    } finally {
      cloneSpy.mockRestore()
    }
    history.observe({
      runId: live.id,
      to: 'completed',
      source: 'harness',
      observedAt: '2026-01-01T00:01:00.000Z',
    })
    const ended = reader.snapshot()
    expect(ended).not.toBe(first)
    expect(ended.runs[0]?.state).toBe('completed')
    expect(ended.terminalAgents.has(live.runtimeSessionId, 'tty-1')).toBe(false)
  })
})

describe('session resource mode and placement activity', () => {
  const ownHost = deviceFolderHostId(SCOPE.runtimeNodeId)
  test('classifies host, sandbox, external and out-of-scope sessions like the composition root', () => {
    const session = (overrides: Record<string, unknown> = {}) =>
      ({ scope: SCOPE, ...overrides }) as Parameters<typeof sessionResourceModeOf>[0]
    expect(sessionResourceModeOf(undefined, SCOPE)).toBeUndefined()
    expect(sessionResourceModeOf(session({ scope: OTHER_SCOPE }), SCOPE)).toBeUndefined()
    expect(sessionResourceModeOf(session({ scope: OTHER_NODE }), SCOPE)).toBeUndefined()
    expect(sessionResourceModeOf(session(), SCOPE)).toBe('host')
    expect(sessionResourceModeOf(session({ hostId: 'local' }), SCOPE)).toBe('host')
    expect(sessionResourceModeOf(session({ hostId: ownHost }), SCOPE)).toBe('host')
    expect(sessionResourceModeOf(session({ executionMode: 'sandbox' }), SCOPE)).toBe('sandbox')
    expect(
      sessionResourceModeOf(session({ hostId: 'ssh:box', executionMode: 'sandbox' }), SCOPE)
    ).toBe('external')
    expect(sessionResourceModeOf(session({ hostId: 'direct:peer' }), SCOPE)).toBe('external')
  })

  test('placement pressure matches the terminal/run/session projection and skips external sessions', () => {
    const terminals = [
      { runtimeSessionId: 'active-tty', state: 'running' },
      { runtimeSessionId: 'gone-tty', state: 'exited' },
      { runtimeSessionId: 'preparing-run', state: 'running' },
    ]
    const runs = [
      { runtimeSessionId: 'preparing-run', state: 'starting' as const },
      { runtimeSessionId: 'active-run', state: 'working' as const },
      { runtimeSessionId: 'ended-run', state: 'completed' as const },
      { runtimeSessionId: 'active-tty', state: 'unknown' as const },
    ]
    const sessions = [
      { id: 'active-tty', scope: SCOPE, archived: false },
      { id: 'preparing-run', scope: SCOPE, archived: false },
      { id: 'active-run', scope: SCOPE, archived: false },
      { id: 'ended-run', scope: SCOPE, archived: false },
      { id: 'archived', scope: SCOPE, archived: true },
      { id: 'external', scope: SCOPE, archived: false, hostId: 'ssh:box' as const },
      { id: 'foreign', scope: OTHER_SCOPE, archived: false },
    ]
    expect(projectPlacementActivity({ terminals, runs, sessions, scope: SCOPE })).toEqual({
      active: 2,
      preparing: 1,
    })
    // Runs override terminals for the same session, and terminal-first order is preserved.
    expect(
      projectPlacementActivity({
        terminals: [{ runtimeSessionId: 's1', state: 'running' }],
        runs: [{ runtimeSessionId: 's1', state: 'resolving' }],
        sessions: [{ id: 's1', scope: SCOPE, archived: false }],
        scope: SCOPE,
      })
    ).toEqual({ active: 0, preparing: 1 })
  })
})
