import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

import { writeFileAtomicSync } from '../atomic-file'
import { validRoamHandoffAttempt } from './roam-identity-binding'
import { roamDirectoryPort, type RoamDirectoryPort } from './roam-private-directory'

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
export function createRoamHandoffFence(
  dataDir: string,
  directories: RoamDirectoryPort | undefined = roamDirectoryPort()
): RoamHandoffFence {
  if (!isAbsolute(dataDir) || !directories) throw new Error('Roam handoff directory unavailable')
  const root = realpathSync(dataDir)
  const rootIdentity = directories.identity(root, 'profile')
  const directory = join(root, 'roam-identity')
  let directoryIdentity: string
  try {
    directoryIdentity = directories.create(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') throw error
    directoryIdentity = directories.identity(directory, 'private')
  }
  const path = join(directory, 'handoff-v1.json')
  const ensureDirectory = () => {
    if (
      directories.identity(root, 'profile') !== rootIdentity ||
      directories.identity(directory, 'private') !== directoryIdentity
    ) {
      throw new Error('Roam handoff directory replaced')
    }
  }
  const markerExists = () => {
    ensureDirectory()
    try {
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256) {
        throw new Error('Roam handoff marker unavailable')
      }
      directories.assertPrivateFile(path)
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
