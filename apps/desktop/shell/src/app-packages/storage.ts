// `host.storage` for installed apps: a small JSON key-value store per app, kept in the app's data
// folder (`<data>/apps/data/<id>/adea-storage.json`), so it survives restarts and updates and goes
// when the owner uninstalls with "delete data". Every write is checked against the caps below and
// written durably; a write past a cap is refused and changes nothing.
import { closeSync, lstatSync, readSync } from 'node:fs'
import { join } from 'node:path'

import { writeFileDurably } from '../durable-file'
import { isRecord } from '../is-record'
import { openRegularFile } from './installer'
import { readKeptJson } from './kept-json'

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

/**
 * The app's sandboxed sidecar writes in this folder and Adea reads outside the sandbox, so only a
 * regular file of a sane size counts, never what a link points at.
 */
function storageText(dir: string): string {
  const { fd, stat } = openRegularFile(dir, [APP_STORAGE_FILE])
  try {
    if (stat.size > APP_STORAGE_LIMITS.fileBytes) throw new Error('too large')
    const bytes = Buffer.alloc(stat.size)
    let length = 0
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, length)
      if (read === 0) break
      length += read
    }
    return bytes.toString('utf8', 0, length)
  } finally {
    closeSync(fd)
  }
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

  function read(id: string): Values {
    const dir = folder(id)
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat?.isDirectory()) return {}
    return (
      readKeptJson(
        join(dir, APP_STORAGE_FILE),
        (raw) => (isRecord(raw) ? raw : undefined),
        () => storageText(dir)
      ) ?? {}
    )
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
      const values = { ...read(id), [key]: JSON.parse(json) as unknown }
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
