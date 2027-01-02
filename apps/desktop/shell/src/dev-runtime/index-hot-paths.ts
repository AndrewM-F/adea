// Hot-path caches and projections owned by the Dev Runtime composition root
// (`index.ts`). The closures registered there run on every peer request, file/git
// dispatch, project list, and session-input event; these helpers keep an unchanged
// local file parsed once, resolve peer refs with one index per call, and project
// sessions/runs without repeated lookups or deep copies.
import { statSync } from 'node:fs'

import { deviceFolderHostId } from '../../../../../packages/types/src/dev-runtime'
import type {
  FolderHostId,
  HarnessRun,
  HarnessRunState,
  Scope,
} from '../../../../../packages/types/src/dev-runtime'
import { sameScope } from '../../../../../packages/types/src/dev-runtime-scope'
import { RUN_TERMINAL_STATES } from './harness/status'

const TERMINAL_RUN_STATES: ReadonlySet<HarnessRunState> = new Set(RUN_TERMINAL_STATES)

export function isTerminalRunState(state: HarnessRunState): boolean {
  return TERMINAL_RUN_STATES.has(state)
}

/**
 * The file's identity for cache invalidation: device, inode, size and mtime.
 * ctime is deliberately not included: durable store reads chmod their files, and
 * that metadata write would invalidate a cache whose content never changed.
 */
export function fileIdentity(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true })
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : undefined
  }
}

/** A composite identity over several files; undefined when one cannot be observed. */
export function fileIdentities(paths: readonly string[]): string | undefined {
  const parts: string[] = []
  for (const path of paths) {
    const identity = fileIdentity(path)
    if (identity === undefined) return undefined
    parts.push(identity)
  }
  return parts.join('|')
}

type IdentityMemoEntry<T> =
  | Readonly<{ identity: string; failed: false; value: T }>
  | Readonly<{ identity: string; failed: true; error: unknown }>

export type IdentityMemo<T> = Readonly<{ get(): T; invalidate(): void }>

/**
 * Reuses a loaded value while the files behind `identity` are unchanged. A racing
 * write is never cached, a stable refusal stays refused, and an unobservable
 * identity bypasses the cache.
 */
export function createIdentityMemo<T>(
  options: Readonly<{ identity: () => string | undefined; load: () => T }>
): IdentityMemo<T> {
  let cached: IdentityMemoEntry<T> | undefined
  const get = (): T => {
    const identity = options.identity()
    if (identity !== undefined && cached?.identity === identity) {
      if (cached.failed) throw cached.error
      return cached.value
    }
    let value: T | undefined
    let failure: { error: unknown } | undefined
    try {
      value = options.load()
    } catch (error) {
      failure = { error }
    }
    if (identity !== undefined && options.identity() === identity) {
      cached = failure
        ? { identity, failed: true, error: failure.error }
        : { identity, failed: false, value: value! }
    } else {
      cached = undefined
    }
    if (failure) throw failure.error
    return value!
  }
  return {
    get,
    invalidate() {
      cached = undefined
    },
  }
}

export type KeyedIdentityMemo<K, T> = Readonly<{ get(key: K): T; invalidate(): void }>

/**
 * One shared identity per keyed view (the project-folder projection): every key
 * read while the inputs are unchanged is served from the last validated view,
 * and any change to the inputs rebuilds the map instead of mixing old and new.
 */
export function createKeyedIdentityMemo<K, T>(
  options: Readonly<{ identity: () => string | undefined; load: (key: K) => T }>
): KeyedIdentityMemo<K, T> {
  let cachedIdentity: string | undefined
  let values = new Map<K, T>()
  return {
    get(key: K): T {
      const identity = options.identity()
      if (identity !== undefined && cachedIdentity === identity) {
        if (values.has(key)) return values.get(key)!
        const value = options.load(key)
        if (options.identity() === identity) values.set(key, value)
        else {
          cachedIdentity = undefined
          values = new Map()
        }
        return value
      }
      const value = options.load(key)
      if (identity !== undefined && options.identity() === identity) {
        cachedIdentity = identity
        values = new Map([[key, value]])
      } else {
        cachedIdentity = undefined
        values = new Map()
      }
      return value
    },
    invalidate() {
      cachedIdentity = undefined
      values = new Map()
    },
  }
}

export type SessionResourceSource = Readonly<{
  scope: Scope
  hostId?: FolderHostId
  executionMode?: string
}>

/** The placement mode a session's own record proves, relative to `scope`. */
export function sessionResourceModeOf(
  session: SessionResourceSource | undefined,
  scope: Scope
): 'host' | 'sandbox' | 'external' | undefined {
  if (!session || !sameScope(session.scope, scope)) return undefined
  if (
    session.hostId !== undefined &&
    session.hostId !== 'local' &&
    session.hostId !== deviceFolderHostId(scope.runtimeNodeId)
  )
    return 'external'
  return session.executionMode === 'sandbox' ? 'sandbox' : 'host'
}

export type ControlGrantLike = Readonly<{
  peerId: string
  via?: string
  access?: string
  target?: string
  revokedAt?: string
}>

export type ControlGrantGate = Readonly<{
  fullDirectGrant(peerId: string): boolean
  granted(peerId: string): boolean
}>

/**
 * Indexes a control grant list by its array identity. The grant store returns
 * the same frozen array while the file is unchanged, so repeated gate checks
 * stop rescanning every grant while a revocation or new grant is still seen on
 * the very next check.
 */
export function createControlGrantGate(list: () => readonly ControlGrantLike[]): ControlGrantGate {
  let source: readonly ControlGrantLike[] | undefined
  let fullDirect = new Set<string>()
  let granted = new Set<string>()
  const refresh = (): void => {
    const next = list()
    if (next === source) return
    const direct = new Set<string>()
    const live = new Set<string>()
    for (const grant of next) {
      if (grant.target !== undefined || grant.revokedAt !== undefined) continue
      live.add(grant.peerId)
      if (grant.via === 'direct' && grant.access === 'full') direct.add(grant.peerId)
    }
    source = next
    fullDirect = direct
    granted = live
  }
  return {
    fullDirectGrant(peerId: string) {
      refresh()
      return fullDirect.has(peerId)
    },
    granted(peerId: string) {
      refresh()
      return granted.has(peerId)
    },
  }
}

export type TerminalAgentIndex = Readonly<{
  has(runtimeSessionId: string, terminalId: string): boolean
}>

/**
 * Answers `terminalHostsAgent` from one pass over the run list instead of a
 * scan and terminal-state array search on every submitted line.
 */
export function createTerminalAgentIndex(
  runs: readonly Pick<HarnessRun, 'runtimeSessionId' | 'terminalId' | 'state'>[]
): TerminalAgentIndex {
  const bySession = new Map<string, Set<string>>()
  for (const run of runs) {
    const runtimeSessionId = run.runtimeSessionId
    const terminalId = run.terminalId
    if (terminalId === undefined || TERMINAL_RUN_STATES.has(run.state)) continue
    let terminals = bySession.get(runtimeSessionId)
    if (!terminals) {
      terminals = new Set()
      bySession.set(runtimeSessionId, terminals)
    }
    terminals.add(terminalId)
  }
  return {
    has(runtimeSessionId: string, terminalId: string): boolean {
      return bySession.get(runtimeSessionId)?.has(terminalId) ?? false
    },
  }
}

type HarnessHistorySnapshot = Readonly<{
  runs: readonly HarnessRun[]
  terminalAgents: TerminalAgentIndex
}>

export type CachedHarnessHistory = Readonly<{ snapshot(): HarnessHistorySnapshot }>

/**
 * Keeps the harness run projection while its journal files are unchanged. The
 * durable store's `list()` deep-copies every run, so an unchanged terminal
 * input reuses the validated snapshot instead.
 */
export function createCachedHarnessHistory(
  options: Readonly<{ files: readonly string[]; list: () => readonly HarnessRun[] }>
): CachedHarnessHistory {
  const memo = createIdentityMemo<HarnessHistorySnapshot>({
    identity: () => fileIdentities(options.files),
    load: () => {
      const runs = options.list()
      return { runs, terminalAgents: createTerminalAgentIndex(runs) }
    },
  })
  return { snapshot: () => memo.get() }
}

export type PeerRefLike = Readonly<{
  kind: 'session' | 'project' | 'worktree' | 'terminal'
  id: string
}>

export type PeerRefHostSource = Readonly<{
  session(runtimeSessionId: string): Readonly<{ hostId?: FolderHostId }> | undefined
  terminals(): readonly Readonly<{ terminalId: string; runtimeSessionId: string }>[] | undefined
  worktreeExists(worktreeId: string): boolean
  roots():
    | readonly Readonly<{ id: string; runtimeSessionId: string; hostId: FolderHostId }>[]
    | undefined
  folders(projectId: string): readonly Readonly<{ hostId: FolderHostId }>[] | undefined
}>

/**
 * Resolves the machines a peer request's refs live on. Terminal and machine-root
 * indexes are built once per call, first-match order is preserved, project
 * folders are read once per named project in that call, and refs without a host
 * never enter the result.
 */
export function createPeerRefHostResolver(source: PeerRefHostSource) {
  return (refs: readonly PeerRefLike[]): readonly FolderHostId[] => {
    const hosts: FolderHostId[] = []
    let terminalSessions: Map<string, string> | undefined
    let rootBySession: Map<string, FolderHostId> | undefined
    let rootById: Map<string, FolderHostId> | undefined
    const rootIndexes = () => {
      if (!rootBySession) {
        rootBySession = new Map()
        rootById = new Map()
        for (const root of source.roots() ?? []) {
          if (!rootBySession.has(root.runtimeSessionId))
            rootBySession.set(root.runtimeSessionId, root.hostId)
          if (!rootById.has(root.id)) rootById.set(root.id, root.hostId)
        }
      }
      return { bySession: rootBySession!, byId: rootById! }
    }
    const sessionHost = (runtimeSessionId: string): FolderHostId | undefined => {
      const direct = source.session(runtimeSessionId)?.hostId
      return direct !== undefined ? direct : rootIndexes().bySession.get(runtimeSessionId)
    }
    let folderHosts: Map<string, FolderHostId[]> | undefined
    for (const ref of refs) {
      if (ref.kind === 'session') {
        const host = sessionHost(ref.id)
        if (host !== undefined) hosts.push(host)
      } else if (ref.kind === 'terminal') {
        if (!terminalSessions) {
          terminalSessions = new Map()
          for (const entry of source.terminals() ?? [])
            if (!terminalSessions.has(entry.terminalId))
              terminalSessions.set(entry.terminalId, entry.runtimeSessionId)
        }
        const runtimeSessionId = terminalSessions.get(ref.id)
        if (runtimeSessionId !== undefined) {
          const host = sessionHost(runtimeSessionId)
          if (host !== undefined) hosts.push(host)
        }
      } else if (ref.kind === 'worktree') {
        if (!source.worktreeExists(ref.id)) {
          const host = rootIndexes().byId.get(ref.id)
          if (host !== undefined) hosts.push(host)
        }
      } else {
        folderHosts ??= new Map()
        let folderHostList = folderHosts.get(ref.id)
        if (folderHostList === undefined) {
          folderHostList = []
          for (const folder of source.folders(ref.id) ?? [])
            if (folder.hostId !== undefined) folderHostList.push(folder.hostId)
          folderHosts.set(ref.id, folderHostList)
        }
        for (const host of folderHostList) hosts.push(host)
      }
    }
    return hosts
  }
}

export type PlacementActivitySession = Readonly<{
  id: string
  scope: Scope
  archived: boolean
  hostId?: FolderHostId
  executionMode?: string
}>

/** Placement pressure counts from live terminals, active runs and local sessions. */
export function projectPlacementActivity(
  input: Readonly<{
    terminals: readonly Readonly<{ runtimeSessionId: string; state: string }>[]
    runs: readonly Pick<HarnessRun, 'runtimeSessionId' | 'state'>[]
    sessions: readonly PlacementActivitySession[]
    scope: Scope
  }>
): Readonly<{ active: number; preparing: number }> {
  const running = new Map<string, boolean>()
  for (const entry of input.terminals)
    if (entry.state !== 'exited') running.set(entry.runtimeSessionId, false)
  for (const run of input.runs) {
    if (isTerminalRunState(run.state)) continue
    running.set(run.runtimeSessionId, run.state === 'resolving' || run.state === 'starting')
  }
  let active = 0
  let preparing = 0
  for (const entry of input.sessions) {
    const starting = running.get(entry.id)
    if (
      starting === undefined ||
      entry.archived ||
      sessionResourceModeOf(entry, input.scope) === 'external'
    )
      continue
    if (starting) preparing += 1
    else active += 1
  }
  return { active, preparing }
}
