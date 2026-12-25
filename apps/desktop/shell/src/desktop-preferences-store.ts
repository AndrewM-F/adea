import { Database } from 'bun:sqlite'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

type RevisionState = Readonly<{ revision: string; versioned: boolean }>
const revisionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function readStrict(path: string): unknown {
  let serialized: string
  try {
    serialized = readFileSync(path, 'utf8')
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')
      return null
    throw error
  }
  return JSON.parse(serialized)
}

/** Keep a damaged file under another name, so one that can be read takes its place. */
function setAside(path: string): void {
  renameSync(path, `${path}.corrupt-${Date.now()}`)
}

/** Coordinate preference mutations across current shell processes sharing a local data directory. */
export function createDesktopPreferencesStore(
  stateDir: string,
  /** Fault-injection points for process-death tests. */
  options: { afterRevisionPersisted?: () => void; afterPreferencesPersisted?: () => void } = {}
) {
  const preferencesPath = join(stateDir, 'preferences.json')
  const revisionPath = join(stateDir, 'preferences-revision.json')
  const lockPath = join(stateDir, 'preferences-coordination.sqlite')

  function begin(): Database {
    const db = new Database(lockPath, { create: true, strict: true })
    try {
      db.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE;')
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }

  /** The mutex, held, with its marker set. */
  function claim(): Database {
    const db = begin()
    try {
      db.exec('CREATE TABLE IF NOT EXISTS preferences_metadata (initialized INTEGER NOT NULL)')
      const initialized = db.query('SELECT initialized FROM preferences_metadata LIMIT 1').get()
      ensureRevision(Boolean(initialized))
      if (!initialized) db.exec('INSERT INTO preferences_metadata VALUES (1)')
      // Commit the initialization marker before any preference operation. If
      // the sidecar later disappears, initialization must not re-enable legacy writes.
      db.exec('COMMIT; BEGIN IMMEDIATE;')
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }

  function openLock(): Database {
    const opened = statSync(lockPath, { throwIfNoEntry: false })?.ino
    try {
      return claim()
    } catch (error) {
      const code = String((error as { code?: unknown } | null)?.code)
      if (!/^SQLITE_(NOTADB|CORRUPT)/.test(code)) throw error
      // It holds only the mutex and a marker: a new one loses nothing. Damage past its first bytes
      // shows only once a table is read, and would otherwise refuse the settings on every start.
      // Another window may have made the new one meanwhile, and uses it.
      if (statSync(lockPath, { throwIfNoEntry: false })?.ino === opened) {
        setAside(lockPath)
        // A journal belongs to the damaged file and must not be played into the new one.
        rmSync(`${lockPath}-journal`, { force: true })
      }
      return claim()
    }
  }

  function locked<T>(operation: () => T): T {
    const db = openLock()
    try {
      try {
        const result = operation()
        db.exec('COMMIT')
        return result
      } catch (error) {
        try {
          db.exec('ROLLBACK')
        } catch {
          /* Preserve the operation failure. */
        }
        throw error
      }
    } finally {
      db.close()
    }
  }

  /**
   * A missing or damaged token file is made again: the new token refuses every one given out
   * before. Once the versioned protocol may have begun, the new state keeps it, so losing the file
   * never lets an older shell write again.
   */
  function ensureRevision(initialized: boolean): void {
    let keepsProtocol = initialized
    try {
      readRevision()
      return
    } catch (error) {
      if (error instanceof SyntaxError) {
        setAside(revisionPath)
        keepsProtocol = true
      } else if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error
    }
    replace(revisionPath, { revision: randomUUID(), versioned: keepsProtocol })
  }

  /** The saved preferences. A damaged file is kept beside them, and the defaults apply. */
  function readPreferences(): unknown {
    try {
      return readStrict(preferencesPath)
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      setAside(preferencesPath)
      return null
    }
  }

  function readRevision(): RevisionState {
    const serialized = readFileSync(revisionPath, 'utf8')
    const value: unknown = JSON.parse(serialized)
    if (
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value) ||
      typeof (value as RevisionState).revision !== 'string' ||
      !revisionPattern.test((value as RevisionState).revision) ||
      typeof (value as RevisionState).versioned !== 'boolean'
    )
      throw new SyntaxError('desktop_preferences_revision_state_invalid')
    return value as RevisionState
  }

  function replace(path: string, value: unknown): void {
    const name = path === preferencesPath ? 'preferences.json' : 'preferences-revision.json'
    const temporary = join(
      stateDir,
      `.${name}.${process.pid}.${randomBytes(16).toString('hex')}.tmp`
    )
    let descriptor: number | undefined
    let owned = false
    try {
      descriptor = openSync(temporary, 'wx', 0o600)
      owned = true
      writeFileSync(descriptor, JSON.stringify(value ?? null))
      // Before the rename: an empty file after a power loss is refused on every later start.
      fsyncSync(descriptor)
      closeSync(descriptor)
      descriptor = undefined
      renameSync(temporary, path)
      owned = false
    } catch (error) {
      if (descriptor !== undefined) {
        try {
          closeSync(descriptor)
        } catch {
          /* Preserve the original failure. */
        }
      }
      if (owned) {
        try {
          rmSync(temporary)
        } catch {
          /* Preserve the original failure. */
        }
      }
      throw error
    }
  }

  function versioned(): RevisionState {
    const state = readRevision()
    if (state.versioned) return state
    const active = { ...state, versioned: true }
    replace(revisionPath, active)
    return active
  }

  function rotate(state: RevisionState): RevisionState {
    let revision: string
    do {
      revision = randomUUID()
    } while (revision === state.revision)
    const next = { ...state, revision }
    // Publish the new token before writing preferences: a process crash between
    // the two renames leaves old data but never lets an old token write it.
    replace(revisionPath, next)
    options.afterRevisionPersisted?.()
    return next
  }

  return Object.freeze({
    load(): unknown {
      try {
        return readStrict(preferencesPath)
      } catch {
        return null
      }
    },
    snapshot() {
      return locked(() => {
        const state = versioned()
        return { revision: state.revision, preferences: readPreferences() }
      })
    },
    compareSave(revision: unknown, preferences: unknown) {
      return locked(() => {
        const state = versioned()
        if (typeof revision !== 'string' || !revisionPattern.test(revision))
          throw new Error('desktop_preferences_revision_invalid')
        if (revision !== state.revision) return { updated: false, revision: state.revision }
        const next = rotate(state)
        replace(preferencesPath, preferences)
        options.afterPreferencesPersisted?.()
        return { updated: true, revision: next.revision }
      })
    },
    fence() {
      return locked(() => {
        const state = rotate(versioned())
        return { revision: state.revision, preferences: readPreferences() }
      })
    },
    saveLegacy(preferences: unknown) {
      return locked(() => {
        const state = readRevision()
        if (state.versioned) throw new Error('desktop_preferences_versioned_required')
        rotate(state)
        replace(preferencesPath, preferences)
        options.afterPreferencesPersisted?.()
      })
    },
  })
}
