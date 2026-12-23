import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

import { writeFileAtomicSync } from '../atomic-file'
import { validRoamHandoffAttempt } from './roam-identity-binding'

export type RoamHandoffState =
  | Readonly<{ kind: 'pending' | 'committed'; attempt: string }>
  | Readonly<{ kind: 'cleared' }>

/** No credential, person, host or scope data belongs in this port. */
export interface RoamHandoffFence {
  read(): RoamHandoffState | undefined
  write(state: RoamHandoffState): void
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

function decode(raw: string): RoamHandoffState {
  const state = JSON.parse(raw) as Partial<{ kind: unknown; attempt: unknown }> | null
  if (state?.kind === 'cleared' && Object.keys(state).length === 1) return { kind: 'cleared' }
  if (
    (state?.kind === 'pending' || state?.kind === 'committed') &&
    Object.keys(state).length === 2 &&
    validRoamHandoffAttempt(state.attempt)
  ) {
    return { kind: state.kind, attempt: state.attempt }
  }
  throw new Error('Roam handoff marker unavailable')
}

/** A profile-local, non-secret commit marker for the single OS keychain slot.
 * A missing, replaced, corrupt, unowned or unavailable marker cannot admit a
 * credential. This is not a credential fallback or a native identity proof.
 * The selected host's owner serializes the profile; each file replace is atomic.
 */
export function createRoamHandoffFence(dataDir: string): RoamHandoffFence {
  // Windows needs the existing native owner-ACL qualification first; POSIX
  // mode bits cannot establish private Windows storage.
  if (
    !isAbsolute(dataDir) ||
    (process.platform !== 'darwin' && process.platform !== 'linux') ||
    !process.getuid
  ) {
    throw new Error('Roam handoff directory unavailable')
  }
  const root = realpathSync(dataDir)
  const uid = process.getuid()
  const ownedDirectory = (path: string, forbiddenMode: number): string => {
    const stat = lstatSync(path, { bigint: true })
    if (
      !stat.isDirectory() ||
      Number(stat.uid) !== uid ||
      (Number(stat.mode) & forbiddenMode) !== 0 ||
      realpathSync(path) !== path
    ) {
      throw new Error('Roam handoff directory unavailable')
    }
    return `${stat.dev}:${stat.ino}`
  }
  const rootIdentity = ownedDirectory(root, 0o022)
  const directory = join(root, 'roam-identity')
  try {
    mkdirSync(directory, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') throw error
  }
  const directoryIdentity = ownedDirectory(directory, 0o077)
  const path = join(directory, 'handoff-v1.json')
  const ensureDirectory = () => {
    if (
      ownedDirectory(root, 0o022) !== rootIdentity ||
      ownedDirectory(directory, 0o077) !== directoryIdentity
    ) {
      throw new Error('Roam handoff directory replaced')
    }
  }
  const markerExists = () => {
    ensureDirectory()
    try {
      const stat = lstatSync(path)
      if (
        !stat.isFile() ||
        stat.uid !== uid ||
        (stat.mode & 0o077) !== 0 ||
        stat.nlink !== 1 ||
        stat.size > 256
      ) {
        throw new Error('Roam handoff marker unavailable')
      }
      return true
    } catch (error) {
      if (missing(error)) return false
      throw error
    }
  }
  return {
    read() {
      if (!markerExists()) return undefined
      return decode(readFileSync(path, 'utf8'))
    },
    write(state) {
      markerExists()
      // Reconstruct the marker through its exact schema, rejecting accidental
      // writes of a credential or any unrelated metadata into a file.
      writeFileAtomicSync(path, JSON.stringify(decode(JSON.stringify(state))), 0o600)
    },
  }
}
