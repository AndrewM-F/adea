/*
 * Evidence-based line attribution in the Source Control diff (#405). A line the
 * diff adds is marked only from recorded evidence of who wrote that exact text
 * into that file:
 *
 * - **Agent**: an authoritative `files.changed` event an ACP harness produced for
 *   a session on this worktree carries the digest of the line among the lines its
 *   own edit introduced (`addedLineDigests`, see the types' `attribution.ts`).
 * - **You**: a save from Adea's editor on this device introduced the line (the
 *   editor records the digests of the lines each save added, kept on the device).
 * - **Unknown**: everything else. Terminal and other opaque writes, a harness
 *   that reports no diff, edits outside Adea, rebases and lines too common to
 *   tell apart (blank, a lone brace) are never guessed at.
 *
 * Evidence is matched by exact line text within the same file (or the old path
 * of a rename), so a moved line keeps its author and an edited line loses it.
 * When several records match, the most recent observation wins; agent records
 * observed at the same moment by different sessions are all named. Deleted and
 * context lines are not attributed. This is not git blame and not a claim of
 * authorship beyond the recorded evidence.
 */
import type { RuntimeEvent, Scope } from '@adea-ai/types/dev-runtime'
import {
  ATTRIBUTION_FILE_LINES_MAX,
  attributableAddedLines,
  attributionLineText,
  decodeRuntimeActivityPayload,
  isAttributableLine,
  splitLineDigests,
} from '@adea-ai/types/dev-runtime-activity'

/** One session edit's evidence for one file. */
export type AgentEvidence = Readonly<{
  runtimeSessionId: string
  harnessRunId?: string
  generation: number
  path: string
  digests: ReadonlySet<string>
  /** When the harness reported the edit (the event's `occurredAt`). */
  at: string
}>

/** One editor save's evidence for one file. */
export type HumanEvidence = Readonly<{ path: string; digests: ReadonlySet<string>; at: string }>

export type LineAttribution =
  | Readonly<{ kind: 'agent'; sessions: readonly string[]; runs: readonly string[] }>
  | Readonly<{ kind: 'human' }>
  | Readonly<{ kind: 'unknown'; why: 'no_evidence' | 'too_common' }>

export type AttributionFilter = 'all' | 'agent' | 'human' | 'unknown'

/** The authoritative agent evidence in a window of one session's events. */
export function evidenceFromEvents(events: readonly RuntimeEvent[]): readonly AgentEvidence[] {
  const evidence: AgentEvidence[] = []
  for (const event of events) {
    if (event.kind !== 'files.changed') continue
    // Only the harness's own structured report counts; a hint or a terminal guess never does.
    if (event.source !== 'acp' || event.confidence !== 'authoritative') continue
    let payload
    try {
      payload = decodeRuntimeActivityPayload(event.payload, 'files.changed')
    } catch {
      continue
    }
    for (const file of payload.files) {
      const digests = file.addedLineDigests ? splitLineDigests(file.addedLineDigests) : undefined
      if (!digests || digests.length === 0) continue
      evidence.push({
        runtimeSessionId: event.runtimeSessionId,
        ...(event.harnessRunId ? { harnessRunId: event.harnessRunId } : {}),
        generation: event.generation,
        path: file.path,
        digests: new Set(digests),
        at: event.occurredAt,
      })
    }
  }
  return evidence
}

/** A line's evidence digest: SHA-256 of its normalized text, first 16 hex digits. */
export async function lineDigest(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(attributionLineText(text))
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  let hex = ''
  for (const byte of hash.subarray(0, 8)) hex += byte.toString(16).padStart(2, '0')
  return hex
}

function time(value: string): number {
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed
}

/**
 * Attributes one added line. `paths` are the file's current path and, for a
 * rename, its previous one; evidence for any other file never applies.
 */
export function attributeLine(input: {
  text: string
  digest: string
  paths: readonly string[]
  agent: readonly AgentEvidence[]
  human: readonly HumanEvidence[]
}): LineAttribution {
  if (!isAttributableLine(attributionLineText(input.text)))
    return { kind: 'unknown', why: 'too_common' }
  let latest = Number.NEGATIVE_INFINITY
  let humanLatest = false
  let agents: AgentEvidence[] = []
  for (const record of input.agent) {
    if (!input.paths.includes(record.path) || !record.digests.has(input.digest)) continue
    const at = time(record.at)
    if (at > latest) {
      latest = at
      agents = [record]
      humanLatest = false
    } else if (at === latest && !humanLatest) agents.push(record)
  }
  for (const record of input.human) {
    if (!input.paths.includes(record.path) || !record.digests.has(input.digest)) continue
    const at = time(record.at)
    if (at > latest) {
      latest = at
      humanLatest = true
    }
  }
  if (humanLatest) return { kind: 'human' }
  if (agents.length === 0) return { kind: 'unknown', why: 'no_evidence' }
  const sessions = [...new Set(agents.map((record) => record.runtimeSessionId))]
  const runs = [
    ...new Set(agents.flatMap((record) => (record.harnessRunId ? [record.harnessRunId] : []))),
  ]
  return { kind: 'agent', sessions, runs }
}

/** Keep evidence in its original order, including both paths of a rename. */
export function attributionEvidenceForPaths(
  paths: readonly string[],
  agent: readonly AgentEvidence[],
  human: readonly HumanEvidence[]
): Readonly<{ agent: readonly AgentEvidence[]; human: readonly HumanEvidence[] }> {
  return {
    agent: agent.filter((record) => paths.includes(record.path)),
    human: human.filter((record) => paths.includes(record.path)),
  }
}

export function attributionLabel(
  attribution: LineAttribution,
  titleOf: (runtimeSessionId: string) => string | undefined
): string {
  switch (attribution.kind) {
    case 'agent': {
      const names = attribution.sessions.map((id) => titleOf(id) ?? 'a session')
      return `Written by the agent in ${names.join(', ')}`
    }
    case 'human':
      return 'Your edit, saved in ADEA'
    case 'unknown':
      return attribution.why === 'too_common'
        ? 'Origin unknown: the line is too common to attribute'
        : 'Origin unknown: no recorded edit wrote this line'
  }
}

// ─── Editor saves (device-local evidence) ──────────────────────────────────

type LedgerStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'length' | 'key'>

/** Editor-save evidence kept per worktree on this device. */
export const HUMAN_LEDGER_TTL_MS = 30 * 24 * 60 * 60 * 1000
const HUMAN_LEDGER_PATHS_MAX = 200
const HUMAN_LEDGER_SAVES_PER_PATH = 20
const HUMAN_LEDGER_MAX_CHARS = 512 * 1024

const LEDGER_PREFIX = 'adea.dev-attribution-saves.v1:'

type LedgerRecord = Readonly<{ at: string; digests: string }>
type Ledger = Readonly<{ version: 1; files: Readonly<Record<string, readonly LedgerRecord[]>> }>

export function humanLedgerKey(scope: Scope, worktreeId: string): string {
  return `${LEDGER_PREFIX}${[scope.accountId, scope.workspaceId, scope.runtimeNodeId, worktreeId]
    .map(encodeURIComponent)
    .join(':')}`
}

function readLedger(storage: LedgerStorage | undefined, key: string): Ledger {
  try {
    const raw = storage?.getItem(key)
    if (!raw || raw.length > HUMAN_LEDGER_MAX_CHARS) return { version: 1, files: {} }
    const parsed = JSON.parse(raw) as { version?: unknown; files?: unknown }
    if (parsed.version !== 1 || typeof parsed.files !== 'object' || parsed.files === null)
      return { version: 1, files: {} }
    const files: Record<string, LedgerRecord[]> = {}
    for (const [path, records] of Object.entries(parsed.files as Record<string, unknown>)) {
      if (!Array.isArray(records)) continue
      const kept = records.filter(
        (record): record is LedgerRecord =>
          typeof record === 'object' &&
          record !== null &&
          typeof (record as LedgerRecord).at === 'string' &&
          typeof (record as LedgerRecord).digests === 'string' &&
          splitLineDigests((record as LedgerRecord).digests) !== undefined
      )
      if (kept.length > 0) files[path] = kept.slice(-HUMAN_LEDGER_SAVES_PER_PATH)
    }
    return { version: 1, files }
  } catch {
    return { version: 1, files: {} }
  }
}

/** The editor-save evidence of one worktree, expired records dropped. */
export function loadHumanEvidence(
  storage: LedgerStorage | undefined,
  key: string,
  now: Date
): readonly HumanEvidence[] {
  const evidence: HumanEvidence[] = []
  for (const [path, records] of Object.entries(readLedger(storage, key).files))
    for (const record of records) {
      if (now.getTime() - time(record.at) > HUMAN_LEDGER_TTL_MS) continue
      evidence.push({ path, at: record.at, digests: new Set(splitLineDigests(record.digests)) })
    }
  return evidence
}

/** Removes the ledgers of worktrees whose saves have all expired: nothing reads them any more. */
function dropExpiredLedgers(storage: LedgerStorage, now: Date) {
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index))
  for (const key of keys)
    if (key?.startsWith(LEDGER_PREFIX) && loadHumanEvidence(storage, key, now).length === 0)
      storage.removeItem(key)
}

const evidenceListeners = new Set<(key: string) => void>()

/**
 * Calls `listener` with the ledger key each time an editor save in this window recorded evidence.
 * The save's evidence lands after its file write: a diff read in between attributed the person's
 * new line to no one ("Origin unknown") and kept that label until the diff was read again.
 */
export function onHumanEvidence(listener: (key: string) => void): () => void {
  evidenceListeners.add(listener)
  return () => evidenceListeners.delete(listener)
}

/**
 * Records the lines one editor save introduced (the saved text against the
 * text the editor last loaded or saved). Nothing is recorded for a save that
 * added no attributable line; a store that refuses the write records nothing.
 */
export async function recordEditorSave(input: {
  storage: LedgerStorage | undefined
  key: string
  path: string
  before: string | undefined
  after: string
  now: Date
}): Promise<boolean> {
  if (!input.storage) return false
  const lines = attributableAddedLines(input.before ?? '', input.after, ATTRIBUTION_FILE_LINES_MAX)
  if (lines.length === 0) return false
  const digests = (await Promise.all(lines.map(lineDigest))).join('')
  const ledger = readLedger(input.storage, input.key)
  const saves: (readonly [string, LedgerRecord])[] = [
    [input.path, { at: input.now.toISOString(), digests }],
  ]
  for (const [path, records] of Object.entries(ledger.files))
    for (const record of records) saves.push([path, record])
  // The newest saves that fit are kept: a full ledger lets its oldest go, never the new one.
  const files = new Map<string, LedgerRecord[]>()
  let room = HUMAN_LEDGER_MAX_CHARS - 1024
  for (const [path, record] of saves.toSorted(
    (left, right) => time(right[1].at) - time(left[1].at)
  )) {
    const size = JSON.stringify([path, record]).length
    const kept = files.get(path) ?? []
    if (
      size > room ||
      input.now.getTime() - time(record.at) > HUMAN_LEDGER_TTL_MS ||
      kept.length >= HUMAN_LEDGER_SAVES_PER_PATH ||
      (kept.length === 0 && files.size >= HUMAN_LEDGER_PATHS_MAX)
    )
      continue
    room -= size
    files.set(path, [record, ...kept])
  }
  try {
    const text = JSON.stringify({ version: 1, files: Object.fromEntries(files) })
    // A worktree's first save is when the store grows by a ledger.
    if (input.storage.getItem(input.key) === null) dropExpiredLedgers(input.storage, input.now)
    input.storage.setItem(input.key, text)
    for (const listener of evidenceListeners) listener(input.key)
    return true
  } catch {
    return false
  }
}
