// Workspace memory (ADR 0012, "Memory"): the `memory_entry` content type of
// the desktop local content store. Contract: docs/specs/local-content.md
// ("Workspace memory").
//
// Each entry is one owner-only JSON record under `local-content/memory/`
// whose text is sealed with AES-256-GCM under the device key. The associated
// data binds `schemaVersion || keyVersion || workspaceId || contentId ||
// contentType`, so a record copied or re-labelled into another workspace
// fails authentication instead of opening: reads always authenticate under
// the workspace the caller is authorized for, never the workspace the file
// claims. Metadata (id, workspace, source, status, timestamps, revision) is
// workspace metadata; the text is restricted local content and never leaves
// this module except to the authorized workspace's own callers.
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { writeFileDurably } from '../durable-file'
import { isMissing, isNewerFormat, readSaved, setAsideUnusable } from '../set-aside'

import {
  workspaceMemoryLimits,
  type WorkspaceMemoryEntry,
  type WorkspaceMemorySnapshot,
} from '../../../../../packages/types/src/index'
import { compileMemoryPreamble, newestFirst, type MemoryPreamble } from './preamble'
import {
  decideMemoryPromotion,
  memoryProvenanceRecord,
  recordedAgentOrigin,
  storedMemoryOrigin,
  type MemoryAgentTrace,
} from './provenance'

const MEMORY_CONTENT_TYPE = 'memory_entry'
const SCHEMA_VERSION = 1
const KEY_VERSION = 1
const AAD_SEPARATOR = '\u001f'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export type MemoryErrorCode =
  | 'memory_invalid_input'
  | 'memory_not_found'
  | 'memory_stale_revision'
  | 'memory_limit_exceeded'
  | 'memory_invalid_state'
  | 'memory_unavailable'

/** A typed store refusal. The message is the stable code, never text. */
export class MemoryStoreError extends Error {
  readonly code: MemoryErrorCode
  constructor(code: MemoryErrorCode) {
    super(code)
    this.code = code
    this.name = 'MemoryStoreError'
  }
}

type StoredRecord = {
  schemaVersion: number
  keyVersion: number
  contentType: string
  id: string
  workspaceId: string
  source: WorkspaceMemoryEntry['source']
  /** Absent on records written before origins existed; read through `storedMemoryOrigin`. */
  origin?: WorkspaceMemoryEntry['origin']
  status: WorkspaceMemoryEntry['status']
  createdAt: string
  updatedAt: string
  revision: number
  nonce: string
  tag: string
  ciphertext: string
}

type Settings = {
  version: 1
  injection: Record<string, boolean>
  /** Set once a damaged file was replaced: a workspace not named here may have been switched off. */
  others?: false
}

export type MemoryStore = Readonly<{
  list(workspaceId: string): WorkspaceMemorySnapshot
  create(workspaceId: string, input: { text: unknown }): WorkspaceMemoryEntry
  /** An agent proposal: stored `pending` with source `agent`. `origin` is the
   *  host-resolved harness trace of the proposing run; it is validated, and a
   *  malformed trace refuses `memory_invalid_input`. */
  propose(
    workspaceId: string,
    input: { text: unknown; origin: MemoryAgentTrace }
  ): WorkspaceMemoryEntry
  update(
    workspaceId: string,
    input: { entryId: unknown; expectedRevision: unknown; text: unknown }
  ): WorkspaceMemoryEntry
  remove(workspaceId: string, input: { entryId: unknown; expectedRevision: unknown }): void
  accept(
    workspaceId: string,
    input: { entryId: unknown; expectedRevision: unknown }
  ): WorkspaceMemoryEntry
  reject(workspaceId: string, input: { entryId: unknown; expectedRevision: unknown }): void
  injectionEnabled(workspaceId: string): boolean
  setInjectionEnabled(workspaceId: string, enabled: unknown): boolean
  /** Delete authenticated workspace-owned notes and its injection override.
   * Refuses ambiguous/unreadable ownership before touching any record. */
  validateWorkspacePurge(workspaceId: string): number
  purgeWorkspace(workspaceId: string): number
  /** The launch preamble for the workspace's ACTIVE entries, or undefined
   *  when injection is off or there is nothing to inject. */
  preamble(workspaceId: string): MemoryPreamble | undefined
}>

export function assertMemoryWorkspaceId(value: unknown): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new MemoryStoreError('memory_invalid_input')
  }
  return value
}

function entryIdOf(value: unknown): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new MemoryStoreError('memory_invalid_input')
  }
  return value
}

function revisionOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new MemoryStoreError('memory_invalid_input')
  }
  return value
}

/** Entry text: trimmed, non-empty, at most the entry bound, no NUL. */
function normalizeMemoryText(value: unknown): string {
  if (typeof value !== 'string') throw new MemoryStoreError('memory_invalid_input')
  const text = value.replace(/\r\n?/g, '\n').trim()
  if (text.length < 1 || text.length > workspaceMemoryLimits.entryMaxChars || text.includes('\0')) {
    throw new MemoryStoreError('memory_invalid_input')
  }
  return text
}

function associatedData(workspaceId: string, id: string): Buffer {
  return Buffer.from(
    [String(SCHEMA_VERSION), String(KEY_VERSION), workspaceId, id, MEMORY_CONTENT_TYPE].join(
      AAD_SEPARATOR
    ),
    'utf8'
  )
}

/** Flushed temp file, rename, flushed directory: a crash leaves the old record or the new one. */
function writeAtomic(file: string, value: unknown): void {
  writeFileDurably(file, JSON.stringify(value), { mode: 0o600 })
}

// The names `writeAtomic` gives its temp files. A crash between the write and
// the rename strands one; it is never read as a record, so the committed file
// it was meant to replace is still the truth and the stranded copy is garbage.
const ABANDONED_RECORD_WRITE = /^[0-9a-f-]{36}\.json\.[0-9a-f]{12}\.tmp$/
const ABANDONED_SETTINGS_WRITE = /^memory-settings\.json\.[0-9a-f]{12}\.tmp$/

/** Removes writes a crash left behind; returns how many it removed. */
function sweepAbandonedWrites(directory: string, pattern: RegExp): number {
  let removed = 0
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch {
    return 0
  }
  for (const name of names) {
    if (!pattern.test(name)) continue
    const file = join(directory, name)
    // Only plain files: never follow or remove anything else under this name.
    if (!lstatSync(file).isFile()) continue
    rmSync(file, { force: true })
    removed += 1
  }
  return removed
}

function toEntry(record: StoredRecord, text: string): WorkspaceMemoryEntry {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    text,
    source: record.source,
    origin: storedMemoryOrigin(record),
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    revision: record.revision,
  }
}

function requireRevision(record: StoredRecord, expected: unknown): void {
  if (record.revision !== revisionOf(expected)) {
    throw new MemoryStoreError('memory_stale_revision')
  }
}

export function createMemoryStore(options: {
  /** The local content directory; records live in its `memory/` child. */
  contentDir: string
  key: () => Buffer
  now?: () => number
}): MemoryStore {
  const dir = join(options.contentDir, 'memory')
  const settingsFile = join(options.contentDir, 'memory-settings.json')
  const now = options.now ?? Date.now
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // A write interrupted by a crash must not keep sealed text on disk past the
  // next start: committed records are unaffected, stranded copies are removed.
  sweepAbandonedWrites(dir, ABANDONED_RECORD_WRITE)
  sweepAbandonedWrites(options.contentDir, ABANDONED_SETTINGS_WRITE)

  function iso(): string {
    return new Date(now()).toISOString()
  }

  function recordFile(id: string): string {
    return join(dir, `${id}.json`)
  }

  function seal(workspaceId: string, id: string, text: string) {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', options.key(), nonce)
    cipher.setAAD(associatedData(workspaceId, id))
    const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
    return {
      nonce: nonce.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    }
  }

  /** Opens a record under the AUTHORIZED workspace; any mismatch throws. */
  function open(record: StoredRecord, workspaceId: string): string {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      options.key(),
      Buffer.from(record.nonce, 'base64'),
      { authTagLength: 16 }
    )
    decipher.setAAD(associatedData(workspaceId, record.id))
    decipher.setAuthTag(Buffer.from(record.tag, 'base64'))
    return Buffer.concat([
      decipher.update(Buffer.from(record.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8')
  }

  /** One stored record; 'damaged' when a file is there but cannot be used. */
  function loadRecord(id: string): StoredRecord | 'damaged' | undefined {
    try {
      const parsed = JSON.parse(readFileSync(recordFile(id), 'utf8')) as StoredRecord
      if (parsed?.contentType !== MEMORY_CONTENT_TYPE || parsed.id !== id) return 'damaged'
      return parsed
    } catch (error) {
      return isMissing(error) ? undefined : 'damaged'
    }
  }

  function readRecord(id: string): StoredRecord | undefined {
    const record = loadRecord(id)
    return record === 'damaged' ? undefined : record
  }

  /** The workspace's records, and how many files are too damaged to say whose they are. */
  function scanRecords(workspaceId: string): { records: StoredRecord[]; damaged: number } {
    const records: StoredRecord[] = []
    let damaged = 0
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch (error) {
      if (isMissing(error)) return { records, damaged }
      // Never an empty list: that reads as if every note were gone.
      throw new MemoryStoreError('memory_unavailable')
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -'.json'.length)
      if (!UUID_PATTERN.test(id)) continue
      const record = loadRecord(id)
      if (record === 'damaged') damaged += 1
      else if (record?.workspaceId === workspaceId) records.push(record)
    }
    return { records, damaged }
  }

  function workspaceRecords(workspaceId: string): StoredRecord[] {
    return scanRecords(workspaceId).records
  }

  function purgeRecords(workspaceId: string) {
    const id = assertMemoryWorkspaceId(workspaceId)
    const records = workspaceRecords(id)
    // Unknown ownership or filesystem indirection must never be silently skipped.
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      const entryId = name.slice(0, -5)
      const stat = lstatSync(join(dir, name))
      const record = UUID_PATTERN.test(entryId) ? readRecord(entryId) : undefined
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        !record ||
        !UUID_PATTERN.test(record.workspaceId)
      )
        throw new MemoryStoreError('memory_unavailable')
    }
    // A relabelled file cannot make deletion consume another workspace's
    // ciphertext. Authenticate the complete set before the first unlink.
    try {
      for (const record of records) open(record, id)
    } catch {
      throw new MemoryStoreError('memory_unavailable')
    }
    const settingsStat = lstatSync(settingsFile, { throwIfNoEntry: false })
    if (settingsStat) {
      if (!settingsStat.isFile() || settingsStat.isSymbolicLink())
        throw new MemoryStoreError('memory_unavailable')
      const settings = JSON.parse(readFileSync(settingsFile, 'utf8')) as Settings
      if (
        settings?.version !== 1 ||
        !settings.injection ||
        typeof settings.injection !== 'object' ||
        Array.isArray(settings.injection) ||
        Object.entries(settings.injection).some(
          ([key, value]) => !UUID_PATTERN.test(key) || typeof value !== 'boolean'
        )
      )
        throw new MemoryStoreError('memory_unavailable')
    }
    return records
  }

  function readEntries(workspaceId: string): {
    entries: WorkspaceMemoryEntry[]
    unreadable: number
  } {
    const entries: WorkspaceMemoryEntry[] = []
    const { records, damaged } = scanRecords(workspaceId)
    let unreadable = damaged
    for (const record of records) {
      try {
        entries.push(toEntry(record, open(record, workspaceId)))
      } catch {
        unreadable += 1
      }
    }
    return { entries: entries.toSorted(newestFirst), unreadable }
  }

  /** The workspace's record by id; foreign or absent ids read as not found. */
  function requireRecord(workspaceId: string, entryId: unknown): StoredRecord {
    const id = entryIdOf(entryId)
    const record = readRecord(id)
    if (!record || record.workspaceId !== workspaceId) {
      throw new MemoryStoreError('memory_not_found')
    }
    return record
  }

  function insert(
    workspaceId: string,
    text: string,
    source: WorkspaceMemoryEntry['source'],
    status: WorkspaceMemoryEntry['status'],
    origin: WorkspaceMemoryEntry['origin']
  ): WorkspaceMemoryEntry {
    const existing = workspaceRecords(workspaceId)
    if (existing.length >= workspaceMemoryLimits.entriesPerWorkspace) {
      throw new MemoryStoreError('memory_limit_exceeded')
    }
    if (
      status === 'pending' &&
      existing.filter((record) => record.status === 'pending').length >=
        workspaceMemoryLimits.pendingPerWorkspace
    ) {
      throw new MemoryStoreError('memory_limit_exceeded')
    }
    const id = randomUUID()
    const at = iso()
    const record: StoredRecord = {
      schemaVersion: SCHEMA_VERSION,
      keyVersion: KEY_VERSION,
      contentType: MEMORY_CONTENT_TYPE,
      id,
      workspaceId,
      source,
      origin,
      status,
      createdAt: at,
      updatedAt: at,
      revision: 1,
      ...seal(workspaceId, id, text),
    }
    writeAtomic(recordFile(id), record)
    return toEntry(record, text)
  }

  /**
   * The saved settings; undefined when they are damaged. Throws when they cannot be read or are a
   * newer version's: what they hold is not known here, so nothing may be saved over them.
   */
  function savedSettings(): Settings | undefined {
    let text: string | undefined
    try {
      text = readSaved(settingsFile)
    } catch {
      throw new MemoryStoreError('memory_unavailable')
    }
    if (text === undefined) return { version: 1, injection: {} }
    let parsed: Settings
    try {
      parsed = JSON.parse(text) as Settings
    } catch {
      return undefined
    }
    if (isNewerFormat(parsed?.version, 1)) throw new MemoryStoreError('memory_unavailable')
    const injection = parsed?.injection
    if (parsed?.version !== 1 || !injection || typeof injection !== 'object') return undefined
    if (Array.isArray(injection)) return undefined
    return {
      version: 1,
      injection: { ...injection },
      ...(parsed.others === false ? { others: false } : {}),
    }
  }

  /** Changes the settings; a damaged file is kept beside the new one. */
  function changeSettings(change: (injection: Record<string, boolean>) => void): void {
    const settings = savedSettings()
    if (!settings) setAsideUnusable(settingsFile)
    const next: Settings = settings ?? { version: 1, injection: {}, others: false }
    change(next.injection)
    writeAtomic(settingsFile, next)
  }

  /**
   * On until switched off. Settings that are damaged or not known here read as off, a damaged file
   * until the person chooses again: notes never go to agents after somebody may have stopped them.
   */
  function injectionEnabled(workspaceId: string): boolean {
    const id = assertMemoryWorkspaceId(workspaceId)
    let settings: Settings | undefined
    try {
      settings = savedSettings()
    } catch {
      return false
    }
    if (!settings) return false
    return (settings.injection[id] ?? settings.others ?? true) === true
  }

  return Object.freeze({
    list(workspaceId) {
      const id = assertMemoryWorkspaceId(workspaceId)
      const { entries, unreadable } = readEntries(id)
      return { entries, injectionEnabled: injectionEnabled(id), unreadable }
    },
    create(workspaceId, input) {
      const id = assertMemoryWorkspaceId(workspaceId)
      return insert(id, normalizeMemoryText(input.text), 'user', 'active', { kind: 'user' })
    },
    propose(workspaceId, input) {
      const id = assertMemoryWorkspaceId(workspaceId)
      const origin = recordedAgentOrigin(input.origin)
      if (!origin) throw new MemoryStoreError('memory_invalid_input')
      return insert(id, normalizeMemoryText(input.text), 'agent', 'pending', origin)
    },
    update(workspaceId, input) {
      const id = assertMemoryWorkspaceId(workspaceId)
      const record = requireRecord(id, input.entryId)
      requireRevision(record, input.expectedRevision)
      const text = normalizeMemoryText(input.text)
      const next: StoredRecord = {
        ...record,
        updatedAt: iso(),
        revision: record.revision + 1,
        ...seal(id, record.id, text),
      }
      writeAtomic(recordFile(record.id), next)
      return toEntry(next, text)
    },
    remove(workspaceId, input) {
      const id = assertMemoryWorkspaceId(workspaceId)
      const record = requireRecord(id, input.entryId)
      requireRevision(record, input.expectedRevision)
      rmSync(recordFile(record.id), { force: true })
    },
    accept(workspaceId, input) {
      const id = assertMemoryWorkspaceId(workspaceId)
      const record = requireRecord(id, input.entryId)
      // The canonical provenance/audience guard: promotion carries the
      // record's own provenance and audience through unchanged and pins the
      // revision that becomes active, so a concurrent edit refuses instead
      // of being overwritten.
      const decision = decideMemoryPromotion({
        entry: memoryProvenanceRecord({ ...record, origin: storedMemoryOrigin(record) }),
        authorizedWorkspaceId: id,
        expectedRevision: revisionOf(input.expectedRevision),
      })
      if (!decision.allowed) {
        // A foreign audience is indistinguishable from an absent entry; a
        // presented provenance change is invalid input.
        if (decision.reason === 'memory_audience_mismatch')
          throw new MemoryStoreError('memory_not_found')
        if (decision.reason === 'memory_provenance_mismatch')
          throw new MemoryStoreError('memory_invalid_input')
        if (decision.reason === 'memory_stale_revision')
          throw new MemoryStoreError('memory_stale_revision')
        throw new MemoryStoreError('memory_invalid_state')
      }
      // The text must still authenticate under this workspace before the
      // proposal becomes memory; a tampered record never gets promoted.
      const text = open(record, id)
      const next: StoredRecord = {
        ...record,
        status: decision.plan.to,
        updatedAt: iso(),
        revision: decision.plan.nextRevision,
      }
      writeAtomic(recordFile(record.id), next)
      return toEntry(next, text)
    },
    reject(workspaceId, input) {
      const id = assertMemoryWorkspaceId(workspaceId)
      const record = requireRecord(id, input.entryId)
      requireRevision(record, input.expectedRevision)
      if (record.status !== 'pending') throw new MemoryStoreError('memory_invalid_state')
      // A rejected proposal is deleted (ADR 0012), never kept as a tombstone.
      rmSync(recordFile(record.id), { force: true })
    },
    injectionEnabled,
    validateWorkspacePurge: (workspaceId) => purgeRecords(workspaceId).length,
    purgeWorkspace(workspaceId) {
      const id = assertMemoryWorkspaceId(workspaceId)
      const records = purgeRecords(id)
      for (const record of records) rmSync(recordFile(record.id), { force: true })
      // A retry after a crash also drops writes the crash stranded. They name
      // no workspace, but none is live, so removing them cannot lose a record.
      sweepAbandonedWrites(dir, ABANDONED_RECORD_WRITE)
      sweepAbandonedWrites(options.contentDir, ABANDONED_SETTINGS_WRITE)
      changeSettings((injection) => delete injection[id])
      return records.length
    },
    setInjectionEnabled(workspaceId, enabled) {
      const id = assertMemoryWorkspaceId(workspaceId)
      if (typeof enabled !== 'boolean') throw new MemoryStoreError('memory_invalid_input')
      changeSettings((injection) => (injection[id] = enabled))
      return enabled
    },
    preamble(workspaceId) {
      const id = assertMemoryWorkspaceId(workspaceId)
      if (!injectionEnabled(id)) return undefined
      const active = readEntries(id).entries.filter((entry) => entry.status === 'active')
      return compileMemoryPreamble(active)
    },
  })
}
