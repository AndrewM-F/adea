// Acceptance runner only: verify inherited directory descriptors before
// forwarding them to a child. The native wrapper rechecks and the actual
// installed-app admission registry remains closed.
import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  type Stats,
} from 'node:fs'
import { join, resolve } from 'node:path'

const KEYS = [
  'ADEA_INSTALLED_ACCEPTANCE_PARENT_FD',
  'ADEA_INSTALLED_ACCEPTANCE_ROOT_FD',
  'ADEA_INSTALLED_ACCEPTANCE_CEF_FD',
  'ADEA_INSTALLED_ACCEPTANCE_LEASE_FD',
] as const
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export type NativeDescriptorBinding = Readonly<{
  descriptors: readonly [number, number, number, number]
  environment: Readonly<Record<string, string>>
}>

function same(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino
}

function ownedMode(stats: Stats, mode: number) {
  return (
    typeof process.getuid === 'function' &&
    stats.uid === process.getuid() &&
    (stats.mode & 0o7777) === mode
  )
}

function compare(fd: number, path: string, mode: number, directory: boolean) {
  const held = fstatSync(fd)
  const named = lstatSync(path)
  if (
    !same(held, named) ||
    !ownedMode(held, mode) ||
    !ownedMode(named, mode) ||
    (directory
      ? !held.isDirectory() || !named.isDirectory()
      : !held.isFile() || !named.isFile() || held.nlink !== 1)
  )
    throw new Error('native lease descriptor identity mismatch')
}

/** An absent binding is not acceptance evidence. A partial or invalid one throws. */
export function readInheritedNativeLease(env: NodeJS.ProcessEnv): NativeDescriptorBinding | null {
  const names = [
    ...KEYS,
    'ADEA_INSTALLED_ACCEPTANCE_PARENT',
    'ADEA_INSTALLED_ACCEPTANCE_ROOT',
    'ADEA_INSTALLED_ACCEPTANCE_PROFILE_ID',
  ]
  if (names.every((key) => env[key] === undefined)) return null
  if (names.some((key) => !env[key])) throw new Error('incomplete native acceptance lease')
  const descriptors = KEYS.map((key) => {
    const raw = env[key]!
    if (!/^[0-9]+$/.test(raw)) throw new Error('invalid native lease descriptor')
    const value = Number(raw)
    if (!Number.isSafeInteger(value) || value < 3)
      throw new Error('invalid native lease descriptor')
    return value
  }) as [number, number, number, number]
  if (new Set(descriptors).size !== 4) throw new Error('duplicate native lease descriptors')
  const [parentFd, rootFd, cefFd, lockFd] = descriptors
  const parent = env.ADEA_INSTALLED_ACCEPTANCE_PARENT!
  const root = env.ADEA_INSTALLED_ACCEPTANCE_ROOT!
  const profile = env.ADEA_INSTALLED_ACCEPTANCE_PROFILE_ID!
  if (
    !UUID.test(profile) ||
    parent !== resolve(parent) ||
    root !== join(parent, `adea-acceptance-${profile}`)
  )
    throw new Error('invalid native lease path or profile')
  if (
    realpathSync(parent) !== parent ||
    realpathSync(root) !== root ||
    realpathSync(join(root, 'cef')) !== join(root, 'cef')
  )
    throw new Error('native lease path is not canonical')
  compare(parentFd, parent, 0o700, true)
  compare(rootFd, root, 0o700, true)
  compare(cefFd, join(root, 'cef'), 0o700, true)
  compare(lockFd, join(root, '.native-lease'), 0o600, false)
  const entries = readdirSync(root).toSorted()
  if (
    entries.length !== 2 ||
    entries[0] !== '.native-lease' ||
    entries[1] !== 'cef' ||
    readdirSync(join(root, 'cef')).length !== 0
  )
    throw new Error('native lease root contains unexpected data')
  return {
    descriptors,
    environment: {
      ADEA_INSTALLED_ACCEPTANCE_PARENT: parent,
      ADEA_INSTALLED_ACCEPTANCE_ROOT: root,
      ADEA_INSTALLED_ACCEPTANCE_PROFILE_ID: profile,
      ADEA_INSTALLED_ACCEPTANCE_PARENT_FD: '3',
      ADEA_INSTALLED_ACCEPTANCE_ROOT_FD: '4',
      ADEA_INSTALLED_ACCEPTANCE_CEF_FD: '5',
      ADEA_INSTALLED_ACCEPTANCE_LEASE_FD: '6',
    },
  }
}

/** Compare the installed library to the separately supplied build receipt.
 * This checks bytes, not the provenance of the receipt or the loaded image.
 */
export function verifyNativeLibrary(path: string, expectedSha256: string): void {
  if (!/^[0-9a-f]{64}$/.test(expectedSha256) || realpathSync(path) !== path)
    throw new Error('invalid native library path or digest')
  const before = lstatSync(path)
  if (!before.isFile() || before.nlink !== 1) throw new Error('invalid native library file')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const held = fstatSync(fd)
    if (!held.isFile() || !same(before, held)) throw new Error('native library identity mismatch')
    const digest = createHash('sha256').update(readFileSync(fd)).digest('hex')
    const after = lstatSync(path)
    if (!same(held, after) || !after.isFile() || digest !== expectedSha256)
      throw new Error('native library bytes or identity mismatch')
  } finally {
    closeSync(fd)
  }
}
