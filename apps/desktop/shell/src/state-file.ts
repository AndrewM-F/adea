// The small JSON state files a store reads once and then replaces whole. A store that starts empty
// because its file could not be used must not write that emptiness over what the file holds, so
// what may happen to the file is decided here, by why it could not be used.
import { readdirSync, readFileSync, renameSync } from 'node:fs'
import { basename, dirname } from 'node:path'

import { DevAuthorityError } from './dev-runtime/authority'
import { writeFileDurably } from './durable-file'

export type StateFile = Readonly<{
  /** The saved object, or undefined when there is no file or none this build can use. */
  value: Readonly<Record<string, unknown>> | undefined
  /** Why every write is refused: the file is a newer build's, or could not be read at all. */
  refusal: DevAuthorityError | undefined
  /** The store could not decode `value`: the next write keeps the file aside first. */
  markDamaged(): void
  /** Whether this file, or one kept aside for it, holds records the store does not have. */
  lostRecords(): boolean
  /** Replaces the file; one still damaged is renamed to `<file>.corrupt-<time>` first. */
  write(data: string): void
}>

/** `versionKey` names the field that holds the file's version, `newest` the last one known here. */
export function openStateFile(
  path: string,
  input: Readonly<{ label: string; versionKey: string; newest: number }>
): StateFile {
  let value: Record<string, unknown> | undefined
  let damaged = false
  let refusal: DevAuthorityError | undefined
  let raw: string | undefined
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EISDIR') damaged = true
    else if (code !== 'ENOENT')
      refusal = new DevAuthorityError('unavailable', `${input.label} could not be read (${code})`)
  }
  if (raw !== undefined) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))
        value = parsed as Record<string, unknown>
    } catch {
      // Damaged, as below.
    }
    const version = value?.[input.versionKey]
    if (value === undefined) {
      damaged = true
      try {
        // Kept aside at once: another reader of this file may be about to write it.
        renameSync(path, `${path}.corrupt-${Date.now()}`)
        damaged = false
      } catch {
        // The next write tries again before it replaces the file.
      }
    } else if (typeof version === 'number' && version > input.newest) {
      value = undefined
      refusal = new DevAuthorityError(
        'unsupported_version',
        `${input.label} was saved by a newer version of Adea. Update Adea to change it.`
      )
    }
  }

  return {
    value,
    refusal,
    markDamaged: () => {
      damaged = true
    },
    lostRecords() {
      if (damaged || refusal) return true
      try {
        const prefix = `${basename(path)}.corrupt-`
        return readdirSync(dirname(path)).some((name) => name.startsWith(prefix))
      } catch {
        return false
      }
    },
    write(data) {
      if (refusal) throw refusal
      if (damaged) {
        renameSync(path, `${path}.corrupt-${Date.now()}`)
        damaged = false
      }
      writeFileDurably(path, data)
    },
  }
}

/**
 * Parse a JSON state file. Absent, it is `fallback`. Unreadable or malformed,
 * it is also `fallback`, but no longer silently: the failure is logged by file
 * name and error class only (never contents), and a malformed file is moved
 * aside as `<name>.corrupt-<time>` so the next write cannot destroy what a
 * person could still recover.
 */
export function readStateFile(path: string, fallback: unknown): unknown {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      console.warn(
        `[desktop-state] cannot read ${basename(path)}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`
      )
    return fallback
  }
  try {
    return JSON.parse(text)
  } catch {
    const aside = `${path}.corrupt-${Date.now()}`
    try {
      renameSync(path, aside)
      console.warn(`[desktop-state] ${basename(path)} is malformed; moved to ${basename(aside)}`)
    } catch {
      console.warn(`[desktop-state] ${basename(path)} is malformed`)
    }
    return fallback
  }
}
