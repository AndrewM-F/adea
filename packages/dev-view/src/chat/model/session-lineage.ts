// This device's journal of agent switches, forks (adea#399) and comparisons (adea#402).
//
// The host owns sessions, runs and worktrees; this journal only remembers how they relate: which
// session a handoff or fork came from, and which sessions one comparison launched. It is written
// before each dispatch and after it, so a retry with the same key finds the transition and reuses
// what it already made (the host replays the same idempotency keys) instead of dispatching twice,
// and a comparison reopens after a restart. Only ids, labels and counts are kept, never prompt or
// transcript text. Entries are scoped to one account, workspace and machine, and bounded.
import type { Scope } from '@adea-ai/types/dev-runtime'

const STORAGE_KEY = 'adea.dev.sessionLineage.v1'
export const LINEAGE_ENTRY_LIMIT = 200

export type LineageAgent = Readonly<{
  installationId: string
  harness: string
  modelId?: string
  /** The model's name as the picker showed it, when one was chosen. */
  modelName?: string
  effort?: string
}>

/** How a target session came to hold the source's context. */
export type ContinuityKind = 'native_resume' | 'portable_handoff'

export type LineageTransition = Readonly<{
  key: string
  scope: Scope
  mode: 'switch' | 'fork'
  continuity: ContinuityKind
  state: 'pending' | 'completed' | 'failed'
  sourceSessionId: string
  sourceGeneration: number
  sourceTitle: string
  sourceAgent?: LineageAgent
  targetAgent: LineageAgent
  /** The prompt event id of the last turn a fork carried over. */
  forkTurnId?: string
  forkTurnNumber?: number
  /** A worktree this transition created; reused by a retry, named in a failure. */
  createdWorktreeId?: string
  targetSessionId?: string
  includedTurns?: number
  consideredTurns?: number
  omitted?: readonly Readonly<{ kind: string; count: number; label: string }>[]
  handoffBytes?: number
  failure?: string
  createdAt: string
  updatedAt: string
}>

export type ComparisonCandidateRecord = Readonly<{
  index: number
  agent: LineageAgent
  state: 'pending' | 'launched' | 'failed'
  worktreeId?: string
  branchName?: string
  runtimeSessionId?: string
  failure?: string
  failureCode?: string
  /** Clean up removed its session and worktree; its branch stays. */
  cleanedAt?: string
}>

export type ComparisonRecord = Readonly<{
  id: string
  scope: Scope
  projectId: string
  repoId: string
  /** The session the comparison was started from. */
  sourceSessionId: string
  /** A short label for the brief (its first line, bounded); the brief itself stays on the host. */
  title: string
  briefChars: number
  baseSha: string
  candidates: readonly ComparisonCandidateRecord[]
  preferredIndex?: number
  createdAt: string
  updatedAt: string
}>

type LineageDocument = Readonly<{
  version: 1
  transitions: readonly LineageTransition[]
  comparisons: readonly ComparisonRecord[]
}>

/** The storage the journal uses: `localStorage` in the app, a map in tests. */
export type LineageStorage = Pick<Storage, 'getItem' | 'setItem'>

const empty = (): LineageDocument => ({ version: 1, transitions: [], comparisons: [] })

const sameScope = (left: Scope, right: Scope) =>
  left.accountId === right.accountId &&
  left.workspaceId === right.workspaceId &&
  left.runtimeNodeId === right.runtimeNodeId

function memoryStorage(): LineageStorage {
  const values = new Map<string, string>()
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
  }
}

function defaultStorage(): LineageStorage {
  try {
    if (typeof localStorage !== 'undefined') return localStorage
  } catch {
    // A storage the browser refuses is the same as none.
  }
  return memoryStorage()
}

export type SessionLineageStore = Readonly<{
  transition(key: string): LineageTransition | undefined
  putTransition(entry: LineageTransition): void
  /** The completed transition that made `runtimeSessionId`, if this device made it. */
  originOf(scope: Scope, runtimeSessionId: string): LineageTransition | undefined
  comparison(id: string): ComparisonRecord | undefined
  putComparison(entry: ComparisonRecord): void
  /** Comparisons started from a session, or holding it as a candidate, newest first. */
  comparisonsFor(scope: Scope, runtimeSessionId: string): readonly ComparisonRecord[]
  subscribe(listener: () => void): () => void
}>

const upsert = <T extends { updatedAt: string }>(
  list: readonly T[],
  entry: T,
  same: (item: T) => boolean
): readonly T[] =>
  [entry, ...list.filter((item) => !same(item))]
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, LINEAGE_ENTRY_LIMIT)

export function createSessionLineageStore(storage: LineageStorage = defaultStorage()) {
  const listeners = new Set<() => void>()
  const read = (): LineageDocument => {
    try {
      const raw = storage.getItem(STORAGE_KEY)
      if (!raw) return empty()
      const parsed = JSON.parse(raw) as Partial<LineageDocument>
      if (parsed?.version !== 1) return empty()
      return {
        version: 1,
        transitions: Array.isArray(parsed.transitions) ? parsed.transitions : [],
        comparisons: Array.isArray(parsed.comparisons) ? parsed.comparisons : [],
      }
    } catch {
      return empty()
    }
  }
  const write = (document: LineageDocument) => {
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(document))
    } catch {
      // A full or refused storage keeps nothing; the host still holds every session.
    }
    for (const listener of listeners) listener()
  }
  const store: SessionLineageStore = {
    transition: (key) => read().transitions.find((entry) => entry.key === key),
    putTransition: (entry) => {
      const document = read()
      write({
        ...document,
        transitions: upsert(document.transitions, entry, (item) => item.key === entry.key),
      })
    },
    originOf: (scope, runtimeSessionId) =>
      read().transitions.find(
        (entry) =>
          entry.state === 'completed' &&
          entry.targetSessionId === runtimeSessionId &&
          entry.sourceSessionId !== runtimeSessionId &&
          sameScope(entry.scope, scope)
      ),
    comparison: (id) => read().comparisons.find((entry) => entry.id === id),
    putComparison: (entry) => {
      const document = read()
      write({
        ...document,
        comparisons: upsert(document.comparisons, entry, (item) => item.id === entry.id),
      })
    },
    comparisonsFor: (scope, runtimeSessionId) =>
      read().comparisons.filter(
        (entry) =>
          sameScope(entry.scope, scope) &&
          (entry.sourceSessionId === runtimeSessionId ||
            entry.candidates.some((candidate) => candidate.runtimeSessionId === runtimeSessionId))
      ),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  return store
}

let shared: SessionLineageStore | undefined
/** The app's one journal, over `localStorage`. */
export function sessionLineageStore(): SessionLineageStore {
  return (shared ??= createSessionLineageStore())
}
