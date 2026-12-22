// Durable harness run history (#400): the bounded store behind
// `dev.harness.runs` and the resume-as-new-generation substrate.
//
// Retention mirrors the local-stack supervision records: bounded per scope,
// oldest TERMINAL records drop first, an active run is never evicted, and
// every run keeps its observed transitions (bounded per run) so history shows
// observed facts, not guesses. Every change is one line appended to a JSONL
// journal and flushed before the call returns (runs.jsonl, compacted through a
// temporary file, fsync, rename and directory fsync once it holds twice what is
// live), so a crash cannot lose an acknowledged run record. A transition used to
// read the whole store three times and rewrite all of it.
//
// The `transitions` journal is host-side diagnostic history; it never crosses
// the wire inside the `HarnessRun` DTO (its strict decoder allows no extra
// keys) — status changes surface as canonical runtime events instead.
import { join } from 'node:path'

import type {
  HarnessRun,
  HarnessRunState,
  RuntimeEvent,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import { createDurableJsonStore } from '../host-store'
import { createJsonlJournal, removeLegacyFile } from '../jsonl-journal'
import { RUN_TERMINAL_STATES, RunStatusError, assertRunTransition } from './status'

/** One observed status transition on a run (bounded per run). */
type RunTransition = Readonly<{
  from: HarnessRunState
  to: HarnessRunState
  source: RuntimeEvent['source']
  observedAt: string
  detail?: string
}>

type StoredHarnessRun = HarnessRun & { transitions?: RunTransition[] }

/** Maximum retained runs per scope; terminal runs drop oldest-first. */
export const MAX_RETAINED_RUNS = 200
/** Maximum retained observed transitions per run. */
export const MAX_TRANSITIONS_PER_RUN = 50

function sameScope(left: Scope, right: Scope): boolean {
  return (
    left.accountId === right.accountId &&
    left.workspaceId === right.workspaceId &&
    left.runtimeNodeId === right.runtimeNodeId
  )
}

function stripTransitions(run: StoredHarnessRun): HarnessRun {
  const { transitions: _, ...rest } = run
  return { ...rest }
}

function endedAt(run: StoredHarnessRun): string {
  return run.finishedAt ?? run.startedAt ?? ''
}

export type RunHistoryStore = Readonly<{
  list(): HarnessRun[]
  get(id: string): HarnessRun | undefined
  append(run: HarnessRun): void
  replace(run: HarnessRun): void
  transitions(runId: string): readonly RunTransition[]
  /**
   * The counts-only projection of every run in the shared registry whose
   * scope has the active scope's accountId and runtimeNodeId (any
   * workspace). Exposes only scope, session id, and state — never the
   * transitions journal — and reads no file but the shared registry.
   */
  sameAccountAndNodeRuns(): readonly Pick<HarnessRun, 'scope' | 'runtimeSessionId' | 'state'>[]
  /**
   * Applies an observed transition through the canonical machine. Same-state
   * re-observation is an idempotent no-op returning the stored run; a legal
   * edge records the observation (bounded), stamps `finishedAt` on terminal
   * states, and returns the updated run; illegal edges and terminal states
   * throw the typed refusal.
   */
  observe(input: {
    runId: string
    to: HarnessRunState
    source: RuntimeEvent['source']
    observedAt: string
    detail?: string
  }): HarnessRun
}>

/** The run journal (jsonl-journal.ts): a header line, then one line per change. */
export const HARNESS_RUNS_FILE = join('dev-runtime', 'harness', 'runs.jsonl')
/** The whole-file JSON store before the journal; read until the first change migrates it. */
const LEGACY_RUNS_FILE = join('dev-runtime', 'harness', 'runs.json')
const JOURNAL_FORMAT = 'adea.harness-runs'
/**
 * The journal is rewritten once it holds twice what is live, and never below this size. At the
 * retention caps (200 runs of up to 50 transitions, about 1.7 MB) that is one rewrite per few
 * hundred transitions, where every transition used to rewrite the whole file.
 */
const COMPACT_MIN_BYTES = 256 * 1024
const COMPACT_RATIO = 2

/** One journal line: a run as it now stands, and the ids of runs retention dropped. */
type JournalLine = Readonly<{ put?: StoredHarnessRun; drop?: readonly string[] }>

function decodeJournalLine(value: unknown): JournalLine {
  const line = value as { put?: unknown; drop?: unknown } | null
  const put = line?.put as { id?: unknown; scope?: unknown } | null | undefined
  if (
    !line ||
    typeof line !== 'object' ||
    (put !== undefined &&
      (!put || typeof put !== 'object' || typeof put.id !== 'string' || !put.scope)) ||
    (line.drop !== undefined &&
      (!Array.isArray(line.drop) || line.drop.some((id) => typeof id !== 'string')))
  )
    throw new TypeError('harness run journal line is malformed')
  return line as JournalLine
}

/** The runs held, in file order, with each run's line size for compaction. */
type Held = Readonly<{
  source: 'journal' | 'legacy' | 'none'
  runs: Map<string, StoredHarnessRun>
  bytes: Map<string, number>
}>

export function createRunHistoryStore(input: {
  dataDir: string
  scope: Scope
  /** Overrides the size below which the journal is never compacted (tests only). */
  compactMinBytes?: number
}): RunHistoryStore {
  const compactMinBytes = input.compactMinBytes ?? COMPACT_MIN_BYTES
  const journal = createJsonlJournal<JournalLine>({
    file: join(input.dataDir, HARNESS_RUNS_FILE),
    format: JOURNAL_FORMAT,
    version: 1,
    label: 'harness runs',
    decode: decodeJournalLine,
  })
  const legacyFile = join(input.dataDir, LEGACY_RUNS_FILE)
  const legacy = createDurableJsonStore<StoredHarnessRun>({
    file: legacyFile,
    schemaVersion: 1,
    label: 'harness runs',
  })
  let held: Held | undefined

  function apply(base: Held, lines: readonly JournalLine[], sizes: readonly number[]): Held {
    const runs = new Map(base.runs)
    const bytes = new Map(base.bytes)
    lines.forEach((line, index) => {
      for (const id of line.drop ?? []) {
        runs.delete(id)
        bytes.delete(id)
      }
      if (line.put) {
        runs.set(line.put.id, line.put)
        bytes.set(line.put.id, sizes[index]!)
      }
    })
    return { source: 'journal', runs, bytes }
  }

  const empty = (source: Held['source']): Held => ({ source, runs: new Map(), bytes: new Map() })

  /**
   * Every run on this device, read from disk only when the journal changed since it was last read
   * (another scope's store appends to the same file; only its new lines are read).
   */
  function current(): Held {
    let read = journal.refresh()
    if (read.kind !== 'missing' && read.kind !== 'reload' && held?.source !== 'journal') {
      journal.forget()
      read = journal.refresh()
    }
    switch (read.kind) {
      case 'unchanged':
        return held!
      case 'tail':
        return (held = read.lines.length === 0 ? held! : apply(held!, read.lines, read.bytes))
      case 'reload':
        return (held = apply(empty('journal'), read.lines, read.bytes))
      case 'missing': {
        // No journal yet: the whole-file store, read fresh (it is written only by older builds).
        const runs = new Map<string, StoredHarnessRun>()
        for (const run of legacy.load().records) runs.set(run.id, run)
        return (held = { source: runs.size > 0 ? 'legacy' : 'none', runs, bytes: new Map() })
      }
    }
  }

  const inScope = (from: Held): StoredHarnessRun[] =>
    [...from.runs.values()].filter((run) => sameScope(run.scope, input.scope))

  /** Rewrites the journal with every live run, then removes the legacy file it replaces. */
  function compact(runs: Map<string, StoredHarnessRun>): Held {
    const lines: string[] = []
    const bytes = new Map<string, number>()
    for (const run of runs.values()) {
      const line = `{"put":${JSON.stringify(run)}}`
      lines.push(line)
      bytes.set(run.id, line.length + 1)
    }
    journal.rewrite(lines)
    removeLegacyFile(legacyFile)
    return { source: 'journal', runs, bytes }
  }

  /**
   * Stores `put` (when given) and drops `drop`, as one line flushed before this returns: a crash
   * leaves the run as it was or as it now is. Only the active scope's runs are ever written or
   * dropped; every other scope's runs stay as they are.
   */
  function write(from: Held, put: StoredHarnessRun | undefined, drop: readonly string[]): void {
    const line = JSON.stringify({
      ...(put ? { put } : {}),
      ...(drop.length > 0 ? { drop } : {}),
    })
    if (line === '{}') return
    // Held as it reads back from disk, never as the caller's object.
    const decoded = decodeJournalLine(JSON.parse(line))
    const next = apply(from, [decoded], [line.length + 1])
    if (from.source !== 'journal') {
      // The first write: start the journal from every run held, migrating a legacy file.
      held = compact(next.runs)
      return
    }
    journal.append(line)
    held = next
    let live = 0
    for (const size of next.bytes.values()) live += size
    if (journal.size() > compactMinBytes && journal.size() > COMPACT_RATIO * live) {
      try {
        held = compact(next.runs)
      } catch {
        // The change is appended and durable; the next write compacts again. Failing here would
        // report a stored change as refused.
      }
    }
  }

  /** Bounded retention: cap total runs per scope, dropping the oldest
   * terminal runs; an active run is never evicted. Returns the ids to drop. */
  function retentionDrops(records: StoredHarnessRun[]): string[] {
    if (records.length <= MAX_RETAINED_RUNS) return []
    return records
      .filter((run) => RUN_TERMINAL_STATES.includes(run.state))
      .toSorted((left, right) => endedAt(left).localeCompare(endedAt(right)))
      .slice(0, records.length - MAX_RETAINED_RUNS)
      .map((run) => run.id)
  }

  // What leaves the store is a copy: the held runs are never handed out to be changed.
  const copy = <T>(value: T): T => structuredClone(value)

  return {
    list: () => inScope(current()).map((run) => copy(stripTransitions(run))),
    get: (id) => {
      const found = current().runs.get(id)
      return found && sameScope(found.scope, input.scope)
        ? copy(stripTransitions(found))
        : undefined
    },
    append: (run) => {
      const from = current()
      const stored = from.runs.get(run.id)
      // An id another scope holds is never replaced from this one.
      if (stored && !sameScope(stored.scope, input.scope)) return
      const records = inScope(from)
      const next = stored
        ? records.map((entry) => (entry.id === run.id ? run : entry))
        : [...records, run]
      const drop = retentionDrops(next)
      write(from, drop.includes(run.id) ? undefined : run, drop)
    },
    replace: (run) => {
      const from = current()
      const stored = from.runs.get(run.id)
      // Replacing a run this scope does not hold changes nothing.
      if (!stored || !sameScope(stored.scope, input.scope)) return
      // Callers hold the run without its journal, which stays.
      write(
        from,
        { ...(stored.transitions ? { transitions: stored.transitions } : {}), ...run },
        []
      )
    },
    transitions: (runId) => {
      const found = current().runs.get(runId)
      return found && sameScope(found.scope, input.scope) ? copy(found.transitions ?? []) : []
    },
    sameAccountAndNodeRuns: () =>
      [...current().runs.values()]
        .filter(
          (run) =>
            run.scope.accountId === input.scope.accountId &&
            run.scope.runtimeNodeId === input.scope.runtimeNodeId
        )
        .map((run) => ({
          scope: copy(run.scope),
          runtimeSessionId: run.runtimeSessionId,
          state: run.state,
        })),
    observe({ runId, to, source, observedAt, detail }) {
      const from = current()
      const run = from.runs.get(runId)
      if (!run || !sameScope(run.scope, input.scope)) {
        throw { code: 'not_found', retryable: false, message: 'harness run not found' }
      }
      let changed: boolean
      try {
        changed = assertRunTransition(run.state, to)
      } catch (error) {
        if (error instanceof RunStatusError) {
          // Typed contract refusals, never a raw throw through the gate.
          throw {
            code: error.code === 'already_completed' ? 'already_completed' : 'invalid_state',
            retryable: false,
            message: error.message,
          }
        }
        throw error
      }
      if (!changed) return copy(stripTransitions(run))
      const transitions = [
        ...(run.transitions ?? []),
        { from: run.state, to, source, observedAt, ...(detail !== undefined ? { detail } : {}) },
      ].slice(-MAX_TRANSITIONS_PER_RUN)
      const next: StoredHarnessRun = {
        ...run,
        state: to,
        transitions,
        ...(RUN_TERMINAL_STATES.includes(to) ? { finishedAt: observedAt } : {}),
        version: run.version + 1,
      }
      const drop = retentionDrops(
        inScope(from).map((entry) => (entry.id === next.id ? next : entry))
      )
      write(from, drop.includes(next.id) ? undefined : next, drop)
      return copy(stripTransitions(next))
    },
  }
}

/** Re-exported for the register's active-run fencing (single source of truth). */
