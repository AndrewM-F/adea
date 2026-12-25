// The private-folder proof behind every Roam folder. Windows access lists are simulated so its rule
// runs on every platform; the last test reads real ones and runs only on Windows.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRoamHandoffFence } from '../shell/src/pi-device/roam-identity-fence'
import {
  createWindowsRoamDirectoryPort,
  roamDirectoryPort,
} from '../shell/src/pi-device/roam-private-directory'
import { OwnerOnlyAclError, windowsOwnerAcl } from '../shell/src/windows-owner-acl'

const windows = process.platform === 'win32'
const USER = 'S-1-5-21-1-2-3-1001'
const roots: string[] = []
function scratch() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'roam-private-')))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** An access list that is open to others at `open`, owned by someone else at `foreign`. */
function simulated() {
  const open = new Set<string>()
  const foreign = new Set<string>()
  const reads: string[] = []
  const restricted: string[] = []
  const owners: string[] = []
  const acl = {
    userSid: () => USER,
    read: () => '',
    owner(path: string) {
      owners.push(path)
      return foreign.has(path) ? 'S-1-5-21-1-2-3-1002' : USER
    },
    restrict(path: string) {
      restricted.push(path)
      open.delete(path)
    },
    assert(path: string) {
      reads.push(path)
      if (open.has(path)) throw new OwnerOnlyAclError(`${path} is open`, ['Users'])
    },
    ensureDirectory() {
      throw new Error('unused')
    },
  }
  const directories = createWindowsRoamDirectoryPort(acl)
  return { open, foreign, reads, restricted, owners, directories }
}

describe('Windows access lists', () => {
  test('a folder open to others, or owned by someone else, is refused for either use', () => {
    const f = simulated()
    const root = scratch()
    f.open.add(root)
    for (const access of ['private', 'profile'] as const)
      expect(() => f.directories.identity(root, access)).toThrow(OwnerOnlyAclError)
    f.open.delete(root)
    f.foreign.add(root)
    expect(() => f.directories.identity(root, 'private')).toThrow('not privately owned')
    f.foreign.delete(root)
    expect(f.directories.identity(root, 'private')).toBe(f.directories.identity(root, 'profile'))
  })

  test('an unchanged folder is read once, and a changed one is read again', async () => {
    const f = simulated()
    const root = scratch()
    f.directories.identity(root, 'private')
    f.directories.identity(root, 'private')
    expect(f.reads).toEqual([root])
    await Bun.sleep(20)
    // Any metadata change moves the change time, as an access-list change does on NTFS.
    writeFileSync(join(root, 'entry'), '')
    f.directories.identity(root, 'private')
    expect(f.reads).toEqual([root, root])
    expect(f.owners).toEqual([root])
    await Bun.sleep(20)
    writeFileSync(join(root, 'another'), '')
    f.open.add(root)
    expect(() => f.directories.identity(root, 'private')).toThrow(OwnerOnlyAclError)
    expect(() => f.directories.identity(root, 'private')).toThrow(OwnerOnlyAclError)
  })

  test('a new folder gets its own list, and one that is already there is never taken over', () => {
    const f = simulated()
    const path = join(scratch(), 'roam')
    f.directories.create(path)
    expect(f.restricted).toEqual([path])
    expect(() => f.directories.create(path)).toThrow('EEXIST')
    expect(f.restricted).toEqual([path])
  })

  test('a folder that cannot be made private is removed again', () => {
    const f = simulated()
    const path = join(scratch(), 'roam')
    f.foreign.add(path)
    expect(() => f.directories.create(path)).toThrow('not privately owned')
    expect(existsSync(path)).toBe(false)
  })

  test('the sign-in marker refuses an open file and a reopened folder', () => {
    const f = simulated()
    const root = scratch()
    const fence = createRoamHandoffFence(root, f.directories)
    fence.write({ kind: 'cleared' })
    expect(fence.read()).toEqual({ kind: 'cleared' })
    const marker = join(root, 'roam-identity', 'handoff-v1.json')
    rmSync(marker)
    writeFileSync(marker, '{"kind":"cleared"}')
    f.open.add(marker)
    expect(() => fence.read()).toThrow(OwnerOnlyAclError)
    const reopened = simulated()
    reopened.open.add(root)
    expect(() => createRoamHandoffFence(root, reopened.directories)).toThrow(OwnerOnlyAclError)
  })
})

test.skipIf(windows)('POSIX proves the owner and mode bits, and never follows a link', () => {
  const directories = roamDirectoryPort()!
  const root = scratch()
  const path = join(root, 'roam')
  directories.create(path)
  chmodSync(path, 0o755)
  expect(() => directories.identity(path, 'private')).toThrow('not privately owned')
  expect(directories.identity(path, 'profile')).toBeString()
  chmodSync(path, 0o775)
  expect(() => directories.identity(path, 'profile')).toThrow('not privately owned')
  symlinkSync(root, join(root, 'link'), 'dir')
  expect(() => directories.identity(join(root, 'link'), 'profile')).toThrow('not privately owned')
})

test.skipIf(!windows)(
  'real Windows folders are private, and an opened one is noticed',
  () => {
    const directories = createWindowsRoamDirectoryPort()
    const path = join(scratch(), 'roam')
    const identity = directories.create(path)
    expect(windowsOwnerAcl().read(path)).toMatch(/D:P/)
    expect(directories.identity(path, 'private')).toBe(identity)
    mkdirSync(join(path, 'child'))
    expect(directories.identity(join(path, 'child'), 'private')).toBeString()
    // Everyone, read only: enough to read a credential.
    const opened = Bun.spawnSync(['icacls', path, '/grant', '*S-1-1-0:(R)', '/Q'])
    expect(opened.exitCode).toBe(0)
    expect(() => directories.identity(path, 'private')).toThrow(OwnerOnlyAclError)
  },
  60_000
)
