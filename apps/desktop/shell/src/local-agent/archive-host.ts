// Keeps this machine's old conversations readable: takes a closed copy of the conversation store and
// serves it through the read-only archive reader. It needs no network, account or agent host, and
// uses none of the live conversation service. The store itself is never written, moved or deleted.
import { constants, Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'

import {
  deriveContentKey,
  openContent,
  type ContentKey,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import { isSealedMessageBody } from '../../../../../packages/types/src/index'
import type { VaultKeyStore } from '../dev-runtime/vault'
import { derivePiDeviceIdentity, loadPiDeviceSeed } from '../pi-device/identity'
import { deriveLocalPiDevicePairing } from '../pi-device/local-pairing'
import { createLegacyArchiveReader, legacyArchiveUnavailable } from './legacy-archive'
import type { ProjectConversationAccess } from './project-conversations'
import type { LocalAgentRequest, LocalAgentResponse } from './service'
import { archiveDigest, localAgentStorePath, openLocalAgentStore, warmArchiveDigest } from './store'

type Copy = Readonly<{ path: string; sha256: string }>
type CopyRecord = Readonly<{ source: string; file: string; sha256: string }>

const LOOK_MS = 10_000
const NOTHING = '-|-'
const COPY = /^conversations-[0-9a-f-]{36}\.sqlite$/
/** All that making a copy writes; an app that ended in the middle leaves some of it behind. */
const MADE =
  /^(?:conversations-[0-9a-f-]{36}\.sqlite(?:-wal|-shm|-journal)?|archive-[0-9a-f-]{36}\.json)$/

/** Changes whenever the store does, including writes that are still only in its log. An empty log
 * holds none: reading the store leaves one behind. */
function stampOf(store: string): string {
  return [store, `${store}-wal`]
    .map((path) => {
      const file = statSync(path, { throwIfNoEntry: false })
      return file?.size ? `${file.size}:${file.mtimeMs}` : '-'
    })
    .join('|')
}

function readRecord(path: string): CopyRecord | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<CopyRecord>
    return typeof value.source === 'string' &&
      typeof value.sha256 === 'string' &&
      typeof value.file === 'string' &&
      COPY.test(value.file)
      ? { source: value.source, file: value.file, sha256: value.sha256 }
      : undefined
  } catch {
    return undefined
  }
}

/** Writes a closed copy of the store. Its text also runs by itself in another thread, so it uses
 * nothing from around it. A store with a damaged part cannot be rebuilt: with `salvage` it is copied
 * as it is, so that the conversations beside the damage stay readable. */
function writeCopy(Sqlite: typeof Database, store: string, path: string, salvage: boolean): void {
  const live = new Sqlite(store, { readonly: true })
  try {
    live.exec('PRAGMA busy_timeout = 2000')
    try {
      live.query('VACUUM INTO ?').run(path)
    } catch (error) {
      const { code } = error as { code?: unknown }
      if (!salvage || typeof code !== 'string' || !code.startsWith('SQLITE_CORRUPT')) throw error
      process.getBuiltinModule('node:fs').writeFileSync(path, live.serialize())
    }
  } finally {
    live.close()
  }
}

/** Copies in another thread: a long history takes seconds, and the app must not stand still. */
async function copyStore(store: string, path: string, salvage: boolean): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<'done' | 'failed' | 'no_thread'>()
  try {
    const worker = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads')
       const { Database } = require('bun:sqlite')
       let said = 'done'
       try { (${writeCopy.toString()})(Database, workerData.store, workerData.path, workerData.salvage) }
       catch { said = 'failed' }
       parentPort.postMessage(said)`,
      { eval: true, workerData: { store, path, salvage } }
    )
    worker.once('message', resolve)
    worker.once('error', () => resolve('no_thread'))
    worker.once('exit', () => resolve('no_thread'))
  } catch {
    resolve('no_thread')
  }
  const said = await promise
  if (said === 'failed') throw new Error('archive_copy_failed')
  if (said === 'done') return
  rmSync(path, { force: true })
  writeCopy(Database, store, path, salvage)
}

const fresh = (table: string) =>
  `idempotency_key = CASE WHEN idempotency_key IN (SELECT idempotency_key FROM main.${table})
   THEN idempotency_key || ':' || id ELSE idempotency_key END`

const only = (table: string) =>
  `SELECT id FROM earlier.${table} WHERE id NOT IN (SELECT id FROM main.${table})`

/**
 * Adds to a new copy what only the copy before it holds. The store never removes a conversation or
 * a message, it only marks them, so one that is missing means that the store itself was lost or
 * replaced, and the copy before is then the last that has it. What both hold is as in the store.
 */
function keepEarlier(copy: Database, earlier: string): void {
  copy.query('ATTACH ? AS earlier').run(earlier)
  try {
    const lost = copy.query(`SELECT EXISTS (${only('channels')}) OR EXISTS (${only('messages')})`)
    if (lost.values()[0]![0] !== 1) return
    const columns = (schema: string, table: string) =>
      copy
        .query(`PRAGMA ${schema}.table_info(${table})`)
        .values()
        .map((column) => column[1])
    copy.transaction(() => {
      copy.exec(`
        CREATE TEMP TABLE new_channels AS ${only('channels')};
        CREATE TEMP TABLE new_messages AS ${only('messages')};
        CREATE TEMP TABLE new_agents AS ${only('agents')};
        CREATE TEMP TABLE taken AS
          SELECT channel_id, (SELECT MAX(sequence) FROM main.messages AS last
            WHERE last.channel_id = old.channel_id) AS top
          FROM earlier.messages AS old
          WHERE id IN (SELECT id FROM new_messages) AND EXISTS (SELECT 1 FROM main.messages AS now
            WHERE now.channel_id = old.channel_id AND now.sequence = old.sequence)
          GROUP BY channel_id`)
      const add = (table: string, where: string, changes = '') => {
        const theirs = columns('earlier', table)
        const names = columns('main', table).filter((name) => theirs.includes(name))
        if (names.length === 0) return
        copy.exec(`CREATE TEMP TABLE adding AS SELECT ${names.join()} FROM earlier.${table}
          WHERE ${where}`)
        if (changes) copy.exec(`UPDATE adding SET ${changes}`)
        copy.exec(`INSERT OR IGNORE INTO main.${table} (${names.join()}) SELECT * FROM adding;
          DROP TABLE temp.adding`)
      }
      const inNewChannel = 'channel_id IN (SELECT id FROM new_channels)'
      add('projects', '1')
      add('agents', 'id IN (SELECT id FROM new_agents)', fresh('agents'))
      add('channels', 'id IN (SELECT id FROM new_channels)', fresh('channels'))
      add('channel_agents', inNewChannel)
      add('project_channel_bindings', inNewChannel)
      add('read_state', inNewChannel)
      add(
        'messages',
        'id IN (SELECT id FROM new_messages)',
        // A place that another message has now: these follow it, in their own order.
        `sequence = sequence
           + COALESCE((SELECT top FROM taken WHERE taken.channel_id = adding.channel_id), 0),
         ${fresh('messages')}`
      )
      add('message_addresses', 'message_id IN (SELECT id FROM new_messages)')
      copy.exec(`DROP TABLE new_channels; DROP TABLE new_messages; DROP TABLE new_agents;
        DROP TABLE taken`)
      // Never replace the last copy by one that holds less.
      if (lost.values()[0]![0] !== 0) throw new Error('archive_copy_failed')
    })()
  } finally {
    copy.exec('DETACH earlier')
  }
}

/** Removes every copy, and part of one, but `kept`. */
function sweep(folder: string, kept: string | undefined): void {
  for (const name of readdirSync(folder)) {
    if (!MADE.test(name) || name === kept) continue
    try {
      chmodSync(join(folder, name), 0o600)
      rmSync(join(folder, name), { force: true })
    } catch {
      // Still open, or already gone: the next copy tries again.
    }
  }
}

function flush(path: string): void {
  const file = openSync(path, 'r+')
  try {
    fsyncSync(file)
  } finally {
    closeSync(file)
  }
}

/** The copy that the record names, unless it is gone or no longer the one that was made. */
async function keptCopy(folder: string, kept: CopyRecord | undefined): Promise<Copy | undefined> {
  if (!kept) return undefined
  try {
    const path = join(realpathSync(folder), kept.file)
    await warmArchiveDigest(path)
    return archiveDigest(path) === kept.sha256 ? { path, sha256: kept.sha256 } : undefined
  } catch {
    return undefined
  }
}

/**
 * The current closed copy of `store` in `folder`, made only when there is none or the store has
 * changed since. A copy brought up to the present layout is also how a store from an older Adea
 * becomes readable. What the store lost since the copy before stays in the new one. Undefined when
 * this machine has no old conversations.
 */
async function archiveCopy(
  store: string,
  folder: string,
  /** The copy this run already serves. One from an earlier run is checked before it is used. */
  serving: Copy | undefined
): Promise<Copy | undefined> {
  const index = join(folder, 'archive.json')
  const source = stampOf(store)
  const kept = readRecord(index)
  if (kept?.source === source && serving?.sha256 === kept.sha256 && existsSync(serving.path))
    return serving
  const earlier = await keptCopy(folder, kept)
  // Without a store, or with one that is only being created, the last copy is all there is.
  if ((earlier && kept?.source === source) || source === NOTHING) return earlier

  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const file = `conversations-${randomUUID()}.sqlite`
  const path = join(realpathSync(folder), file)
  // First, so that parts of stopped copies cannot fill the disk this one needs.
  sweep(folder, kept?.file)
  try {
    await copyStore(store, path, !earlier)
    chmodSync(path, 0o600)
    openLocalAgentStore(path).close()
    const copy = new Database(path)
    try {
      if (earlier) keepEarlier(copy, earlier.path)
      // One file with nothing beside it, which reading can never change.
      // The SQLite of macOS keeps the log's files after a close unless it is told not to.
      copy.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0)
      copy.exec('PRAGMA journal_mode = DELETE')
    } finally {
      copy.close()
    }
    // The copy before this one goes below, and may be the last with some of what is in here.
    flush(path)
    chmodSync(path, 0o400)
    await warmArchiveDigest(path)
    const sha256 = archiveDigest(path)
    const next = join(folder, `archive-${randomUUID()}.json`)
    writeFileSync(next, JSON.stringify({ source, file, sha256 } satisfies CopyRecord), {
      mode: 0o600,
    })
    flush(next)
    renameSync(next, index)
    // Only copies made here: the new one holds everything they did.
    sweep(folder, file)
    return { path, sha256 }
  } catch (error) {
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(path + suffix, { force: true })
    throw error
  }
}

export type LegacyArchiveHost = Readonly<{
  request(request: LocalAgentRequest): Promise<LocalAgentResponse>
}>

/**
 * Serves the old conversations to this machine's owner. Text is opened here, with the key this
 * device already holds, because nothing else that could open it stays once the live service is gone.
 */
export function createLegacyArchiveHost(
  options: Readonly<{
    store: string
    folder: string
    /** This device's content key seed and the workspace its conversations were sealed for. */
    content: () => Readonly<{ seed: Uint8Array; workspaceId: string }>
    /** Refuses a workspace the owner cannot read now, such as one that is being removed. */
    assertReadable: (workspaceId: string) => void
    /** The owner's own project scope; refused, project conversations stay hidden. */
    projects: (workspaceId: string) => Promise<ProjectConversationAccess>
    /** How long a look at the store counts. Left out, one that took long counts for longer. */
    lookMs?: number
    log?: (line: string) => void
  }>
): LegacyArchiveHost {
  let copy: Copy | undefined
  let copying: Promise<Copy | undefined> | undefined
  let lookAt = 0
  const keys = new Map<number, Promise<ContentKey>>()

  async function look(): Promise<Copy | undefined> {
    const from = performance.now()
    try {
      copy = await archiveCopy(options.store, options.folder, copy)
    } catch (error) {
      // What was readable before stays readable, also after a restart, such as while something
      // holds the store, the disk is full or the store is damaged.
      copy ??= await keptCopy(options.folder, readRecord(join(options.folder, 'archive.json')))
      if (!copy || !existsSync(copy.path)) throw error
      options.log?.('local agent: old conversations could not be copied again for reading')
    }
    const now = performance.now()
    lookAt = now + (options.lookMs ?? Math.max(LOOK_MS, (now - from) * 10))
    return copy
  }
  const current = async () => {
    if (!copying && performance.now() < lookAt) return copy
    copying ??= look().finally(() => {
      copying = undefined
    })
    return copying
  }

  async function text(sealed: unknown): Promise<string | null> {
    if (!isSealedMessageBody(sealed)) return null
    const { ckv, nonce, ciphertext, ...binding } = sealed
    try {
      let key = keys.get(ckv)
      if (!key) {
        const { seed, workspaceId } = options.content()
        key = deriveContentKey(seed, workspaceId, ckv)
        keys.set(ckv, key)
      }
      return await openContent(await key, binding, { ckv, nonce, ciphertext })
    } catch {
      return null
    }
  }

  /** Adds `text` to each message: what it says, or null when it was deleted or does not open. */
  async function opened(value: unknown): Promise<unknown> {
    if (typeof value !== 'object' || value === null) return value
    if ('messages' in value && Array.isArray(value.messages))
      return { ...value, messages: await Promise.all(value.messages.map(withText)) }
    return 'sender' in value ? withText(value) : value
  }
  const withText = async (message: object & { bodySealed?: unknown }) => {
    const { bodySealed, ...rest } = message
    return { ...rest, text: await text(bodySealed) }
  }

  return {
    async request(request) {
      let workspaceId: string
      try {
        workspaceId = decodeURIComponent(request.path.split(/[?#]/, 1)[0]!.split('/')[3] ?? '')
        options.assertReadable(workspaceId)
      } catch {
        return { handled: true, status: 403, body: { code: 'archive_unavailable' } }
      }
      // A list is read when Roam comes back on, right after the store may have changed.
      if (/\/channels(?:\?|$)/.test(request.path)) lookAt = 0
      const admitted = await options.projects(workspaceId).catch(() => undefined)
      const scope = admitted?.scope ?? { accountId: '', workspaceId, runtimeNodeId: '' }
      const readFrom = async (source: Copy) => {
        await warmArchiveDigest(source.path)
        return createLegacyArchiveReader(
          {
            path: source.path,
            snapshotSha256: source.sha256,
            scope,
            contentWorkspaceId: options.content().workspaceId,
          },
          async ({ snapshotSha256 }) => ({
            scope,
            snapshotSha256,
            assertCurrent: () => {
              options.assertReadable(workspaceId)
              admitted?.assertCurrent()
            },
          })
        ).request(request)
      }
      const answered = async () => {
        const source = await current()
        if (!source) return undefined
        const answer = await readFrom(source).catch(legacyArchiveUnavailable)
        // Another read may have replaced the copy meanwhile.
        const replaced = answer.handled && answer.status === 503 && copy && copy !== source
        return replaced ? readFrom(copy!) : answer
      }
      let answer: LocalAgentResponse | undefined
      try {
        answer = await answered()
      } catch {
        options.log?.('local agent: old conversations could not be copied for reading')
        return legacyArchiveUnavailable()
      }
      if (!answer) return { handled: true, status: 404, body: { code: 'not_found' } }
      const exported = /\/archive-export(?:\?|$)/.test(request.path)
      if (!answer.handled || answer.status !== 200 || exported) return answer
      const { source: from, value } = answer.body as { source: string; value: unknown }
      return { handled: true, status: 200, body: { source: from, value: await opened(value) } }
    },
  }
}

/** The archive of this machine's own conversations, opened with this device's key alone. */
export function createDeviceLegacyArchive(
  options: Readonly<{ dataDir: string; credentialStore: VaultKeyStore }> &
    Pick<Parameters<typeof createLegacyArchiveHost>[0], 'assertReadable' | 'projects' | 'log'>
): LegacyArchiveHost {
  const { dataDir, credentialStore, ...rest } = options
  let content: Readonly<{ seed: Uint8Array; workspaceId: string }> | undefined
  return createLegacyArchiveHost({
    ...rest,
    store: localAgentStorePath(dataDir),
    folder: join(dataDir, 'local-agent', 'archive'),
    content: () => {
      if (!content) {
        const seed = loadPiDeviceSeed(credentialStore)
        const identity = derivePiDeviceIdentity(seed)
        content = {
          seed: Buffer.from(identity.contentKeySeed, 'base64url'),
          workspaceId: deriveLocalPiDevicePairing(seed, identity).controlPlaneWorkspaceId,
        }
      }
      return content
    },
  })
}
