// Durable JSON record store for the M10 #34 grant authorities.
//
// Writes are atomic (temporary file in the same directory, fsync, rename, then
// a directory fsync) and never exceed owner-only file modes. Reads fail closed
// on corruption and retain the unread file under a `.corrupt-<time>` name for
// export/recovery, exactly as the Dev Runtime contract requires: unknown state
// is never coerced into success and the input is never silently rewritten or
// deleted. A store a newer build wrote is not damaged: it stays where it is and
// is neither read nor written (`unsupported_version`), so that build finds it.
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { Database } from 'bun:sqlite'

import { writeFullySync } from '../durable-file'
import { DevAuthorityError } from './authority'

export type StoreEnvelope<T> = Readonly<{
  schemaVersion: number
  savedAt: string
  records: ReadonlyArray<T>
}>

/**
 * Writes and flushes the whole of `value` to a new owner-only file, or removes it and throws: a
 * cut-off copy must never replace the stored file.
 */
function writeTemporary(temporary: string, value: string): void {
  const handle = openSync(temporary, 'wx', 0o600)
  try {
    try {
      writeFullySync(handle, Buffer.from(value, 'utf8'))
      fsyncSync(handle)
    } finally {
      closeSync(handle)
    }
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // The write's own error is what matters.
    }
    throw error
  }
}

export function createDurableJsonStore<T>(options: {
  file: string
  schemaVersion: number
  label: string
  /**
   * Opt-in. Reuses the parsed envelope only when a fresh read returns identical JSON.
   * Callers must not mutate the shared parsed records.
   */
  memoizeParsed?: boolean
  /**
   * What a store a newer build saved is to this one. `refuse` (the default): load and save refuse
   * it. The others are for stores read while the app starts, which one refusal would stop at every
   * start: `empty` loads nothing and still refuses to save; `replace` loads nothing and a save
   * keeps the newer file aside first, for state that is made again by signing in or by use.
   */
  onNewer?: 'refuse' | 'empty' | 'replace'
}) {
  const { file, schemaVersion, label, memoizeParsed = false, onNewer = 'refuse' } = options
  let memo: { raw: string; envelope: StoreEnvelope<T> } | undefined
  /** The damaged file at `file` could not be kept aside yet, so nothing may replace it. */
  let unkept = false
  /** The damaged file at `file` was copied aside: it is not copied again at every load. */
  let copied = false

  function keepAside(suffix: 'corrupt' | 'newer'): boolean {
    const aside = `${file}.${suffix}-${Date.now()}`
    try {
      // A rename keeps the exact bytes and needs no room on a full disk.
      renameSync(file, aside)
      return true
    } catch {
      // Windows refuses it while another program has the file open.
    }
    if (copied) return true
    try {
      copyFileSync(file, aside)
      copied = true
      return true
    } catch {
      rmSync(aside, { force: true })
      return false
    }
  }

  function retain(code: 'corrupt_state' | 'unsupported_version'): never {
    unkept = !keepAside('corrupt')
    memo = undefined
    throw new DevAuthorityError(code, `${label} store was retained unread (${code})`)
  }

  function refuseNewer(): never {
    memo = undefined
    throw new DevAuthorityError(
      'unsupported_version',
      `${label} was saved by a newer version of Adea; update Adea to use it (unsupported_version)`
    )
  }

  /**
   * Refuses to replace a newer build's store: a caller that could not load it must not save its
   * own empty state over it. Every envelope starts with its version, so only that is read.
   */
  function refuseReplacingNewer(): void {
    if (!existsSync(file)) return
    if (unkept && !keepAside('corrupt'))
      throw new DevAuthorityError(
        'unavailable',
        `${label} is damaged and could not be kept aside, so it was not replaced`
      )
    unkept = false
    if (!existsSync(file)) return
    const head = Buffer.alloc(64)
    const handle = openSync(file, 'r')
    let length: number
    try {
      length = readSync(handle, head, 0, head.length, 0)
    } finally {
      closeSync(handle)
    }
    const version = /^\{"schemaVersion":(\d+)[,}]/.exec(head.toString('utf8', 0, length))?.[1]
    if (version === undefined || Number(version) <= schemaVersion) return
    if (onNewer !== 'replace' || !keepAside('newer')) refuseNewer()
  }

  function ensureOwnerOnly(): void {
    const directory = dirname(file)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    chmodSync(directory, 0o700)
    if (!existsSync(file)) return
    const stats = lstatSync(file)
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new DevAuthorityError('corrupt_state', `${label} store is not a regular file`)
    }
    chmodSync(file, 0o600)
  }

  function load(): StoreEnvelope<T> {
    ensureOwnerOnly()
    if (!existsSync(file)) {
      memo = undefined
      return { schemaVersion, savedAt: '', records: [] }
    }
    const raw = readFileSync(file, 'utf8')
    // A same-size external write can leave the file metadata unchanged. Never use it as
    // evidence that the durable worktree records are still current.
    if (memo?.raw === raw) return memo.envelope
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      retain('corrupt_state')
    }
    const candidate = parsed as Partial<StoreEnvelope<T>> | null
    if (typeof candidate?.schemaVersion === 'number' && candidate.schemaVersion > schemaVersion) {
      if (onNewer === 'refuse') refuseNewer()
      memo = undefined
      return { schemaVersion, savedAt: '', records: [] }
    }
    if (!candidate || typeof candidate !== 'object' || !Array.isArray(candidate.records)) {
      retain('corrupt_state')
    }
    if (candidate.schemaVersion !== schemaVersion) retain('unsupported_version')
    const envelope = parsed as StoreEnvelope<T>
    if (memoizeParsed) memo = { raw, envelope }
    return envelope
  }

  function save(records: ReadonlyArray<T>): void {
    ensureOwnerOnly()
    refuseReplacingNewer()
    const envelope: StoreEnvelope<T> = {
      schemaVersion,
      savedAt: new Date().toISOString(),
      records,
    }
    memo = undefined
    replaceFile(file, JSON.stringify(envelope))
    copied = false
  }

  return Object.freeze({ load, save })
}

const SQLITE_FORMAT_VERSION = 1
const MIGRATION_LEDGER_VERSION = 1
const SQLITE_MIGRATION_STAGES = ['before_commit'] as const

type DurableStoreScope = Readonly<{
  accountId: string
  workspaceId: string
  runtimeNodeId: string
}>

/** How long an item-write connection stays open after the last write. */
const ITEM_CONNECTION_IDLE_MS = 1_000

type DurableSqliteMigrationStage = (typeof SQLITE_MIGRATION_STAGES)[number]

type DurableSqliteOptions<T> = Readonly<{
  file: string
  schemaVersion: number
  label: string
  /** The pre-SQLite envelope remains readable and is never deleted. */
  legacyFile?: string
  /** Optional scope binding prevents a database from crossing host authorities. */
  scope?: DurableStoreScope
  /**
   * Test-only crash seam. Throwing from this callback happens inside the
   * migration transaction; SQLite rolls back and the next open retries from
   * the untouched legacy file.
   */
  onMigrationStage?: (stage: DurableSqliteMigrationStage) => void
  /** Convert legacy JSON into this scope's records; undefined skips a source
   * that belongs to another scope while establishing a native-state guard. */
  migrateLegacy?: (value: unknown) => ReadonlyArray<T> | undefined
  /** Validate decoded records inside the SQLite corruption-retention boundary. */
  validateRecords?: (records: ReadonlyArray<T>) => void
  /**
   * Older row schema versions `load` still reads (the envelope reports which one it found), so an
   * authority can migrate them; every write stamps `schemaVersion`, which an older build refuses.
   */
  readableSchemaVersions?: readonly number[]
}>

/** One keyed item kept in its own row beside the authority row (see `commit`). */
type DurableSqliteItem = Readonly<{ id: string; value: unknown }>

/**
 * One atomic write: the authority row (when given), item rows upserted and removed. With
 * `replaceItems`, every stored item is removed first, so the items become exactly `upserts`.
 */
export type DurableSqliteCommit<T> = Readonly<{
  records?: ReadonlyArray<T>
  upserts?: ReadonlyArray<DurableSqliteItem>
  removes?: ReadonlyArray<string>
  replaceItems?: boolean
}>

type MigrationLedger = Readonly<{
  formatVersion: number
  schemaVersion: number
  scopeKey: string
  databaseId: string
  sourceDigest: string
  origin: 'legacy' | 'native'
  state: 'pending' | 'complete'
}>

type SqliteRecord = Readonly<{
  id: number
  scopeKey: string
  accountId: string
  workspaceId: string
  runtimeNodeId: string
  schemaVersion: number
  savedAt: string
  payload: string
}>

type OpenDatabase = Readonly<{ db: Database; databaseId: string }>

class MigrationInterruptedError extends Error {
  constructor(readonly cause: unknown) {
    super('durable SQLite migration interrupted')
    this.name = 'MigrationInterruptedError'
  }
}

function retainedMessage(code: 'corrupt_state' | 'unsupported_version', label: string): string {
  return code === 'unsupported_version'
    ? `${label} was saved by a newer version of Adea; update Adea to use it (unsupported_version)`
    : `${label} SQLite store was retained unread (corrupt_state)`
}

class RetainedStoreError extends Error {
  constructor(code: 'corrupt_state' | 'unsupported_version', label: string) {
    super(retainedMessage(code, label))
    this.name = 'RetainedStoreError'
    this.code = code
  }

  readonly code: 'corrupt_state' | 'unsupported_version'
}

function scopeParts(scope: DurableStoreScope | undefined): {
  key: string
  accountId: string
  workspaceId: string
  runtimeNodeId: string
} {
  if (!scope) return { key: 'default', accountId: '', workspaceId: '', runtimeNodeId: '' }
  return {
    key: JSON.stringify([scope.accountId, scope.workspaceId, scope.runtimeNodeId]),
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    runtimeNodeId: scope.runtimeNodeId,
  }
}

function migrationLedgerPath(file: string): string {
  return `${file}.migration.json`
}

function migrationDigest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

const EMPTY_SOURCE_DIGEST = migrationDigest(new Uint8Array())

/** Replaces `file` atomically with owner-only modes (0600 file, 0700 directory). */
export function writeOwnerOnlyAtomic(file: string, value: string): void {
  const directory = dirname(file)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
  replaceFile(file, value)
  chmodSync(file, 0o600)
}

/**
 * Temporary file, fsync, rename, directory fsync. A failed write removes its temporary file and
 * leaves `file` as it was. (`durable-file.ts` names its temporaries differently: readers of these
 * stores look for a stranded `<file>.tmp-*`.)
 */
function replaceFile(file: string, value: string): void {
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`
  writeTemporary(temporary, value)
  try {
    renameSync(temporary, file)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
  // Persist the rename itself so a crash cannot resurrect the old file.
  try {
    const directory = openSync(dirname(file), 'r')
    try {
      fsyncSync(directory)
    } finally {
      closeSync(directory)
    }
  } catch {
    // Directory fsync is unsupported on some platforms; the file fsync still
    // bounds the loss window to the atomic rename.
  }
}

function removeOwnerOnlyFile(file: string): void {
  if (!existsSync(file)) return
  unlinkSync(file)
  try {
    const directoryHandle = openSync(dirname(file), 'r')
    try {
      fsyncSync(directoryHandle)
    } finally {
      closeSync(directoryHandle)
    }
  } catch {
    // Best-effort directory durability after an explicit same-process rollback.
  }
}

/** Whether a copy with these bytes was already kept, so a store read again and again keeps one. */
function corruptCopyKept(file: string, bytes: Uint8Array): boolean {
  const directory = dirname(file)
  const prefix = `${basename(file)}.corrupt-`
  return readdirSync(directory).some((name) => {
    if (!name.startsWith(prefix)) return false
    const path = join(directory, name)
    return statSync(path).size === bytes.byteLength && readFileSync(path).equals(bytes)
  })
}

function sqliteCorruptCopy(file: string, original?: Uint8Array): void {
  const retained = `${file}.corrupt-${Date.now()}-${process.pid}`
  try {
    const main = original ?? (existsSync(file) ? readFileSync(file) : undefined)
    const wal = existsSync(`${file}-wal`) ? readFileSync(`${file}-wal`) : undefined
    if ((!main || corruptCopyKept(file, main)) && (!wal?.length || corruptCopyKept(file, wal)))
      return
    if (main) writeFileSync(retained, main, { mode: 0o600 })
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${file}${suffix}`
      if (existsSync(sidecar))
        writeFileSync(`${retained}${suffix}`, readFileSync(sidecar), { mode: 0o600 })
    }
  } catch {
    // Best-effort retention; refusal below remains fail-closed.
  }
}

/**
 * A full disk, a lock another process holds or a refused file says nothing about the records: the
 * store is as it was, and the same call works once the cause is gone. Never `corrupt_state`, and
 * no recovery copy, which would take more of the disk on every try.
 */
function outOfReach(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' &&
    /^(?:SQLITE_(?:FULL|BUSY|LOCKED|IOERR|CANTOPEN|READONLY|PERM)(?:_|$)|(?:ENOSPC|EDQUOT|EFBIG|EIO|EACCES|EPERM|EROFS|EMFILE|ENFILE)$)/.test(
      code
    )
    ? code
    : undefined
}

function sqliteFailure(file: string, label: string, failure: unknown): never {
  if (failure instanceof RetainedStoreError)
    throw new DevAuthorityError(failure.code, failure.message)
  const reason = outOfReach(failure)
  if (reason)
    throw new DevAuthorityError(
      'unavailable',
      reason === 'SQLITE_FULL'
        ? 'The disk is full, so this was not saved. Free some space, then try again.'
        : `${label} could not be read or saved (${reason})`
    )
  sqliteCorruptCopy(file)
  const code =
    failure instanceof DevAuthorityError && failure.code === 'unsupported_version'
      ? 'unsupported_version'
      : 'corrupt_state'
  throw new DevAuthorityError(code, retainedMessage(code, label))
}

function ensureSqliteOwnerOnly(file: string): void {
  const directory = dirname(file)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
  for (const path of [file, `${file}-wal`, `${file}-shm`]) {
    if (!existsSync(path)) continue
    const stats = lstatSync(path)
    if (stats.isSymbolicLink() || !stats.isFile())
      throw new DevAuthorityError('corrupt_state', 'durable SQLite store is not a regular file')
    chmodSync(path, 0o600)
  }
}

function ensureMigrationLedgerOwnerOnly(file: string): void {
  if (!existsSync(file)) return
  const stats = lstatSync(file)
  if (stats.isSymbolicLink() || !stats.isFile())
    throw new DevAuthorityError('corrupt_state', 'durable migration ledger is not a regular file')
  chmodSync(file, 0o600)
}

function ensureLegacyOwnerOnly(file: string, label: string): boolean {
  let stats
  try {
    stats = lstatSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw new DevAuthorityError('corrupt_state', `${label} legacy store cannot be inspected`)
  }
  if (stats.isSymbolicLink() || !stats.isFile())
    throw new DevAuthorityError('corrupt_state', `${label} legacy store is not a regular file`)
  chmodSync(file, 0o600)
  return true
}

function readMigrationLedger(
  file: string,
  options: DurableSqliteOptions<unknown>,
  expectedScopeKey: string
): MigrationLedger | undefined {
  if (!existsSync(file)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    throw new DevAuthorityError('corrupt_state', `${options.label} migration ledger is corrupt`)
  }
  const candidate = parsed as Partial<MigrationLedger> | null
  if (
    candidate &&
    typeof candidate === 'object' &&
    candidate.scopeKey === expectedScopeKey &&
    (Number(candidate.formatVersion) > MIGRATION_LEDGER_VERSION ||
      Number(candidate.schemaVersion) > options.schemaVersion)
  )
    throw new DevAuthorityError(
      'unsupported_version',
      `${options.label} migration ledger is a newer version's`
    )
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    candidate.formatVersion !== MIGRATION_LEDGER_VERSION ||
    (candidate.schemaVersion !== options.schemaVersion &&
      !options.readableSchemaVersions?.includes(candidate.schemaVersion as number)) ||
    candidate.scopeKey !== expectedScopeKey ||
    typeof candidate.databaseId !== 'string' ||
    candidate.databaseId.length < 16 ||
    typeof candidate.sourceDigest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(candidate.sourceDigest) ||
    (candidate.origin !== undefined &&
      candidate.origin !== 'legacy' &&
      candidate.origin !== 'native') ||
    (candidate.state !== 'pending' && candidate.state !== 'complete')
  )
    throw new DevAuthorityError('corrupt_state', `${options.label} migration ledger is invalid`)
  return { ...candidate, origin: candidate.origin ?? 'legacy' } as MigrationLedger
}

/** Whether the ledger's own bytes are damaged. One that can be read is never called damaged here. */
function ledgerDamaged(file: string): boolean {
  if (!existsSync(file)) return false
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return value === null || typeof value !== 'object'
  } catch (error) {
    if (error instanceof SyntaxError) return true
    throw error
  }
}

function writeMigrationLedger(file: string, ledger: MigrationLedger): void {
  writeOwnerOnlyAtomic(file, `${JSON.stringify(ledger)}\n`)
}

function ensureSqliteSchema(db: Database, options: DurableSqliteOptions<unknown>): string {
  const version = (db.query('PRAGMA user_version').get() as { user_version?: unknown } | null)
    ?.user_version
  if (version !== 0 && version !== SQLITE_FORMAT_VERSION)
    throw new DevAuthorityError(
      'unsupported_version',
      `${options.label} SQLite format is unsupported`
    )
  if (version === 0) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS durable_store_metadata (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        format_version INTEGER NOT NULL,
        database_id TEXT,
        migration_state TEXT NOT NULL CHECK (migration_state IN ('native', 'migrating', 'migrated'))
      );
      CREATE TABLE IF NOT EXISTS durable_store_records (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        scope_key TEXT NOT NULL,
        account_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        runtime_node_id TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        saved_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      PRAGMA user_version = 1;
    `)
  }
  const metadataColumns = db.query('PRAGMA table_info(durable_store_metadata)').all() as Array<{
    name?: unknown
  }>
  if (!metadataColumns.some((column) => column.name === 'database_id'))
    db.exec('ALTER TABLE durable_store_metadata ADD COLUMN database_id TEXT')
  const databaseId = randomUUID()
  db.query(
    "INSERT OR IGNORE INTO durable_store_metadata (id, format_version, database_id, migration_state) VALUES (1, ?, ?, 'native')"
  ).run(SQLITE_FORMAT_VERSION, databaseId)
  db.query(
    "UPDATE durable_store_metadata SET database_id = ? WHERE id = 1 AND (database_id IS NULL OR database_id = '')"
  ).run(databaseId)
  const metadata = db
    .query(
      'SELECT format_version, database_id, migration_state FROM durable_store_metadata WHERE id = 1'
    )
    .get() as { format_version?: unknown; database_id?: unknown; migration_state?: unknown } | null
  if (
    !metadata ||
    metadata.format_version !== SQLITE_FORMAT_VERSION ||
    typeof metadata.database_id !== 'string' ||
    metadata.database_id.length < 16 ||
    !['native', 'migrating', 'migrated'].includes(String(metadata.migration_state))
  )
    throw new DevAuthorityError(
      'unsupported_version',
      `${options.label} SQLite schema is unsupported`
    )
  return metadata.database_id
}

/**
 * A WAL-backed durable host store for one Dev Runtime authority boundary.
 *
 * The adapter intentionally stores one versioned JSON payload per database
 * row. SQLite owns atomicity, WAL recovery, and scope binding; the authority
 * still owns the payload decoder and can reject records that do not belong to
 * its account/workspace/runtime-node scope. Legacy JSON is an additive input:
 * migration never removes or rewrites it, and a failed transaction can retry.
 */
export function createDurableSqliteStore<T>(options: DurableSqliteOptions<T>) {
  const expectedScope = scopeParts(options.scope)
  const ledgerFile = migrationLedgerPath(options.file)

  function openDatabase(): OpenDatabase {
    ensureSqliteOwnerOnly(options.file)
    ensureMigrationLedgerOwnerOnly(ledgerFile)
    const original = existsSync(options.file) ? readFileSync(options.file) : undefined
    let db: Database | undefined
    try {
      db = new Database(options.file, { create: true, strict: true })
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('PRAGMA synchronous = FULL')
      db.exec('PRAGMA foreign_keys = ON')
      const journal = db.query('PRAGMA journal_mode').get() as { journal_mode?: unknown } | null
      const synchronous = db.query('PRAGMA synchronous').get() as { synchronous?: unknown } | null
      const foreignKeys = db.query('PRAGMA foreign_keys').get() as { foreign_keys?: unknown } | null
      if (
        journal?.journal_mode !== 'wal' ||
        synchronous?.synchronous !== 2 ||
        foreignKeys?.foreign_keys !== 1
      )
        throw new DevAuthorityError(
          'corrupt_state',
          `${options.label} SQLite pragmas are not fail-closed`
        )
      const databaseId = ensureSqliteSchema(db, options as DurableSqliteOptions<unknown>)
      // The ledger is a second note of what the database says about itself. When its bytes are
      // damaged and the database holds this scope's own row, it is kept aside and written again.
      // With no row it may be the only sign that records were lost, so that stays refused.
      if (ledgerDamaged(ledgerFile)) {
        const held = rows(db)
        if (held.length === 1 && held[0]!.scopeKey === expectedScope.key)
          renameSync(ledgerFile, `${ledgerFile}.corrupt-${Date.now()}`)
      }
      if (!existsSync(ledgerFile)) {
        const migrationState = (
          db.query('SELECT migration_state FROM durable_store_metadata WHERE id = 1').get() as {
            migration_state?: unknown
          } | null
        )?.migration_state
        const recordCount = (
          db.query('SELECT COUNT(*) AS count FROM durable_store_records').get() as {
            count?: unknown
          } | null
        )?.count
        const hasLegacySource = options.legacyFile
          ? ensureLegacyOwnerOnly(options.legacyFile, options.label)
          : false
        if (!hasLegacySource || migrationState === 'migrated' || Number(recordCount) > 0) {
          const legacyBytes = hasLegacySource ? readFileSync(options.legacyFile!) : undefined
          writeMigrationLedger(ledgerFile, {
            formatVersion: MIGRATION_LEDGER_VERSION,
            schemaVersion: options.schemaVersion,
            scopeKey: expectedScope.key,
            databaseId,
            sourceDigest: legacyBytes ? migrationDigest(legacyBytes) : EMPTY_SOURCE_DIGEST,
            origin: hasLegacySource && migrationState === 'migrated' ? 'legacy' : 'native',
            state: 'complete',
          })
        }
      }
      chmodSync(options.file, 0o600)
      ensureSqliteOwnerOnly(options.file)
      return { db, databaseId }
    } catch (error) {
      db?.close()
      if (outOfReach(error)) throw error
      sqliteCorruptCopy(options.file, original)
      if (error instanceof DevAuthorityError) {
        const code = error.code === 'unsupported_version' ? 'unsupported_version' : 'corrupt_state'
        throw new RetainedStoreError(code, options.label)
      }
      throw new RetainedStoreError('corrupt_state', options.label)
    }
  }

  function rows(db: Database): SqliteRecord[] {
    return db
      .query(
        `SELECT id, scope_key AS scopeKey, account_id AS accountId,
                workspace_id AS workspaceId, runtime_node_id AS runtimeNodeId,
                schema_version AS schemaVersion, saved_at AS savedAt, payload
           FROM durable_store_records`
      )
      .all() as SqliteRecord[]
  }

  function readLegacy():
    | { savedAt: string; records: ReadonlyArray<T> | undefined; sourceDigest: string }
    | undefined {
    if (!options.legacyFile || !ensureLegacyOwnerOnly(options.legacyFile, options.label))
      return undefined
    const rawBytes = readFileSync(options.legacyFile)
    let parsed: unknown
    try {
      parsed = JSON.parse(rawBytes.toString('utf8'))
    } catch {
      sqliteCorruptCopy(options.legacyFile)
      throw new DevAuthorityError('corrupt_state', `${options.label} legacy store is corrupt`)
    }
    const candidate = parsed as { schemaVersion?: unknown; savedAt?: unknown; records?: unknown }
    if (
      !candidate ||
      typeof candidate !== 'object' ||
      candidate.schemaVersion !== options.schemaVersion ||
      !Array.isArray(candidate.records)
    ) {
      sqliteCorruptCopy(options.legacyFile)
      throw new DevAuthorityError(
        'unsupported_version',
        `${options.label} legacy schema is unsupported`
      )
    }
    let records: ReadonlyArray<T> | undefined
    try {
      records = options.migrateLegacy
        ? options.migrateLegacy(parsed)
        : (candidate.records as ReadonlyArray<T>)
    } catch (error) {
      if (error instanceof DevAuthorityError) throw error
      sqliteCorruptCopy(options.legacyFile)
      throw new DevAuthorityError(
        'corrupt_state',
        `${options.label} legacy records failed to decode`
      )
    }
    if (records !== undefined && !Array.isArray(records)) {
      sqliteCorruptCopy(options.legacyFile)
      throw new DevAuthorityError(
        'corrupt_state',
        `${options.label} legacy records failed to decode`
      )
    }
    return {
      savedAt: typeof candidate.savedAt === 'string' ? candidate.savedAt : '',
      records,
      sourceDigest: migrationDigest(rawBytes),
    }
  }

  function migrate(db: Database, databaseId: string, ledger: MigrationLedger | undefined): void {
    if (ledger?.origin === 'legacy' && ledger.state === 'complete')
      throw new DevAuthorityError(
        'corrupt_state',
        `${options.label} migration ledger has no authoritative row`
      )
    const legacy = readLegacy()
    if (ledger?.origin === 'native') {
      if (legacy?.records !== undefined)
        throw new DevAuthorityError(
          'corrupt_state',
          `${options.label} native store cannot import a late legacy source`
        )
      return
    }
    if (!legacy) {
      if (ledger?.state === 'pending')
        throw new DevAuthorityError(
          'corrupt_state',
          `${options.label} migration source disappeared before commit`
        )
      return
    }
    if (legacy.records === undefined) {
      if (ledger) {
        if (ledger.databaseId !== databaseId)
          throw new DevAuthorityError(
            'corrupt_state',
            `${options.label} migration ledger belongs to another database`
          )
        if (ledger.state === 'complete')
          throw new DevAuthorityError(
            'corrupt_state',
            `${options.label} migration ledger has no authoritative row`
          )
        if (ledger.sourceDigest !== legacy.sourceDigest)
          throw new DevAuthorityError(
            'corrupt_state',
            `${options.label} migration source changed during recovery`
          )
      }
      writeMigrationLedger(ledgerFile, {
        formatVersion: MIGRATION_LEDGER_VERSION,
        schemaVersion: options.schemaVersion,
        scopeKey: expectedScope.key,
        databaseId,
        sourceDigest: legacy.sourceDigest,
        origin: 'native',
        state: 'complete',
      })
      return
    }
    if (ledger) {
      if (ledger.databaseId !== databaseId)
        throw new DevAuthorityError(
          'corrupt_state',
          `${options.label} migration ledger belongs to another database`
        )
      if (ledger.state === 'complete')
        throw new DevAuthorityError(
          'corrupt_state',
          `${options.label} migration ledger has no authoritative row`
        )
      if (ledger.sourceDigest !== legacy.sourceDigest)
        throw new DevAuthorityError(
          'corrupt_state',
          `${options.label} migration source changed during recovery`
        )
    } else {
      writeMigrationLedger(ledgerFile, {
        formatVersion: MIGRATION_LEDGER_VERSION,
        schemaVersion: options.schemaVersion,
        scopeKey: expectedScope.key,
        databaseId,
        sourceDigest: legacy.sourceDigest,
        origin: 'legacy',
        state: 'pending',
      })
    }
    const payload = JSON.stringify(legacy.records)
    let hookRunning = false
    let committed = false
    try {
      db.transaction(() => {
        db.query(
          "UPDATE durable_store_metadata SET migration_state = 'migrating' WHERE id = 1"
        ).run()
        db.query(
          `INSERT INTO durable_store_records
             (id, scope_key, account_id, workspace_id, runtime_node_id, schema_version, saved_at, payload)
           VALUES (1, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          expectedScope.key,
          expectedScope.accountId,
          expectedScope.workspaceId,
          expectedScope.runtimeNodeId,
          options.schemaVersion,
          legacy.savedAt,
          payload
        )
        hookRunning = true
        options.onMigrationStage?.('before_commit')
        hookRunning = false
        db.query(
          "UPDATE durable_store_metadata SET migration_state = 'migrated' WHERE id = 1"
        ).run()
      })()
      committed = true
      writeMigrationLedger(ledgerFile, {
        formatVersion: MIGRATION_LEDGER_VERSION,
        schemaVersion: options.schemaVersion,
        scopeKey: expectedScope.key,
        databaseId,
        sourceDigest: legacy.sourceDigest,
        origin: 'legacy',
        state: 'complete',
      })
    } catch (error) {
      if (!committed) {
        try {
          removeOwnerOnlyFile(ledgerFile)
        } catch {
          // A failed cleanup leaves the pending ledger as a recovery gate.
        }
      }
      if (hookRunning) throw new MigrationInterruptedError(error)
      if (error instanceof DevAuthorityError || outOfReach(error)) throw error
      throw new DevAuthorityError('corrupt_state', `${options.label} migration failed`)
    }
  }

  function load(): StoreEnvelope<T> {
    releaseItemConnection()
    let db: Database | undefined
    let failure: unknown
    try {
      const opened = openDatabase()
      db = opened.db
      const ledger = readMigrationLedger(
        ledgerFile,
        options as DurableSqliteOptions<unknown>,
        expectedScope.key
      )
      let records = rows(db)
      if (ledger && ledger.databaseId !== opened.databaseId)
        throw new DevAuthorityError(
          'corrupt_state',
          `${options.label} migration ledger belongs to another database`
        )
      if (ledger?.state === 'pending' && records.length > 0) {
        writeMigrationLedger(ledgerFile, { ...ledger, state: 'complete' })
      }
      if (records.length === 0) {
        migrate(db, opened.databaseId, ledger)
        records = rows(db)
      }
      if (records.length > 1)
        throw new DevAuthorityError('corrupt_state', `${options.label} has multiple authority rows`)
      if (records.length === 0)
        return { schemaVersion: options.schemaVersion, savedAt: '', records: [] }
      const row = records[0]!
      if (
        row.scopeKey !== expectedScope.key ||
        (row.schemaVersion !== options.schemaVersion &&
          !options.readableSchemaVersions?.includes(row.schemaVersion))
      )
        throw new DevAuthorityError(
          row.scopeKey === expectedScope.key ? 'unsupported_version' : 'corrupt_state',
          `${options.label} row is not bound to this scope or schema`
        )
      let decoded: unknown
      try {
        decoded = JSON.parse(row.payload)
      } catch {
        throw new DevAuthorityError('corrupt_state', `${options.label} payload is not valid JSON`)
      }
      if (!Array.isArray(decoded))
        throw new DevAuthorityError(
          'corrupt_state',
          `${options.label} payload is not a record list`
        )
      options.validateRecords?.(decoded as ReadonlyArray<T>)
      return {
        schemaVersion: row.schemaVersion,
        savedAt: row.savedAt,
        records: decoded as ReadonlyArray<T>,
      }
    } catch (error) {
      failure = error
    } finally {
      db?.close()
    }
    if (failure instanceof MigrationInterruptedError) throw failure.cause
    sqliteFailure(options.file, options.label, failure)
  }

  function save(records: ReadonlyArray<T>): void {
    releaseItemConnection()
    let db: Database | undefined
    let failure: unknown
    try {
      options.validateRecords?.(records)
      const opened = openDatabase()
      db = opened.db
      const ledger = readMigrationLedger(
        ledgerFile,
        options as DurableSqliteOptions<unknown>,
        expectedScope.key
      )
      if (ledger && ledger.databaseId !== opened.databaseId)
        throw new DevAuthorityError(
          'corrupt_state',
          `${options.label} migration ledger belongs to another database`
        )
      // Only the rows' scope is checked here: the stored payload is about to be replaced, so it is
      // not read (it is the whole authority, and reading it made every save cost two copies).
      const existing = db
        .query('SELECT scope_key AS scopeKey FROM durable_store_records')
        .all() as Pick<SqliteRecord, 'scopeKey'>[]
      if (ledger && existing.length === 0 && ledger.origin !== 'native')
        throw new DevAuthorityError(
          'corrupt_state',
          `${options.label} migration ledger has no authoritative row`
        )
      if (existing.length > 1 || (existing[0] && existing[0].scopeKey !== expectedScope.key))
        throw new DevAuthorityError(
          'corrupt_state',
          `${options.label} row is not bound to this scope`
        )
      const savedAt = new Date().toISOString()
      db.transaction(() => {
        db!
          .query(
            `INSERT INTO durable_store_records
             (id, scope_key, account_id, workspace_id, runtime_node_id, schema_version, saved_at, payload)
           VALUES (1, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             scope_key = excluded.scope_key,
             account_id = excluded.account_id,
             workspace_id = excluded.workspace_id,
             runtime_node_id = excluded.runtime_node_id,
             schema_version = excluded.schema_version,
             saved_at = excluded.saved_at,
             payload = excluded.payload`
          )
          .run(
            expectedScope.key,
            expectedScope.accountId,
            expectedScope.workspaceId,
            expectedScope.runtimeNodeId,
            options.schemaVersion,
            savedAt,
            JSON.stringify(records)
          )
        db!
          .query(
            "UPDATE durable_store_metadata SET migration_state = CASE WHEN migration_state = 'migrated' THEN 'migrated' ELSE 'native' END WHERE id = 1"
          )
          .run()
      })()
    } catch (error) {
      failure = error
    } finally {
      db?.close()
    }
    if (failure) sqliteFailure(options.file, options.label, failure)
  }

  /**
   * Opens the database for an item read or write without the full-file checks `load` runs once:
   * the pragmas and the item table only. `load` has already proven the file, its schema and its
   * scope, and copying the whole database on every write (the corruption-retention snapshot) is
   * what made each write cost as much as the whole store.
   */
  // The connection writes reuse while they come in a burst (a run of session updates); closed
  // once writes stop for ITEM_CONNECTION_IDLE_MS. Each commit is durable when it returns (WAL,
  // synchronous FULL); closing only checkpoints.
  let itemConnection: Database | undefined
  let itemConnectionTimer: ReturnType<typeof setTimeout> | undefined
  function releaseItemConnection(): void {
    if (itemConnectionTimer) clearTimeout(itemConnectionTimer)
    itemConnectionTimer = undefined
    const db = itemConnection
    itemConnection = undefined
    try {
      db?.close()
    } catch {
      // Already closed.
    }
  }
  function keepItemConnection(db: Database): void {
    itemConnection = db
    if (itemConnectionTimer) clearTimeout(itemConnectionTimer)
    itemConnectionTimer = setTimeout(releaseItemConnection, ITEM_CONNECTION_IDLE_MS)
    ;(itemConnectionTimer as { unref?: () => void }).unref?.()
  }

  function openForItems(): Database {
    ensureSqliteOwnerOnly(options.file)
    if (itemConnection) return itemConnection
    const db = new Database(options.file, { create: false, strict: true })
    try {
      db.exec('PRAGMA synchronous = FULL')
      db.exec('PRAGMA foreign_keys = ON')
      const journal = db.query('PRAGMA journal_mode').get() as { journal_mode?: unknown } | null
      if (journal?.journal_mode !== 'wal')
        throw new DevAuthorityError('corrupt_state', `${options.label} is not in WAL mode`)
      db.exec(`
        CREATE TABLE IF NOT EXISTS durable_store_items (
          id TEXT PRIMARY KEY,
          seq INTEGER NOT NULL UNIQUE,
          scope_key TEXT NOT NULL,
          payload TEXT NOT NULL
        )
      `)
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }

  /**
   * Every item row, in the order each was first written. One that is not JSON or that `readable`
   * refuses is named in `unreadable` and stays in the store as it is; it never keeps the others
   * from loading.
   */
  function loadItems(readable: (id: string, value: unknown) => boolean): Readonly<{
    items: ReadonlyArray<Readonly<{ id: string; value: unknown }>>
    unreadable: readonly string[]
  }> {
    let db: Database | undefined
    let failure: unknown
    try {
      releaseItemConnection()
      db = openForItems()
      const stored = db
        .query('SELECT id, scope_key AS scopeKey, payload FROM durable_store_items ORDER BY seq')
        .all() as Array<{ id: string; scopeKey: string; payload: string }>
      const unreadable: string[] = []
      const items = stored.flatMap((row) => {
        if (row.scopeKey !== expectedScope.key)
          throw new DevAuthorityError('corrupt_state', `${options.label} item is not in this scope`)
        try {
          const value = JSON.parse(row.payload) as unknown
          if (readable(row.id, value)) return [{ id: row.id, value }]
        } catch {
          // Damaged, as below.
        }
        unreadable.push(row.id)
        return []
      })
      if (unreadable.length > 0)
        console.error(
          `[dev-runtime] ${options.label}: damaged items were passed over (${unreadable.join(', ')})`
        )
      return { items, unreadable }
    } catch (error) {
      failure = error
    } finally {
      db?.close()
    }
    sqliteFailure(options.file, options.label, failure)
  }

  /**
   * Writes the authority row and item rows in one transaction, so a crash leaves either all of
   * the change or none of it. Only what changed is written: an item write costs one row, not the
   * whole store.
   */
  function commit(change: DurableSqliteCommit<T>): void {
    let db: Database | undefined
    let failure: unknown
    try {
      if (change.records) options.validateRecords?.(change.records)
      db = openForItems()
      const open = db
      const scoped = open
        .query('SELECT scope_key AS scopeKey FROM durable_store_records')
        .all() as Pick<SqliteRecord, 'scopeKey'>[]
      if (scoped.length > 1 || (scoped[0] && scoped[0].scopeKey !== expectedScope.key))
        throw new DevAuthorityError(
          'corrupt_state',
          `${options.label} row is not bound to this scope`
        )
      const upsertItem = open.query(
        `INSERT INTO durable_store_items (id, seq, scope_key, payload)
         VALUES (?1, (SELECT COALESCE(MAX(seq), 0) + 1 FROM durable_store_items), ?2, ?3)
         ON CONFLICT(id) DO UPDATE SET payload = excluded.payload`
      )
      const removeItem = open.query('DELETE FROM durable_store_items WHERE id = ?')
      open.transaction(() => {
        if (change.records) {
          open
            .query(
              `INSERT INTO durable_store_records
               (id, scope_key, account_id, workspace_id, runtime_node_id, schema_version, saved_at, payload)
             VALUES (1, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               scope_key = excluded.scope_key,
               account_id = excluded.account_id,
               workspace_id = excluded.workspace_id,
               runtime_node_id = excluded.runtime_node_id,
               schema_version = excluded.schema_version,
               saved_at = excluded.saved_at,
               payload = excluded.payload`
            )
            .run(
              expectedScope.key,
              expectedScope.accountId,
              expectedScope.workspaceId,
              expectedScope.runtimeNodeId,
              options.schemaVersion,
              new Date().toISOString(),
              JSON.stringify(change.records)
            )
          open
            .query(
              "UPDATE durable_store_metadata SET migration_state = CASE WHEN migration_state = 'migrated' THEN 'migrated' ELSE 'native' END WHERE id = 1"
            )
            .run()
        }
        if (change.replaceItems) open.query('DELETE FROM durable_store_items').run()
        for (const id of change.removes ?? []) removeItem.run(id)
        for (const item of change.upserts ?? [])
          upsertItem.run(item.id, expectedScope.key, JSON.stringify(item.value))
      })()
    } catch (error) {
      failure = error
    }
    if (failure === undefined) {
      if (db) keepItemConnection(db)
      return
    }
    if (db === itemConnection) releaseItemConnection()
    else db?.close()
    sqliteFailure(options.file, options.label, failure)
  }

  return Object.freeze({ load, save, loadItems, commit })
}
