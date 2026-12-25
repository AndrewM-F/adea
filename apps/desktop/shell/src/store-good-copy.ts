// Closed copies of a SQLite store, and the good one kept beside a store for the day SQLite refuses
// the store itself: this machine's conversations, and its projects and sessions.
import { Database } from 'bun:sqlite'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { statfs } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { Worker } from 'node:worker_threads'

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
export async function copyStore(store: string, path: string, salvage: boolean): Promise<void> {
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

/** Where a damaged store was kept and, when a good copy took its place, when that copy was made. */
export type KeptStore = string | Readonly<{ kept: string; copyFrom: string }>

const HOUR_MS = 60 * 60_000
/** Not at the start itself, which has enough to read. */
const FIRST_LOOK_MS = 2 * 60_000
/** Free space a copy must leave, so that it never takes what the next saves need. */
const SPARE_BYTES = 512 * 1024 * 1024

/** The last good copy of the store at `path`. */
export const goodCopyPath = (path: string) => `${path}.good-copy`

/**
 * Makes a good copy of the store when the store changed and the last copy is `everyMs` old. SQLite
 * reads every row for it, so a damaged store makes none and the copy from before the damage stays.
 * Answers whether it made one.
 */
export async function keepGoodCopy(
  path: string,
  everyMs: number,
  now = Date.now()
): Promise<boolean> {
  const store = statSync(path, { throwIfNoEntry: false })
  if (!store?.isFile()) return false
  const copy = goodCopyPath(path)
  const last = statSync(copy, { throwIfNoEntry: false })
  if (last) {
    if (Math.abs(now - last.mtimeMs) < everyMs) return false
    const log = statSync(`${path}-wal`, { throwIfNoEntry: false })
    if (Math.max(store.mtimeMs, log?.size ? log.mtimeMs : 0) < last.mtimeMs) return false
  }
  const disk = await statfs(dirname(path))
  if (disk.bavail * disk.bsize < store.size * 2 + SPARE_BYTES) return false
  const part = `${copy}.tmp-${process.pid}`
  // Left by an app that ended in the middle.
  for (const name of readdirSync(dirname(path)))
    if (name.startsWith(`${basename(copy)}.tmp-`))
      rmSync(join(dirname(path), name), { force: true })
  try {
    await copyStore(path, part, false)
    chmodSync(part, 0o600)
    const file = openSync(part, 'r+')
    try {
      fsyncSync(file)
    } finally {
      closeSync(file)
    }
    renameSync(part, copy)
    return true
  } catch (error) {
    rmSync(part, { force: true })
    throw error
  }
}

/** The stores this process keeps a copy of: a second open of one adds no second timer. */
const watched = new Set<string>()

/** Keeps the good copy of the store at `path` fresh for as long as the app runs. */
export function keepGoodCopies(path: string, everyMs: number, log?: (line: string) => void): void {
  if (watched.has(path)) return
  watched.add(path)
  let busy = false
  const look = async () => {
    if (busy) return
    busy = true
    try {
      await keepGoodCopy(path, everyMs)
    } catch (error) {
      log?.(`no copy of ${basename(path)} was made (${(error as Error).message})`)
    } finally {
      busy = false
    }
  }
  setTimeout(look, FIRST_LOOK_MS).unref()
  setInterval(look, HOUR_MS).unref()
}

const FILES = ['', '-wal', '-shm'] as const

/**
 * Moves a damaged store whole to `<path>.corrupt-<time>`, its journal beside it: the journal can hold
 * the last changes, and must never be replayed into another store. Answers where it is kept.
 */
export function setAsideStore(path: string): string {
  const kept = `${path}.corrupt-${Date.now()}`
  for (const suffix of FILES)
    if (existsSync(path + suffix)) renameSync(path + suffix, kept + suffix)
  return kept
}

/** Puts a store that `setAsideStore` moved back where it was. */
export function putBackStore(path: string, kept: string): void {
  removeStore(path)
  for (const suffix of FILES)
    if (existsSync(kept + suffix)) renameSync(kept + suffix, path + suffix)
}

export function removeStore(path: string): void {
  for (const suffix of FILES) rmSync(path + suffix, { force: true })
}

/**
 * Puts the last good copy in the place of a store that was set aside, and answers when that copy was
 * made; undefined when there is none. The copy itself stays: the next damage may come before the
 * next copy.
 */
export function placeGoodCopy(path: string): string | undefined {
  const copy = goodCopyPath(path)
  const copied = statSync(copy, { throwIfNoEntry: false })
  if (!copied) return undefined
  const part = `${copy}.tmp-${process.pid}`
  try {
    copyFileSync(copy, part)
    renameSync(part, path)
  } catch (error) {
    rmSync(part, { force: true })
    throw error
  }
  return copied.mtime.toISOString()
}
