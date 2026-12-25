// One private-storage rule for every Roam folder this shell owns. POSIX proves it with the owner
// and mode bits; Windows, where mode bits mean nothing, proves it with the owner and access list.
import { lstatSync, mkdirSync, realpathSync, rmdirSync } from 'node:fs'
import { isAbsolute } from 'node:path'

import { windowsOwnerAcl, type WindowsOwnerAcl } from '../windows-owner-acl'

/** `private`: nobody else may read it. `profile`: nobody else may change it. */
type RoamDirectoryAccess = 'private' | 'profile'

export type RoamDirectoryPort = Readonly<{
  /** The folder's stable identity. Throws unless it is real, canonical and held to `access`. */
  identity(path: string, access: RoamDirectoryAccess): string
  /** Makes one new private folder. Throws if anything is already there. */
  create(path: string): string
  /** Throws unless the regular file, in an already proved private folder, is this user's alone. */
  assertPrivateFile(path: string): void
}>

// Whoever can act as these accounts already controls every file on the machine.
const WINDOWS_SYSTEM_OWNERS = new Set(['S-1-5-18', 'S-1-5-32-544'])

const refuse = () => new Error('Roam directory is not privately owned')

/** The path's identity and the time its metadata, access list included, last changed. */
function realPath(path: string, kind: 'directory' | 'file') {
  const stat = lstatSync(path, { bigint: true })
  const expected = kind === 'directory' ? stat.isDirectory() : stat.isFile()
  if (!isAbsolute(path) || !expected || realpathSync(path) !== path) throw refuse()
  return { stat, identity: `${stat.dev}:${stat.ino}` }
}

function createPosixPort(uid: number): RoamDirectoryPort {
  const identity = (path: string, access: RoamDirectoryAccess) => {
    const found = realPath(path, 'directory')
    const forbidden = access === 'private' ? 0o077 : 0o022
    if (Number(found.stat.uid) !== uid || (Number(found.stat.mode) & forbidden) !== 0)
      throw refuse()
    return found.identity
  }
  return {
    identity,
    create(path) {
      mkdirSync(path, { mode: 0o700 })
      return identity(path, 'private')
    },
    assertPrivateFile(path) {
      const { stat } = realPath(path, 'file')
      if (Number(stat.uid) !== uid || (Number(stat.mode) & 0o077) !== 0) throw refuse()
    },
  }
}

/** The Windows proof. Both kinds of access need the same list: this user, SYSTEM, Administrators. */
export function createWindowsRoamDirectoryPort(
  acl: WindowsOwnerAcl = windowsOwnerAcl()
): RoamDirectoryPort {
  // Reading a list starts a process, and a selected host is re-proved on every request. NTFS moves
  // the change time whenever an access list changes, so an unchanged one needs no re-read.
  const proved = new Map<string, string>()
  // Only the accounts a private list names can give a folder a new owner, so one proof per folder is
  // enough. It is the slow one: it starts PowerShell.
  const owned = new Set<string>()
  const prove = (path: string, kind: 'directory' | 'file') => {
    const before = realPath(path, kind)
    const version = `${before.identity}:${before.stat.ctimeNs}`
    if (proved.get(path) === version) return before.identity
    proved.delete(path)
    acl.assert(path, kind)
    // A file needs no owner check: only those accounts can put one in its private folder.
    if (kind === 'directory' && !owned.has(before.identity)) {
      const owner = acl.owner(path)
      if (owner !== acl.userSid() && !WINDOWS_SYSTEM_OWNERS.has(owner)) throw refuse()
      owned.add(before.identity)
    }
    const after = realPath(path, kind)
    if (after.identity !== before.identity) throw refuse()
    if (after.stat.ctimeNs === before.stat.ctimeNs) proved.set(path, version)
    return before.identity
  }
  return {
    identity: (path) => prove(path, 'directory'),
    create(path) {
      mkdirSync(path)
      try {
        acl.restrict(path, 'directory')
        return prove(path, 'directory')
      } catch (error) {
        try {
          rmdirSync(path)
        } catch {
          // Keep the first error, and anything written here meanwhile.
        }
        throw error
      }
    },
    assertPrivateFile: (path) => void prove(path, 'file'),
  }
}

let shared: RoamDirectoryPort | undefined

/** This system's private-folder check, or undefined where none is established. */
export function roamDirectoryPort(): RoamDirectoryPort | undefined {
  if (process.platform === 'win32') return (shared ??= createWindowsRoamDirectoryPort())
  if ((process.platform !== 'linux' && process.platform !== 'darwin') || !process.getuid)
    return undefined
  return (shared ??= createPosixPort(process.getuid()))
}
