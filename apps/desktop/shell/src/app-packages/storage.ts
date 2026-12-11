// `host.storage` for installed apps: a small JSON key-value store per app, kept in the app's data
// folder (`<data>/apps/data/<id>/adea-storage.json`), so it survives restarts and updates and goes
// when the owner uninstalls with "delete data". Every write is checked against the caps below and
// written durably; a write past a cap is refused and changes nothing.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { writeFileDurably } from '../durable-file'

export const APP_STORAGE_FILE = 'adea-storage.json'

const APP_STORAGE_LIMITS = Object.freeze({
  /** Characters in a key. */
  keyLength: 256,
  /** One value, as JSON bytes. */
  valueBytes: 512 * 1024,
  /** All of an app's values, as JSON bytes. */
  totalBytes: 5 * 1024 * 1024,
  keys: 1000,
})

type Values = Record<string, unknown>

function checkKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || key === '' || key.length > APP_STORAGE_LIMITS.keyLength)
    throw new Error('storage_key_invalid')
}

export function createAppStorage(dataDir: (id: string) => string | undefined) {
  function file(id: string): string {
    const dir = dataDir(id)
    if (!dir) throw new Error('not_installed')
    return join(dir, APP_STORAGE_FILE)
  }

  function read(id: string): Values {
    const path = file(id)
    if (!existsSync(path)) return {}
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
      return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Values) : {}
    } catch {
      return {}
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
      const values = { ...read(id), [key]: JSON.parse(json) as unknown }
      const all = JSON.stringify(values)
      if (
        Object.keys(values).length > APP_STORAGE_LIMITS.keys ||
        Buffer.byteLength(all) > APP_STORAGE_LIMITS.totalBytes
      )
        throw new Error('storage_full')
      writeFileDurably(file(id), all, { mode: 0o600, directoryMode: 0o700 })
    },
    delete(id: string, key: unknown): void {
      checkKey(key)
      const values = read(id)
      if (!Object.hasOwn(values, key)) return
      delete values[key]
      writeFileDurably(file(id), JSON.stringify(values), { mode: 0o600, directoryMode: 0o700 })
    },
  })
}
