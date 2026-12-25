// `host.storage` for installed apps: a small JSON key-value store per app, kept in the app's data
// folder (`<data>/apps/data/<id>/adea-storage.json`), so it survives restarts and updates and goes
// when the owner uninstalls with "delete data". Every write is checked against the caps below and
// written durably; a write past a cap is refused and changes nothing.
import { closeSync, lstatSync, readSync, renameSync } from 'node:fs'
import { join } from 'node:path'

import { writeFileDurably } from '../durable-file'
import { openRegularFile } from './installer'

export const APP_STORAGE_FILE = 'adea-storage.json'

const APP_STORAGE_LIMITS = Object.freeze({
  /** Characters in a key. */
  keyLength: 256,
  /** One value, as JSON bytes. */
  valueBytes: 512 * 1024,
  /** All of an app's values, as JSON bytes. */
  totalBytes: 5 * 1024 * 1024,
  keys: 1000,
  /** The file Adea reads: a sidecar may format or escape its values past `totalBytes`. */
  fileBytes: 32 * 1024 * 1024,
})

type Values = Record<string, unknown>

function checkKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || key === '' || key.length > APP_STORAGE_LIMITS.keyLength)
    throw new Error('storage_key_invalid')
}

export function createAppStorage(dataDir: (id: string) => string | undefined) {
  function folder(id: string): string {
    const dir = dataDir(id)
    if (!dir) throw new Error('not_installed')
    return dir
  }

  function write(id: string, json: string): void {
    const dir = folder(id)
    // The first write makes the folder; one that is a link would put the values elsewhere.
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) throw new Error('storage_unavailable')
    writeFileDurably(join(dir, APP_STORAGE_FILE), json, { mode: 0o600, directoryMode: 0o700 })
  }

  /** `forWrite` keeps a malformed file under another name, since the write that follows replaces it. */
  function read(id: string, forWrite = false): Values {
    const dir = folder(id)
    let fd: number | undefined
    try {
      // The app's sandboxed sidecar writes in this folder and Adea reads outside the sandbox, so
      // only a regular file counts, never what a link points at.
      const opened = openRegularFile(dir, [APP_STORAGE_FILE])
      fd = opened.fd
      if (opened.stat.size > APP_STORAGE_LIMITS.fileBytes) return {}
      const bytes = Buffer.alloc(opened.stat.size)
      const length = readSync(fd, bytes, 0, bytes.length, 0)
      const raw = JSON.parse(bytes.toString('utf8', 0, length)) as unknown
      return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Values) : {}
    } catch (error) {
      if (forWrite && error instanceof SyntaxError) {
        const path = join(dir, APP_STORAGE_FILE)
        try {
          renameSync(path, `${path}.corrupt-${Date.now()}`)
        } catch {
          // It stays where it is; the write then replaces it, as before.
        }
      }
      return {}
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }

  return Object.freeze({
    /** The stored value, or null when there is none. */
    get(id: string, key: unknown): unknown {
      checkKey(key)
      const values = read(id)
      return Object.hasOwn(values, key) ? values[key] : null
    },
    set(id: string, key: unknown, value: unknown): void {
      checkKey(key)
      let json: string | undefined
      try {
        json = JSON.stringify(value)
      } catch {
        json = undefined
      }
      if (json === undefined) throw new Error('storage_value_invalid')
      if (Buffer.byteLength(json) > APP_STORAGE_LIMITS.valueBytes)
        throw new Error('storage_value_too_large')
      const values = { ...read(id, true), [key]: JSON.parse(json) as unknown }
      const all = JSON.stringify(values)
      if (
        Object.keys(values).length > APP_STORAGE_LIMITS.keys ||
        Buffer.byteLength(all) > APP_STORAGE_LIMITS.totalBytes
      )
        throw new Error('storage_full')
      write(id, all)
    },
    delete(id: string, key: unknown): void {
      checkKey(key)
      const values = read(id)
      if (!Object.hasOwn(values, key)) return
      delete values[key]
      write(id, JSON.stringify(values))
    },
  })
}
