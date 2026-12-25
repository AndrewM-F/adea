import { Database, constants } from 'bun:sqlite'
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs'
import { join, resolve } from 'node:path'

import {
  chatAttachmentLimits,
  chatAttachmentMediaTypeForName,
  isChatAttachmentImageType,
  sniffChatAttachmentImage,
  decodeChatAttachment,
  decodeChatAttachmentReference,
  decodeChatAttachmentUpload,
  type ChatAttachment,
  type ChatAttachmentOpenResult,
  type ChatAttachmentReference,
  type ChatAttachmentUpload,
} from '../../../../../../packages/types/src/dev-runtime-attachments'
import type { DevErrorCode, Scope } from '../../../../../../packages/types/src/dev-runtime'
import { uuidPattern } from '../../../../../../packages/types/src/dev-runtime-validation-internal'
import type { SessionEventLog } from '../harness/events'

export class AttachmentError extends Error {
  readonly retryable = false
  constructor(readonly code: DevErrorCode) {
    super(`attachment_${code}`)
    this.name = 'AttachmentError'
  }
}
export type AttachmentBinding = Readonly<{ runtimeSessionId: string; generation: number }>
export type AttachmentStage =
  | 'before_initialization_commit'
  | 'before_commit'
  | 'after_commit'
  | 'before_publish'
  | 'after_publish'
type Row = {
  id: string
  binding: string
  upload_key: string
  fingerprint: string
  state: string
  byte_length: number
  sealed: Uint8Array
}
type Pending = {
  id: string
  binding: string
  generation: number
  session_id: string
  kind: 'attachment.added' | 'attachment.removed'
  payload: string
  occurred_at: string
  mac: string
  /** Authenticated publication state: prepared, delivered, or attempted. */
  delivered: 0 | 1 | 2
}
type SealedRecord = {
  attachment: ChatAttachment
  uploadKey: string
  fingerprint: string
  contentBase64?: string
}

/** How long a removed file's record stays to answer a repeated upload or removal of it. */
const REMOVED_RECORD_RETENTION_MS = 10 * 60_000

/** One scope-local database; all bytes and display metadata are sealed. No caller path is accepted. */
export function createChatAttachmentStore(input: {
  dataDir: string
  scope: Scope
  events?: SessionEventLog
  /** Re-check the authoritative live session at every mutation and before releasing bytes. */
  assertBinding(binding: AttachmentBinding): void
  /** False only for a conversation that was deleted. Without it no conversation counts as deleted. */
  sessionExists?(runtimeSessionId: string): boolean
  /** Tests inject fresh keys; production reads the existing device key without minting or rotating it. */
  readKey?: () => Uint8Array | undefined
  now?: () => string
  onStage?: (stage: AttachmentStage) => void
  /** Test-sized scope quotas; production uses chatAttachmentLimits. */
  limits?: Partial<Pick<typeof chatAttachmentLimits, 'maxRecordsPerScope' | 'maxLiveBytesPerScope'>>
}) {
  const now = input.now ?? (() => new Date().toISOString())
  const maxRecordsPerScope =
    input.limits?.maxRecordsPerScope ?? chatAttachmentLimits.maxRecordsPerScope
  const maxLiveBytesPerScope =
    input.limits?.maxLiveBytesPerScope ?? chatAttachmentLimits.maxLiveBytesPerScope
  const scopeText = JSON.stringify([
    input.scope.accountId,
    input.scope.workspaceId,
    input.scope.runtimeNodeId,
  ])
  const scopeHash = createHash('sha256').update(scopeText).digest('hex')
  /**
   * Verified row metadata, memoised for the lifetime of this store.
   *
   * The quota is computed from sealed-record values, so a retained record only
   * counts once its row has been authenticated against its sealed record.
   * Authenticating every record on every upload is quadratic in the record
   * count, which made the record-count and live-byte quota checks time out.
   *
   * The memo keeps the verified metadata of a record whose row is unchanged, so
   * an unchanged record is not decrypted again. The memo keeps the row as it
   * was authenticated and is matched against the row now in the database by
   * every column, including the sealed payload byte for byte, so a row whose
   * payload changed is authenticated again and a row that no longer
   * agrees with its sealed record is still refused. The quota never reads a
   * value from an unauthenticated row: it reads the metadata the
   * authentication produced.
   *
   * The memo is bound to the scope secret. A different secret (a rotated
   * device key) empties it, so a verdict reached under another secret is never
   * reused.
   */
  const verifiedRows = new Map<string, { row: Row; attachment: ChatAttachment }>()
  let verifiedSecret: Buffer | undefined
  // Cache only a derived key, never an authentication verdict. database()
  // creates a fresh secret Buffer for each operation, so identity separates
  // nested operations even when their secret bytes match.
  const operationAuthenticationKeys = new WeakMap<Buffer, Buffer>()
  /**
   * Outbox rows authenticated earlier in the same operation, keyed by the
   * operation's secret Buffer like the derived key above, and released with it.
   *
   * One upload reads the outbox three times (the flush before it, the quota
   * check, the flush after it), and authenticating every row each time made the
   * outbox cost grow with the square of the retained events. A row is reused
   * only when every column now in the database, its MAC included, equals the row
   * that was authenticated, so the reuse accepts exactly the rows a fresh HMAC
   * would. Nothing is kept across operations: each operation authenticates the
   * outbox in full the first time it reads it.
   */
  const operationVerifiedOutbox = new WeakMap<Buffer, Map<string, Pending>>()
  const requestedRoot = resolve(input.dataDir)
  let root = requestedRoot
  try {
    root = realpathSync(requestedRoot)
  } catch {
    /* Refuse the capability at use, never during host composition. */
  }
  function assertRoot(): void {
    try {
      const stats = lstatSync(requestedRoot)
      if (stats.isSymbolicLink() || !stats.isDirectory() || realpathSync(requestedRoot) !== root)
        throw new AttachmentError('symlink_rejected')
    } catch {
      throw new AttachmentError('symlink_rejected')
    }
  }
  const directory = join(root, 'dev-runtime', 'attachments')
  const file = join(directory, `${scopeHash}.sqlite3`)
  const bind = (binding: AttachmentBinding) =>
    JSON.stringify([binding.runtimeSessionId, binding.generation])
  const aad = (id: string, binding: string) =>
    Buffer.from(JSON.stringify(['adea-chat-attachment', 2, scopeText, binding, id]))

  function key(): Buffer {
    try {
      assertRoot()
      if (input.readKey) {
        const value = input.readKey()
        if (!value || value.byteLength !== 32) throw new AttachmentError('capability_unavailable')
        return Buffer.from(value)
      }
      const path = join(root, 'desktop-state', 'device.key')
      const state = lstatSync(join(root, 'desktop-state'))
      if (!state.isDirectory() || state.isSymbolicLink())
        throw new AttachmentError('capability_unavailable')
      const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
      try {
        const stats = fstatSync(fd)
        if (
          !stats.isFile() ||
          stats.size !== 32 ||
          stats.nlink !== 1 ||
          (stats.mode & 0o077) !== 0 ||
          (process.getuid && stats.uid !== process.getuid())
        )
          throw new AttachmentError('capability_unavailable')
        return readFileSync(fd)
      } finally {
        closeSync(fd)
      }
    } catch {
      throw new AttachmentError('capability_unavailable')
    }
  }
  function seal(value: unknown, secret: Buffer, id: string, binding: string): Buffer {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', secret, iv)
    cipher.setAAD(aad(id, binding))
    return Buffer.concat([
      iv,
      cipher.update(JSON.stringify(value), 'utf8'),
      cipher.final(),
      cipher.getAuthTag(),
    ])
  }
  function unseal(value: Uint8Array, secret: Buffer, id: string, binding: string): unknown {
    try {
      const bytes = Buffer.from(value)
      const decipher = createDecipheriv('aes-256-gcm', secret, bytes.subarray(0, 12), {
        authTagLength: 16,
      })
      decipher.setAAD(aad(id, binding))
      decipher.setAuthTag(bytes.subarray(-16))
      return JSON.parse(
        Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8')
      )
    } catch {
      throw new AttachmentError('corrupt_state')
    }
  }
  function paths(create: boolean): void {
    assertRoot()
    for (const path of [join(root, 'dev-runtime'), directory]) {
      if (!existsSync(path)) {
        if (!create) throw new AttachmentError('not_found')
        mkdirSync(path, { mode: 0o700 })
      }
      const stats = lstatSync(path)
      if (!stats.isDirectory() || stats.isSymbolicLink())
        throw new AttachmentError('symlink_rejected')
      if ((stats.mode & 0o077) !== 0) throw new AttachmentError('ownership_unproven')
    }
    for (const path of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) {
      const stats = lstatSync(path, { throwIfNoEntry: false })
      if (stats && (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1))
        throw new AttachmentError('symlink_rejected')
    }
    if (!create && !existsSync(file)) throw new AttachmentError('not_found')
  }
  function initializeDatabase(db: Database, secret: Buffer): void {
    db.exec('PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;')
    try {
      const version = db
        .query<{ user_version: number }, []>('PRAGMA user_version')
        .get()!.user_version
      const tables = db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
        )
        .all()
        .map((entry) => entry.name)
      if (version === 0 && tables.length === 0) {
        db.exec(
          'CREATE TABLE store_meta (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL, sealed BLOB NOT NULL); CREATE TABLE attachments (id TEXT PRIMARY KEY, binding TEXT NOT NULL, upload_key TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL, state TEXT NOT NULL, byte_length INTEGER NOT NULL, sealed BLOB NOT NULL); CREATE TABLE attachment_outbox (id TEXT PRIMARY KEY, binding TEXT NOT NULL, generation INTEGER NOT NULL, session_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, occurred_at TEXT NOT NULL, mac TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0);'
        )
        db.query('INSERT INTO store_meta(id,owner,sealed) VALUES(1,?,?)').run(
          scopeText,
          seal(scopeText, secret, 'store', 'scope')
        )
        db.exec('PRAGMA user_version=2')
        input.onStage?.('before_initialization_commit')
      } else {
        if (version !== 2)
          throw new AttachmentError(version === 0 ? 'corrupt_state' : 'unsupported_version')
        if (
          JSON.stringify(tables) !==
          JSON.stringify(['attachment_outbox', 'attachments', 'store_meta'])
        )
          throw new AttachmentError('corrupt_state')
        const meta = db
          .query<{ owner: string; sealed: Uint8Array }, []>(
            'SELECT owner,sealed FROM store_meta WHERE id=1'
          )
          .get()
        if (
          !meta ||
          meta.owner !== scopeText ||
          unseal(meta.sealed, secret, 'store', 'scope') !== scopeText
        )
          throw new AttachmentError('corrupt_state')
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    // Configure persistent storage only after its owner header authenticates.
    db.exec('PRAGMA journal_mode=WAL; PRAGMA secure_delete=ON;')
  }
  function database<T>(create: boolean, action: (db: Database, secret: Buffer) => T): T {
    const deviceKey = key()
    const secret = Buffer.from(
      hkdfSync('sha256', deviceKey, 'adea-chat-attachment:v1', scopeText, 32)
    )
    deviceKey.fill(0)
    if (verifiedSecret === undefined || Buffer.compare(verifiedSecret, secret) !== 0) {
      verifiedSecret = Buffer.from(secret)
      verifiedRows.clear()
    }
    let db: Database | undefined
    let failed = false
    let failure: unknown
    let result: T | undefined
    try {
      paths(create)
      const existingFile = lstatSync(file, { throwIfNoEntry: false })
      // An empty file is one the app ended in the middle of making: SQLite makes it with the
      // person's own default mode, which is narrowed just below.
      if (
        existingFile &&
        ((existingFile.size > 0 && (existingFile.mode & 0o077) !== 0) ||
          (process.getuid && existingFile.uid !== process.getuid()))
      )
        throw new AttachmentError('ownership_unproven')
      db = new Database(
        file,
        constants.SQLITE_OPEN_READWRITE |
          constants.SQLITE_OPEN_CREATE |
          constants.SQLITE_OPEN_NOFOLLOW
      )
      if (!existingFile?.size) chmodSync(file, 0o600)
      initializeDatabase(db, secret)
      result = action(db, secret)
    } catch (error) {
      failed = true
      failure = error
    } finally {
      try {
        db?.close(true)
      } catch (error) {
        if (!failed) {
          failed = true
          failure = error
        }
      }
      operationAuthenticationKeys.get(secret)?.fill(0)
      operationAuthenticationKeys.delete(secret)
      operationVerifiedOutbox.delete(secret)
      secret.fill(0)
    }
    if (failed)
      throw failure instanceof AttachmentError ? failure : new AttachmentError('unavailable')
    return result as T
  }
  function transaction<T>(
    db: Database,
    binding: AttachmentBinding | undefined,
    action: () => T
  ): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = action()
      input.onStage?.('before_commit')
      if (binding) input.assertBinding(binding)
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function record(row: Row, secret: Buffer): SealedRecord {
    const value = unseal(row.sealed, secret, row.id, row.binding) as SealedRecord
    const attachment = decodeChatAttachment(value?.attachment)
    if (
      attachment.attachmentId !== row.id ||
      bind(attachment) !== row.binding ||
      attachment.state !== row.state ||
      attachment.byteLength !== row.byte_length ||
      typeof value.uploadKey !== 'string' ||
      !/^[0-9a-f]{64}$/.test(value.uploadKey) ||
      value.uploadKey !== row.upload_key ||
      typeof value.fingerprint !== 'string' ||
      !/^[0-9a-f]{64}$/.test(value.fingerprint) ||
      value.fingerprint !== row.fingerprint
    )
      throw new AttachmentError('corrupt_state')
    if (attachment.state === 'available') {
      if (typeof value.contentBase64 !== 'string') throw new AttachmentError('corrupt_state')
      const bytes = Buffer.from(value.contentBase64, 'base64')
      if (
        bytes.toString('base64') !== value.contentBase64 ||
        bytes.length !== attachment.byteLength ||
        createHash('sha256').update(bytes).digest('hex') !== attachment.digestSha256
      )
        throw new AttachmentError('corrupt_state')
    } else if (value.contentBase64 !== undefined) throw new AttachmentError('corrupt_state')
    return value
  }
  function lookup(db: Database, binding: AttachmentBinding, attachmentId: string): Row {
    if (!uuidPattern.test(attachmentId)) throw new AttachmentError('not_found')
    const row = db
      .query<Row, [string, string]>('SELECT * FROM attachments WHERE id=? AND binding=?')
      .get(attachmentId, bind(binding))
    if (!row) throw new AttachmentError('not_found')
    return row
  }
  function mac(value: string, secret: Buffer): string {
    let authenticationKey = operationAuthenticationKeys.get(secret)
    if (!authenticationKey) {
      authenticationKey = createHmac('sha256', secret)
        .update('adea-chat-attachment:authentication:v1')
        .digest()
      operationAuthenticationKeys.set(secret, authenticationKey)
    }
    return createHmac('sha256', authenticationKey).update(value).digest('hex')
  }
  function eventMac(event: Omit<Pending, 'mac'>, secret: Buffer): string {
    return mac(
      JSON.stringify([
        'outbox-v2',
        scopeText,
        event.id,
        event.binding,
        event.generation,
        event.session_id,
        event.kind,
        event.payload,
        event.occurred_at,
        event.delivered,
      ]),
      secret
    )
  }

  function enqueue(
    db: Database,
    binding: AttachmentBinding,
    attachment: ChatAttachment,
    secret: Buffer
  ): void {
    const kind = attachment.state === 'available' ? 'attachment.added' : 'attachment.removed'
    const id = `host:attachment:${attachment.attachmentId}:${attachment.state}`
    const reference: ChatAttachmentReference = {
      attachmentId: attachment.attachmentId,
      mediaType: attachment.mediaType,
      byteLength: attachment.byteLength,
      state: attachment.state,
    }
    const event: Omit<Pending, 'mac'> = {
      id,
      binding: bind(binding),
      generation: binding.generation,
      session_id: binding.runtimeSessionId,
      kind,
      payload: JSON.stringify({ attachment: reference }),
      occurred_at: attachment.removedAt ?? attachment.createdAt,
      delivered: 0,
    }
    db.query(
      'INSERT INTO attachment_outbox(id,binding,generation,session_id,kind,payload,occurred_at,mac) VALUES(?,?,?,?,?,?,?,?)'
    ).run(
      id,
      event.binding,
      event.generation,
      event.session_id,
      event.kind,
      event.payload,
      event.occurred_at,
      eventMac(event, secret)
    )
  }
  function authenticatedOutbox(db: Database, secret: Buffer): Pending[] {
    const rows = db.query<Pending, []>('SELECT * FROM attachment_outbox ORDER BY rowid').all()
    let verified = operationVerifiedOutbox.get(secret)
    if (!verified) {
      verified = new Map()
      operationVerifiedOutbox.set(secret, verified)
    }
    // Authenticate selectors before filtering, just as delivery state before skipping.
    for (const event of rows) {
      const earlier = verified.get(event.id)
      if (earlier !== undefined && samePending(earlier, event)) continue
      if (![0, 1, 2].includes(event.delivered) || event.mac !== eventMac(event, secret))
        throw new AttachmentError('corrupt_state')
      verified.set(event.id, event)
    }
    return rows
  }
  /** Whether `current` is, column for column, the outbox row authenticated as `verified`. */
  function samePending(verified: Pending, current: Pending): boolean {
    return (
      verified.id === current.id &&
      verified.binding === current.binding &&
      verified.generation === current.generation &&
      verified.session_id === current.session_id &&
      verified.kind === current.kind &&
      verified.payload === current.payload &&
      verified.occurred_at === current.occurred_at &&
      verified.mac === current.mac &&
      verified.delivered === current.delivered
    )
  }
  /**
   * Whether `current` has the columns of the row the memo authenticated.
   *
   * Each column is compared on its own, so no field can be read as the start
   * of the next one. attachmentUsage pairs this with an exact comparison of
   * the sealed payload in SQLite, so together they are a statement about the
   * bytes now in the row and not a stored claim about them: a row that differs
   * in any column or any payload byte is authenticated again, and it is the
   * authentication that refuses a corrupt record.
   */
  function sameColumns(verified: Omit<Row, 'sealed'>, current: Omit<Row, 'sealed'>): boolean {
    return (
      verified.id === current.id &&
      verified.binding === current.binding &&
      verified.state === current.state &&
      verified.byte_length === current.byte_length &&
      verified.upload_key === current.upload_key &&
      verified.fingerprint === current.fingerprint
    )
  }

  function attachmentUsage(
    db: Database,
    secret: Buffer,
    options: { readonly authenticateAll?: boolean } = {}
  ): Readonly<{ recordCount: number; liveBytes: number; attachments: readonly ChatAttachment[] }> {
    // A memoised verdict is reused only for a row whose columns all equal the
    // authenticated row and whose sealed payload SQLite compares byte for byte
    // with the authenticated payload (sealed=?), inside this transaction. Any
    // difference reads the full row and authenticates it again. The comparison
    // runs in SQLite so an unchanged payload is not copied out on every upload,
    // which made the byte quota cost grow with the square of the stored bytes.
    const columns = db
      .query<Omit<Row, 'sealed'>, []>(
        'SELECT id,binding,upload_key,fingerprint,state,byte_length FROM attachments'
      )
      .all()
    const unchanged = db.query<{ same: number }, [Uint8Array, string]>(
      'SELECT sealed=? AS same FROM attachments WHERE id=?'
    )
    const full = db.query<Row, [string]>('SELECT * FROM attachments WHERE id=?')
    const records = new Map<string, { row: Omit<Row, 'sealed'>; attachment: ChatAttachment }>()
    let liveBytes = 0
    for (const row of columns) {
      const verified = options.authenticateAll ? undefined : verifiedRows.get(row.id)
      let attachment: ChatAttachment
      if (
        verified !== undefined &&
        sameColumns(verified.row, row) &&
        unchanged.get(verified.row.sealed, row.id)?.same === 1
      ) {
        attachment = verified.attachment
      } else {
        const current = full.get(row.id)
        if (!current) throw new AttachmentError('corrupt_state')
        attachment = record(current, secret).attachment
        verifiedRows.set(row.id, { row: current, attachment })
      }
      if (attachment.state === 'available') liveBytes += attachment.byteLength
      records.set(attachment.attachmentId, { row, attachment })
    }

    const outbox = authenticatedOutbox(db, secret)
    if (outbox.length > maxRecordsPerScope * 2) throw new AttachmentError('corrupt_state')
    const events = new Map<
      string,
      {
        added?: { event: Pending; reference: ChatAttachmentReference }
        removed?: { event: Pending; reference: ChatAttachmentReference }
      }
    >()
    for (const event of outbox) {
      const match = /^host:attachment:([0-9a-f-]{36}):(available|removed)$/.exec(event.id)
      if (!match || !uuidPattern.test(match[1]!)) throw new AttachmentError('corrupt_state')
      const attachmentId = match[1]!
      const state = match[2]!
      if (
        event.kind !== (state === 'available' ? 'attachment.added' : 'attachment.removed') ||
        !Number.isSafeInteger(event.generation) ||
        event.generation < 0
      )
        throw new AttachmentError('corrupt_state')
      let identity: unknown
      let reference: ChatAttachmentReference
      try {
        identity = JSON.parse(event.binding)
        const payload: unknown = JSON.parse(event.payload)
        if (!payload || typeof payload !== 'object' || !('attachment' in payload))
          throw new Error('invalid event payload')
        reference = decodeChatAttachmentReference(
          (payload as { attachment: unknown }).attachment,
          'attachmentOutbox.payload.attachment'
        )
      } catch {
        throw new AttachmentError('corrupt_state')
      }
      if (
        !Array.isArray(identity) ||
        identity.length !== 2 ||
        identity[0] !== event.session_id ||
        identity[1] !== event.generation ||
        JSON.stringify(identity) !== event.binding ||
        reference.attachmentId !== attachmentId ||
        reference.state !== state
      )
        throw new AttachmentError('corrupt_state')
      const entry = events.get(attachmentId) ?? {}
      if (state === 'available') {
        if (entry.added) throw new AttachmentError('corrupt_state')
        entry.added = { event, reference }
      } else {
        if (entry.removed) throw new AttachmentError('corrupt_state')
        entry.removed = { event, reference }
      }
      events.set(attachmentId, entry)
    }

    if (events.size !== records.size) throw new AttachmentError('corrupt_state')
    for (const [attachmentId, { row, attachment }] of records) {
      const entry = events.get(attachmentId)
      const added = entry?.added
      if (
        !added ||
        added.event.binding !== row.binding ||
        added.reference.mediaType !== attachment.mediaType ||
        added.reference.byteLength !== attachment.byteLength ||
        (attachment.state === 'available' && entry.removed) ||
        (attachment.state === 'removed' &&
          (!entry.removed ||
            entry.removed.event.binding !== row.binding ||
            entry.removed.event.occurred_at !== attachment.removedAt ||
            entry.removed.reference.mediaType !== attachment.mediaType ||
            entry.removed.reference.byteLength !== attachment.byteLength)) ||
        added.event.occurred_at !== attachment.createdAt
      )
        throw new AttachmentError('corrupt_state')
    }
    return {
      recordCount: columns.length,
      liveBytes,
      attachments: [...records.values()].map(({ attachment }) => attachment),
    }
  }
  /**
   * Makes room in a full scope from what nobody can open any more: every file of a deleted
   * conversation, and the records of files the person removed. `attachments` were authenticated
   * in this transaction. A removal not yet in the transcript keeps its record.
   */
  function reclaim(db: Database, attachments: readonly ChatAttachment[]): void {
    const removedBefore = Date.parse(now()) - REMOVED_RECORD_RETENTION_MS
    const undelivered = db.query<{ n: number }, [string, string]>(
      'SELECT COUNT(*) AS n FROM attachment_outbox WHERE id IN (?,?) AND delivered<>1'
    )
    for (const { attachmentId: id, runtimeSessionId, removedAt } of attachments) {
      const events = [`host:attachment:${id}:available`, `host:attachment:${id}:removed`] as const
      const spent =
        removedAt !== undefined &&
        Date.parse(removedAt) <= removedBefore &&
        undelivered.get(...events)!.n === 0
      if (!spent && input.sessionExists?.(runtimeSessionId) !== false) continue
      db.query('DELETE FROM attachment_outbox WHERE id IN (?,?)').run(...events)
      db.query('DELETE FROM attachments WHERE id=?').run(id)
      verifiedRows.delete(id)
    }
  }
  function flush(db: Database, binding: AttachmentBinding, secret: Buffer): void {
    const pending = authenticatedOutbox(db, secret).filter(
      (event) => event.binding === bind(binding)
    )
    for (const event of pending) {
      input.assertBinding(binding)
      if (!input.events) throw new AttachmentError('capability_unavailable')
      if (event.delivered === 1) continue
      // Authenticated prepared rows have never attempted publication, regardless
      // of the retained floor, so only an attempted row needs retained dedupe
      // proof. Reading and filtering the event history for a prepared row would
      // be a scan whose result nothing consults.
      if (event.delivered === 2) {
        const existing = input.events
          .events()
          .some(
            (item) =>
              item.runtimeSessionId === binding.runtimeSessionId &&
              item.generation === binding.generation &&
              item.source === 'host' &&
              item.sourceEventId === event.id
          )
        if (!existing) throw new AttachmentError('recovery_required')
      }
      // Persist an authenticated attempt BEFORE crossing the separate event-log
      // commit boundary. A missing retained fact after an attempt is ambiguous,
      // including when retention has removed every event in this generation.
      const attempted = { ...event, delivered: 2 as const }
      db.query('UPDATE attachment_outbox SET delivered=?,mac=? WHERE id=?').run(
        attempted.delivered,
        eventMac(attempted, secret),
        event.id
      )
      input.onStage?.('before_publish')
      input.events.append({
        runtimeSessionId: event.session_id,
        generation: event.generation,
        kind: event.kind,
        source: 'host',
        confidence: 'authoritative',
        classification: 'workspace_private',
        sourceEventId: event.id,
        payload: JSON.parse(event.payload),
        occurredAt: event.occurred_at,
      })
      input.onStage?.('after_publish')
      const delivered = { ...event, delivered: 1 as const }
      db.query('UPDATE attachment_outbox SET delivered=?,mac=? WHERE id=?').run(
        delivered.delivered,
        eventMac(delivered, secret),
        event.id
      )
    }
  }
  /** Nonempty valid UTF-8 with no control characters other than tab, CR and LF. */
  function assertPlainText(bytes: Uint8Array): void {
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      throw new AttachmentError('unsupported_capability')
    }
    if (
      Array.from(text).some((character) => {
        const code = character.charCodeAt(0)
        return (
          (code < 32 && code !== 9 && code !== 10 && code !== 13) || (code >= 127 && code <= 159)
        )
      })
    )
      throw new AttachmentError('unsupported_capability')
  }
  function upload(
    binding: AttachmentBinding,
    value: ChatAttachmentUpload,
    idempotencyKey: string
  ): ChatAttachment {
    if (!input.events) throw new AttachmentError('capability_unavailable')
    input.assertBinding(binding)
    let request: ChatAttachmentUpload
    try {
      request = decodeChatAttachmentUpload(value)
    } catch {
      throw new AttachmentError('invalid_state')
    }
    // The display extension, the declared type and (for an image) the bytes' own signature must
    // all agree: a name never makes bytes into another kind of file.
    const mediaType = chatAttachmentMediaTypeForName(request.name)
    if (!mediaType || request.mediaType !== mediaType)
      throw new AttachmentError('unsupported_capability')
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey)) throw new AttachmentError('invalid_state')
    const bytes = Buffer.from(request.contentBase64, 'base64')
    if (isChatAttachmentImageType(mediaType)) {
      if (sniffChatAttachmentImage(bytes) !== mediaType)
        throw new AttachmentError('unsupported_capability')
    } else assertPlainText(bytes)
    const digest = createHash('sha256').update(bytes).digest('hex')
    return database(true, (db, secret) => {
      flush(db, binding, secret)
      const uploadKey = mac(JSON.stringify(['request', bind(binding), idempotencyKey]), secret)
      const fingerprint = mac(
        JSON.stringify(['content', request.name, request.mediaType, digest]),
        secret
      )
      const attachment = transaction(db, binding, () => {
        input.assertBinding(binding)
        const existing = db
          .query<Row, [string]>('SELECT * FROM attachments WHERE upload_key=?')
          .get(uploadKey)
        if (existing) {
          const previous = record(existing, secret).attachment
          if (existing.fingerprint !== fingerprint || existing.binding !== bind(binding))
            throw new AttachmentError('idempotency_conflict')
          if (previous.state !== 'available') throw new AttachmentError('invalid_state')
          return previous
        }
        const full = (usage: ReturnType<typeof attachmentUsage>) =>
          usage.recordCount >= maxRecordsPerScope ||
          usage.liveBytes + bytes.length > maxLiveBytesPerScope
        const usage = attachmentUsage(db, secret)
        if (full(usage)) {
          reclaim(db, usage.attachments)
          if (full(attachmentUsage(db, secret))) throw new AttachmentError('limit_exceeded')
        }
        const next: ChatAttachment = {
          attachmentId: randomUUID(),
          runtimeSessionId: binding.runtimeSessionId,
          generation: binding.generation,
          name: request.name,
          mediaType,
          byteLength: bytes.length,
          digestSha256: digest,
          state: 'available',
          createdAt: now(),
        }
        const sealed = seal(
          { attachment: next, uploadKey, fingerprint, contentBase64: request.contentBase64 },
          secret,
          next.attachmentId,
          bind(binding)
        )
        db.query(
          'INSERT INTO attachments(id,binding,upload_key,fingerprint,state,byte_length,sealed) VALUES(?,?,?,?,?,?,?)'
        ).run(
          next.attachmentId,
          bind(binding),
          uploadKey,
          fingerprint,
          next.state,
          next.byteLength,
          sealed
        )
        enqueue(db, binding, next, secret)
        return next
      })
      input.onStage?.('after_commit')
      input.assertBinding(binding)
      flush(db, binding, secret)
      return attachment
    })
  }
  function open(binding: AttachmentBinding, attachmentId: string): ChatAttachmentOpenResult {
    input.assertBinding(binding)
    return database(false, (db, secret) =>
      transaction(db, binding, () => {
        const value = record(lookup(db, binding, attachmentId), secret)
        if (value.attachment.state !== 'available') throw new AttachmentError('not_found')
        input.assertBinding(binding)
        return {
          attachment: value.attachment,
          contentBase64: value.contentBase64!,
          disposition: isChatAttachmentImageType(value.attachment.mediaType)
            ? 'inert_image'
            : 'inert_text',
        }
      })
    )
  }
  function remove(binding: AttachmentBinding, attachmentId: string): ChatAttachment {
    if (!input.events) throw new AttachmentError('capability_unavailable')
    input.assertBinding(binding)
    return database(false, (db, secret) => {
      flush(db, binding, secret)
      const attachment = transaction(db, binding, () => {
        input.assertBinding(binding)
        const row = lookup(db, binding, attachmentId)
        const previous = record(row, secret).attachment
        if (previous.state === 'removed') return previous
        const next: ChatAttachment = { ...previous, state: 'removed', removedAt: now() }
        db.query('UPDATE attachments SET state=?,sealed=? WHERE id=? AND binding=?').run(
          next.state,
          seal(
            { attachment: next, uploadKey: row.upload_key, fingerprint: row.fingerprint },
            secret,
            next.attachmentId,
            bind(binding)
          ),
          next.attachmentId,
          bind(binding)
        )
        enqueue(db, binding, next, secret)
        return next
      })
      input.onStage?.('after_commit')
      input.assertBinding(binding)
      flush(db, binding, secret)
      return attachment
    })
  }
  function assertWorkspaceOwnership(): void {
    assertRoot()
    const runtime = lstatSync(join(root, 'dev-runtime'), { throwIfNoEntry: false })
    if (runtime && (runtime.isSymbolicLink() || !runtime.isDirectory()))
      throw new AttachmentError('symlink_rejected')
    const parent = lstatSync(directory, { throwIfNoEntry: false })
    if (!parent) return
    if (parent.isSymbolicLink() || !parent.isDirectory())
      throw new AttachmentError('symlink_rejected')
    if ((parent.mode & 0o077) !== 0 || (runtime && (runtime.mode & 0o077) !== 0))
      throw new AttachmentError('ownership_unproven')
    const names = readdirSync(directory)
    if (names.some((name) => !/^[0-9a-f]{64}\.sqlite3(?:-(?:wal|shm|journal))?$/.test(name)))
      throw new AttachmentError('ownership_unproven')
    if (
      names.some(
        (name) =>
          name.includes('.sqlite3-') && !names.includes(name.split('.sqlite3-')[0]! + '.sqlite3')
      )
    )
      throw new AttachmentError('ownership_unproven')
    if (names.length > 1536) throw new AttachmentError('limit_exceeded')
    for (const name of names.filter((entry) => entry.endsWith('.sqlite3'))) {
      if (!/^[0-9a-f]{64}\.sqlite3$/.test(name)) throw new AttachmentError('ownership_unproven')
      const path = join(directory, name)
      for (const candidate of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) {
        const stats = lstatSync(candidate, { throwIfNoEntry: false })
        if (stats && (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1))
          throw new AttachmentError('symlink_rejected')
      }
      // Never written to: the app ended as it made the file, so it holds no one's attachments.
      if (lstatSync(path).size === 0 && !names.some((other) => other.startsWith(`${name}-`)))
        continue
      let sibling: Database | undefined
      let closeFailed = false
      try {
        sibling = new Database(
          path,
          constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_NOFOLLOW
        )
        const meta = sibling
          .query<{ owner: string }, []>('SELECT owner FROM store_meta WHERE id=1')
          .get()
        const owner: unknown = JSON.parse(meta?.owner ?? 'null')
        if (
          !Array.isArray(owner) ||
          owner.length !== 3 ||
          owner.some((id) => typeof id !== 'string') ||
          `${createHash('sha256').update(JSON.stringify(owner)).digest('hex')}.sqlite3` !== name
        )
          throw new AttachmentError('ownership_unproven')
        if (
          owner[1] === input.scope.workspaceId &&
          (owner[0] !== input.scope.accountId || owner[2] !== input.scope.runtimeNodeId)
        )
          throw new AttachmentError('ownership_unproven')
      } catch (error) {
        if (error instanceof AttachmentError) throw error
        throw new AttachmentError('corrupt_state')
      } finally {
        try {
          sibling?.close(true)
        } catch {
          closeFailed = true
        }
      }
      if (closeFailed) throw new AttachmentError('unavailable')
    }
  }
  function workspacePurge(validateOnly: boolean): number {
    try {
      return checkedWorkspacePurge(validateOnly)
    } catch (error) {
      if (error instanceof AttachmentError) throw error
      throw new AttachmentError('corrupt_state')
    }
  }
  function checkedWorkspacePurge(validateOnly: boolean): number {
    assertWorkspaceOwnership()
    if (!lstatSync(directory, { throwIfNoEntry: false })) return 0
    try {
      paths(false)
    } catch (error) {
      if (error instanceof AttachmentError && error.code === 'not_found') return 0
      throw error
    }
    return database(false, (db, secret) =>
      transaction(db, undefined, () => {
        // A purge is rare and it decides what is destroyed, so every current
        // row is authenticated here rather than read from the memo.
        const usage = attachmentUsage(db, secret, { authenticateAll: true })
        if (!validateOnly) {
          db.exec('DELETE FROM attachment_outbox; DELETE FROM attachments;')
          verifiedRows.clear()
        }
        return usage.recordCount
      })
    )
  }
  return Object.freeze({
    upload,
    open,
    remove,
    validateWorkspacePurge: () => workspacePurge(true),
    purgeWorkspace: () => workspacePurge(false),
  })
}
