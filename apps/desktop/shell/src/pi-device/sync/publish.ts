// The desktop's writers for the `sessions` and `artifacts` namespaces of encrypted device sync
// (adea-ai/adea#1866), so another device, the web app or the phone can read them while this
// machine is off.
//
// Sessions: every session on this machine (an Octy lead turn or a child job from the Pi host, and
// a Claude Code, Codex or other harness session from the Dev runtime) is cut into closed segments of at most 1 MiB of plaintext and 5 minutes of activity. A segment closes when it
// is full, when its first event is 5 minutes old, or when the session ends; an open tail waits for
// the next round. Each closed segment is one immutable item, written once by this device.
//
// Artifacts: every file in the artifacts folder (`~/Adea/Artifacts` unless the person picks
// another) is one immutable item, keyed by its plaintext SHA-256: the same bytes are sent once,
// changed bytes are a new artifact, and removing a file here removes nothing anywhere else.
//
// Everything is sealed by the sync client before it leaves the machine (a fresh data key per
// object, sealed under the workspace content key inside a signed log entry). Adea and the Control Plane see opaque ids and padded sizes only; a
// session id, a title, a path or a byte of an event never reaches them or a log line.
//
// A write is recorded as pending, with the item id it will use, before it is sent. Once an entry
// for that item comes back in a pull the write is done; a pending write whose entry never came
// back is sent again under the same item id, so a crash never leaves two copies of one segment.
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'

import {
  MAX_SYNC_OBJECT_BYTES,
  newSyncItemId,
  type SyncNamespace,
} from '@adea-ai/runtime-gateway-protocol/device-sync'

import type { OpenedSyncEntry } from '@adea-ai/api-client/device-sync'
import type { RuntimeEvent } from '../../../../../../packages/types/src/dev-runtime'
import { hashFile, readAndHash, scanFolder, type LocalFile } from './folder'
import { createPiSyncStateWriter } from './state'

/** The largest plaintext one session segment holds. */
export const PI_SYNC_SEGMENT_BYTES = 1024 * 1024
/** The longest stretch of activity one session segment covers. */
export const PI_SYNC_SEGMENT_MS = 5 * 60_000
/** Segments and artifacts one round sends at most; the rest wait for the next round. */
export const PI_SYNC_PUBLISH_BATCH = 64

/** Where the artifacts folder lives unless the person picks another. */
export function defaultPiSyncArtifactsRoot(home = homedir()): string {
  return join(home, 'Adea', 'Artifacts')
}

/** One session as a source lists it. Everything here stays inside the seal. */
export type PiSyncSession = Readonly<{
  /** Stable for the session's life and unique across sources: the record key and the events key. */
  key: string
  /** The folder its segments are listed under: "Octy lead 2026-11-07 1403Z a1a1a1". */
  folder: string
  /** What each segment's header says about the session. */
  header: Readonly<Record<string, unknown>>
  /** No further event will be appended. */
  settled: boolean
}>

/** A source of this machine's sessions: the Pi host's, or the Dev runtime's harness sessions. */
export type PiSyncSessionSource = Readonly<{
  /** Every session the source has, any order. */
  sessions(): Promise<readonly PiSyncSession[]>
  /**
   * Events after `afterSeq`, ascending by seq; `complete` once there are no more for now. A source
   * that drops its oldest events may skip seqs; a seq never repeats or goes back.
   */
  events(
    key: string,
    afterSeq: number
  ): Promise<Readonly<{ events: readonly RuntimeEvent[]; complete: boolean }>>
}>

/** The sync client calls the writers make. */
export type PiSyncPublishClient = Readonly<{
  putObject(
    namespace: SyncNamespace,
    itemId: string,
    bytes: Uint8Array,
    put: Readonly<{
      path: string
      parents?: readonly string[]
      contentType?: string
      mtimeMs?: number
    }>
  ): Promise<Readonly<{ entryId: string }>>
}>

type Pending = { itemId: string; through: number }

type SessionRecord = {
  /** The highest event seq inside a sent segment. */
  through: number
  /** Segments sent. */
  parts: number
  /** The session ended and every event is in a sent segment. */
  closed?: true
  /** A segment being sent: its item id and the seq it ends at. */
  pending?: Pending
}

type ArtifactRecord = {
  itemId: string
  /** True once its entry came back in a pull. */
  done?: true
}

export type PiSyncPublishState = {
  version: 1
  sessions: Record<string, SessionRecord>
  /** By plaintext SHA-256. */
  artifacts: Record<string, ArtifactRecord>
  /** Local-only file facts, so an unchanged file is not hashed again: path to metadata and hash. */
  files: Record<string, { metadata: string; sha256: string }>
}

const emptyState = (): PiSyncPublishState => ({
  version: 1,
  sessions: {},
  artifacts: {},
  files: {},
})

export function piSyncPublishStatePath(dataDir: string, controlPlaneWorkspaceId: string): string {
  return join(dataDir, 'components', 'pi-sync', `${controlPlaneWorkspaceId}.published.json`)
}

function readState(path: string): PiSyncPublishState {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState()
    throw error
  }
  const value = JSON.parse(text) as PiSyncPublishState
  if (
    value?.version !== 1 ||
    typeof value.sessions !== 'object' ||
    typeof value.artifacts !== 'object' ||
    typeof value.files !== 'object'
  )
    throw new Error('SYNC_STATE_INVALID')
  return value
}

/** Events that belong in a session's history: no transient deltas, no private bodies. */
function kept(event: RuntimeEvent): boolean {
  return (
    event.kind !== 'turn.assistant_delta' &&
    event.classification !== 'credential' &&
    event.classification !== 'restricted_local'
  )
}

const encoder = new TextEncoder()

/** One closed segment, as the bytes another device opens and reads: one event per line. */
function segmentBytes(session: PiSyncSession, part: number, events: readonly RuntimeEvent[]) {
  const header = JSON.stringify({
    format: 'adea-session-history-v1',
    session: session.header,
    part,
  })
  return encoder.encode(
    `${header.slice(0, -1)},"events":[\n${events.map((event) => JSON.stringify(event)).join(',\n')}\n]}\n`
  )
}

/** Room for a segment's header and framing; each event adds its JSON and a separator. */
const SEGMENT_ENVELOPE_BYTES = 1024

/** "<folder>/part 001.json", inside the seal only. */
export function segmentPath(session: PiSyncSession, part: number): string {
  return `${session.folder}/part ${String(part).padStart(3, '0')}.json`
}

/** "2026-11-07 1403Z": a folder's start time, in UTC. */
export function segmentStamp(iso: string): string {
  const started = new Date(iso).toISOString()
  return `${started.slice(0, 10)} ${started.slice(11, 16).replace(':', '')}Z`
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.patch': 'text/x-diff',
  '.diff': 'text/x-diff',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.html': 'text/html',
  '.svg': 'image/svg+xml',
}

export type PiSyncPublisherOptions = Readonly<{
  statePath: string
  /** This machine's session sources: the Pi host's, the Dev runtime's harness sessions. */
  sessions?: PiSyncSessionSource | readonly PiSyncSessionSource[]
  /** The artifacts folder; made when missing. Absent to publish no artifacts. */
  artifactsRoot?: string
  now?: () => Date
  /** Receives codes only, never a session id, a path or a byte. */
  log?: (code: string) => void
}>

export function createPiSyncPublisher(options: PiSyncPublisherOptions) {
  const now = options.now ?? (() => new Date())
  const sink = options.log ?? ((code: string) => console.warn(`[pi-sync] ${code}`))
  // The codes also reach the round that called, whose status names a full quota.
  let round: ((code: string) => void) | undefined
  const log = (code: string) => {
    sink(code)
    round?.(code)
  }
  let state: PiSyncPublishState | undefined
  // The text last handed to the writer, so a save that changes nothing writes nothing.
  let savedText: string | undefined
  // The pending item ids only, so observing a pull looks up the entries it carries instead of
  // scanning every session and artifact this machine ever sent. Built once when the state loads.
  let pendingSessions = new Map<string, SessionRecord[]>()
  let pendingArtifacts = new Map<string, Set<string>>()
  const indexPending = (loaded: PiSyncPublishState) => {
    pendingSessions = new Map()
    for (const record of Object.values(loaded.sessions)) {
      const itemId = record.pending?.itemId
      if (itemId === undefined) continue
      const list = pendingSessions.get(itemId)
      if (list) list.push(record)
      else pendingSessions.set(itemId, [record])
    }
    pendingArtifacts = new Map()
    for (const [sha256, record] of Object.entries(loaded.artifacts)) {
      if (record.done) continue
      const shas = pendingArtifacts.get(record.itemId)
      if (shas) shas.add(sha256)
      else pendingArtifacts.set(record.itemId, new Set([sha256]))
    }
  }
  const addPendingSession = (itemId: string, record: SessionRecord) => {
    const list = pendingSessions.get(itemId)
    if (list) {
      if (!list.includes(record)) list.push(record)
    } else pendingSessions.set(itemId, [record])
  }
  const removePendingSession = (itemId: string, record: SessionRecord) => {
    const list = pendingSessions.get(itemId)
    if (!list) return
    const next = list.filter((candidate) => candidate !== record)
    if (next.length > 0) pendingSessions.set(itemId, next)
    else pendingSessions.delete(itemId)
  }
  const addPendingArtifact = (itemId: string, sha256: string) => {
    const shas = pendingArtifacts.get(itemId)
    if (shas) shas.add(sha256)
    else pendingArtifacts.set(itemId, new Set([sha256]))
  }
  const removePendingArtifact = (itemId: string, sha256: string) => {
    const shas = pendingArtifacts.get(itemId)
    if (!shas) return
    shas.delete(sha256)
    if (shas.size === 0) pendingArtifacts.delete(itemId)
  }
  const load = () => {
    if (!state) {
      state = readState(options.statePath)
      indexPending(state)
    }
    return state
  }
  // Owner-only, through a temporary file, fsync and rename, like the log cursor, and off
  // the main thread: the state holds every artifact and session this machine ever sent, and a round
  // that sends 64 of them saved it twice each.
  const writer = createPiSyncStateWriter(options.statePath)
  const save = () => {
    if (!state) return
    const text = `${JSON.stringify(state)}\n`
    if (text === savedText) return
    savedText = text
    writer.write(text)
  }
  /**
   * Waits until every save so far is on disk; throws when one failed. Before a put, so the item id
   * it goes out under is recorded first: a crash after the put sends the same item again, never a
   * second one.
   */
  const saved = async () => {
    try {
      await writer.idle()
    } catch (error) {
      savedText = undefined
      throw error
    }
  }

  /**
   * Marks the writes whose entries came back in a pull as done, and resolves once that is on disk:
   * the engine moves its cursor past those entries only after.
   */
  async function observe(entries: readonly OpenedSyncEntry[]): Promise<void> {
    const current = load()
    const seen = new Set(
      entries
        .filter((entry) => entry.namespace !== 'files' && entry.kind === 'put')
        .map((entry) => entry.itemId)
    )
    if (seen.size === 0) return
    let changed = false
    for (const itemId of seen) {
      const sessions = pendingSessions.get(itemId)
      if (sessions) {
        for (const record of sessions) {
          if (!record.pending || record.pending.itemId !== itemId) continue
          record.through = record.pending.through
          record.parts += 1
          delete record.pending
          changed = true
        }
        pendingSessions.delete(itemId)
      }
      const shas = pendingArtifacts.get(itemId)
      if (shas) {
        for (const sha256 of shas) {
          const record = current.artifacts[sha256]
          if (!record || record.done || record.itemId !== itemId) continue
          record.done = true
          changed = true
        }
        pendingArtifacts.delete(itemId)
      }
    }
    if (!changed) return
    save()
    await saved()
  }

  /** Reads a session's events after what was sent, up to `limit` closed segments' worth. */
  async function sessionSegments(
    source: PiSyncSessionSource,
    session: PiSyncSession,
    record: SessionRecord,
    limit: number
  ): Promise<{ segments: { events: RuntimeEvent[]; through: number }[]; closes: boolean }> {
    const segments: { events: RuntimeEvent[]; through: number }[] = []
    let open: RuntimeEvent[] = []
    let openBytes = SEGMENT_ENVELOPE_BYTES
    let openThrough = record.through
    let openStart: number | undefined
    let afterSeq = record.through
    let complete = false
    const close = () => {
      if (open.length > 0) segments.push({ events: open, through: openThrough })
      open = []
      openBytes = SEGMENT_ENVELOPE_BYTES
      openStart = undefined
    }
    reading: while (segments.length < limit) {
      const page = await source.events(session.key, afterSeq)
      for (const event of page.events) {
        const seq = Number(event.seq)
        if (!Number.isSafeInteger(seq) || seq <= afterSeq) throw new Error('SYNC_SESSION_ORDER')
        if (!kept(event)) {
          afterSeq = seq
          // A dropped event still moves the boundary, so it is never read again.
          if (open.length === 0) openThrough = seq
          continue
        }
        const at = Date.parse(event.occurredAt)
        const bytes = encoder.encode(JSON.stringify(event)).byteLength + 2
        if (
          open.length > 0 &&
          (openBytes + bytes > PI_SYNC_SEGMENT_BYTES ||
            (openStart !== undefined && at - openStart >= PI_SYNC_SEGMENT_MS))
        ) {
          close()
          // A full batch: this event starts the next round's first segment.
          if (segments.length >= limit) break reading
        }
        afterSeq = seq
        open.push(event)
        openBytes += bytes
        openThrough = seq
        openStart ??= at
      }
      if (page.complete || page.events.length === 0) {
        complete = true
        break
      }
    }
    const ends = complete && session.settled
    // The open tail is closed once the session ended, or once it is 5 minutes old.
    if (
      segments.length < limit &&
      open.length > 0 &&
      (ends || (openStart !== undefined && now().getTime() - openStart >= PI_SYNC_SEGMENT_MS))
    )
      close()
    // Only dropped events after the last segment: the boundary moves past them with no write.
    if (open.length === 0 && openThrough > (segments.at(-1)?.through ?? record.through))
      segments.push({ events: [], through: openThrough })
    return { segments, closes: ends && open.length === 0 }
  }

  async function publishSessions(
    sync: PiSyncPublishClient,
    source: PiSyncSessionSource,
    budget: { left: number }
  ): Promise<boolean> {
    const current = load()
    let sent = false
    let sessions: readonly PiSyncSession[]
    try {
      sessions = await source.sessions()
    } catch {
      // The host is starting or stopped: its sessions wait for a round where it answers.
      log('SYNC_SESSIONS_UNAVAILABLE')
      return false
    }
    for (const session of sessions) {
      if (budget.left <= 0) break
      const record = (current.sessions[session.key] ??= { through: 0, parts: 0 })
      if (record.closed) continue
      try {
        if (record.pending) {
          // Sent before but not seen back: send the same segment again under the same item id.
          const { segments } = await sessionSegments(
            source,
            session,
            { through: record.through, parts: record.parts },
            1
          )
          const segment = segments[0]
          if (!segment || segment.through !== record.pending.through) {
            removePendingSession(record.pending.itemId, record)
            delete record.pending
            save()
          } else {
            await saved()
            await sync.putObject(
              'sessions',
              record.pending.itemId,
              segmentBytes(session, record.parts + 1, segment.events),
              {
                path: segmentPath(session, record.parts + 1),
                parents: [],
                contentType: 'application/json',
                mtimeMs: Date.parse(segment.events.at(-1)!.occurredAt),
              }
            )
            budget.left -= 1
            sent = true
            continue
          }
        }
        const { segments, closes } = await sessionSegments(source, session, record, budget.left)
        for (const segment of segments) {
          if (segment.events.length === 0) {
            record.through = segment.through
            save()
            continue
          }
          const part = record.parts + 1
          const itemId = newSyncItemId()
          record.pending = { itemId, through: segment.through }
          addPendingSession(itemId, record)
          save()
          await saved()
          await sync.putObject('sessions', itemId, segmentBytes(session, part, segment.events), {
            path: segmentPath(session, part),
            parents: [],
            contentType: 'application/json',
            mtimeMs: Date.parse(segment.events.at(-1)!.occurredAt),
          })
          // Sent: the next segment builds on it now; its entry confirms it in the next pull.
          record.through = segment.through
          record.parts = part
          removePendingSession(itemId, record)
          delete record.pending
          save()
          budget.left -= 1
          sent = true
        }
        if (closes && segments.length < PI_SYNC_PUBLISH_BATCH && !record.pending) {
          record.closed = true
          save()
        }
      } catch (error) {
        log(codeOfPublish(error))
      }
    }
    return sent
  }

  async function publishArtifacts(
    sync: PiSyncPublishClient,
    root: string,
    budget: { left: number }
  ): Promise<boolean> {
    const current = load()
    mkdirSync(root, { recursive: true })
    let sent = false
    const files = await scanFolder(root)
    for (const path of Object.keys(current.files)) if (!files.has(path)) delete current.files[path]
    // The batch's item ids are recorded together, in one save that is on disk before the first
    // put: a crash after any put sends that artifact again under the same item id.
    const picked: { file: LocalFile; sha256: string; itemId: string }[] = []
    const pickedHashes = new Set<string>()
    for (const file of files.values()) {
      if (picked.length >= budget.left) break
      try {
        let known = current.files[file.path]
        if (!known || known.metadata !== file.metadata) {
          if (file.size > MAX_SYNC_OBJECT_BYTES) {
            log('SYNC_BLOB_TOO_LARGE')
            continue
          }
          known = {
            metadata: file.metadata,
            // Streamed: the bytes are read again only for a file that is uploaded.
            sha256: await hashFile(root, file.path),
          }
          current.files[file.path] = known
        }
        const record = current.artifacts[known.sha256]
        if (record?.done || pickedHashes.has(known.sha256)) continue
        const itemId = record?.itemId ?? newSyncItemId()
        current.artifacts[known.sha256] = { itemId }
        addPendingArtifact(itemId, known.sha256)
        pickedHashes.add(known.sha256)
        picked.push({ file, sha256: known.sha256, itemId })
      } catch (error) {
        log(codeOfPublish(error))
      }
    }
    if (picked.length === 0) {
      save()
      return false
    }
    save()
    await saved()
    for (const { file, sha256, itemId } of picked) {
      try {
        const read = await readAndHash(root, file.path, file.size)
        // The bytes changed between hashing and reading: hash again next round.
        if (read.sha256 !== sha256) {
          delete current.files[file.path]
          continue
        }
        await sync.putObject('artifacts', itemId, read.bytes, {
          path: file.path,
          parents: [],
          contentType:
            CONTENT_TYPES[extname(file.path).toLowerCase()] ?? 'application/octet-stream',
          mtimeMs: Math.floor(file.mtimeMs),
        })
        current.artifacts[sha256] = { itemId, done: true }
        removePendingArtifact(itemId, sha256)
        // Queued, not awaited: lost to a crash, the artifact is sent again under the same item id.
        save()
        budget.left -= 1
        sent = true
      } catch (error) {
        log(codeOfPublish(error))
      }
    }
    save()
    return sent
  }

  const sources: readonly PiSyncSessionSource[] = options.sessions
    ? Array.isArray(options.sessions)
      ? options.sessions
      : [options.sessions as PiSyncSessionSource]
    : []

  /** Whether a source has a segment to send. */
  async function sessionsDue(source: PiSyncSessionSource): Promise<boolean> {
    const current = load()
    for (const session of await source.sessions()) {
      const record = current.sessions[session.key] ?? { through: 0, parts: 0 }
      if (record.closed) continue
      if (record.pending) return true
      const { segments } = await sessionSegments(source, session, record, 1)
      if (segments.some((segment) => segment.events.length > 0)) return true
    }
    return false
  }

  /** Whether the artifacts folder holds a file that was not sent as it is now. */
  async function artifactsDue(root: string): Promise<boolean> {
    if (!existsSync(root)) return false
    const current = load()
    for (const file of (await scanFolder(root)).values()) {
      if (file.size > MAX_SYNC_OBJECT_BYTES) continue
      const known = current.files[file.path]
      if (known?.metadata !== file.metadata || !current.artifacts[known.sha256]?.done) return true
    }
    return false
  }

  return {
    observe,
    /**
     * Whether `publish` would send something. Reads this machine only, so the engine can look often
     * and ask the server only when there is a reason to.
     */
    async due(): Promise<boolean> {
      for (const source of sources) if (await sessionsDue(source).catch(() => false)) return true
      return options.artifactsRoot ? artifactsDue(options.artifactsRoot).catch(() => false) : false
    },
    /** Sends closed session segments and new artifacts; true when anything was sent. */
    async publish(sync: PiSyncPublishClient, onCode?: (code: string) => void): Promise<boolean> {
      round = onCode
      load()
      const budget = { left: PI_SYNC_PUBLISH_BATCH }
      let sent = false
      for (const source of sources) sent = (await publishSessions(sync, source, budget)) || sent
      if (options.artifactsRoot) {
        try {
          sent = (await publishArtifacts(sync, options.artifactsRoot, budget)) || sent
        } catch (error) {
          log(codeOfPublish(error))
        }
      }
      // The round's last saves are on disk before it reports; one that failed is written whole
      // by the next save.
      await saved().catch((error: unknown) => log(codeOfPublish(error)))
      return sent
    },
  }
}

export type PiSyncPublisher = ReturnType<typeof createPiSyncPublisher>

function codeOfPublish(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && /^SYNC_[A-Z_]+$/.test(code)) return code
  if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) return `SYNC_FS_${code}`
  if (error instanceof Error && /^SYNC_[A-Z_]+$/.test(error.message)) return error.message
  return 'SYNC_PUBLISH_FAILED'
}
