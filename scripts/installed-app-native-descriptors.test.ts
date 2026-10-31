import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readInheritedNativeLease, verifyNativeLibrary } from './installed-app-native-descriptors'

const PROFILE = '00000000-0000-4000-8000-000000000000'
const roots: string[] = []
const fds: number[] = []
afterEach(() => {
  for (const fd of fds.splice(0)) closeSync(fd)
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function open(path: string) {
  const fd = openSync(path, 'r')
  fds.push(fd)
  return fd
}

/** A real private lease tree with descriptors held on each entry, as the runner creates it. */
function lease() {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'native-lease-')))
  roots.push(parent)
  chmodSync(parent, 0o700)
  const root = join(parent, `adea-acceptance-${PROFILE}`)
  const cef = join(root, 'cef')
  const lock = join(root, '.native-lease')
  mkdirSync(root, { mode: 0o700 })
  mkdirSync(cef, { mode: 0o700 })
  writeFileSync(lock, '', { mode: 0o600 })
  const fd = { parent: open(parent), root: open(root), cef: open(cef), lock: open(lock) }
  const env = (overrides: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    ADEA_INSTALLED_ACCEPTANCE_PARENT_FD: String(fd.parent),
    ADEA_INSTALLED_ACCEPTANCE_ROOT_FD: String(fd.root),
    ADEA_INSTALLED_ACCEPTANCE_CEF_FD: String(fd.cef),
    ADEA_INSTALLED_ACCEPTANCE_LEASE_FD: String(fd.lock),
    ADEA_INSTALLED_ACCEPTANCE_PARENT: parent,
    ADEA_INSTALLED_ACCEPTANCE_ROOT: root,
    ADEA_INSTALLED_ACCEPTANCE_PROFILE_ID: PROFILE,
    ...overrides,
  })
  return { parent, root, cef, lock, fd, env }
}

test('native descriptor binding rejects missing and invalid inherited handles', () => {
  expect(readInheritedNativeLease({})).toBeNull()
  expect(() => readInheritedNativeLease({ ADEA_INSTALLED_ACCEPTANCE_ROOT_FD: '3' })).toThrow()
  const env = Object.fromEntries(
    [
      ['PARENT_FD', '90'],
      ['ROOT_FD', '91'],
      ['CEF_FD', '92'],
      ['LEASE_FD', '93'],
      ['PARENT', '/tmp'],
      ['ROOT', '/tmp/adea-acceptance-00000000-0000-4000-8000-000000000000'],
      ['PROFILE_ID', '00000000-0000-4000-8000-000000000000'],
    ].map(([key, value]) => [`ADEA_INSTALLED_ACCEPTANCE_${key}`, value])
  )
  expect(() => readInheritedNativeLease(env)).toThrow()
})

test('a held private lease binds to the child descriptors 3 to 6', () => {
  const tree = lease()
  const binding = readInheritedNativeLease(tree.env())
  expect(binding).toEqual({
    descriptors: [tree.fd.parent, tree.fd.root, tree.fd.cef, tree.fd.lock],
    environment: {
      ADEA_INSTALLED_ACCEPTANCE_PARENT: tree.parent,
      ADEA_INSTALLED_ACCEPTANCE_ROOT: tree.root,
      ADEA_INSTALLED_ACCEPTANCE_PROFILE_ID: PROFILE,
      ADEA_INSTALLED_ACCEPTANCE_PARENT_FD: '3',
      ADEA_INSTALLED_ACCEPTANCE_ROOT_FD: '4',
      ADEA_INSTALLED_ACCEPTANCE_CEF_FD: '5',
      ADEA_INSTALLED_ACCEPTANCE_LEASE_FD: '6',
    },
  })
})

test('descriptor numbers must be distinct inherited integers above stdio', () => {
  const tree = lease()
  for (const value of ['', '-4', '4.0', 'x', ' 4']) {
    expect(() =>
      readInheritedNativeLease(tree.env({ ADEA_INSTALLED_ACCEPTANCE_CEF_FD: value }))
    ).toThrow(
      value === '' ? 'incomplete native acceptance lease' : 'invalid native lease descriptor'
    )
  }
  for (const value of ['0', '2', '9007199254740993']) {
    expect(() =>
      readInheritedNativeLease(tree.env({ ADEA_INSTALLED_ACCEPTANCE_CEF_FD: value }))
    ).toThrow('invalid native lease descriptor')
  }
  expect(() =>
    readInheritedNativeLease(tree.env({ ADEA_INSTALLED_ACCEPTANCE_CEF_FD: String(tree.fd.root) }))
  ).toThrow('duplicate native lease descriptors')
})

test('the profile and root must name the canonical leased directory', () => {
  const tree = lease()
  for (const overrides of [
    { ADEA_INSTALLED_ACCEPTANCE_PROFILE_ID: 'not-a-uuid' },
    { ADEA_INSTALLED_ACCEPTANCE_PROFILE_ID: '00000000-0000-0000-8000-000000000000' },
    { ADEA_INSTALLED_ACCEPTANCE_PARENT: `${tree.parent}/.` },
    { ADEA_INSTALLED_ACCEPTANCE_ROOT: join(tree.parent, 'adea-acceptance-other') },
  ]) {
    expect(() => readInheritedNativeLease(tree.env(overrides))).toThrow(
      'invalid native lease path or profile'
    )
  }
  // A parent reached through a symlink resolves elsewhere and is refused.
  const alias = join(realpathSync(tmpdir()), `native-lease-alias-${process.pid}-${Date.now()}`)
  symlinkSync(tree.parent, alias)
  roots.push(alias)
  expect(() =>
    readInheritedNativeLease(
      tree.env({
        ADEA_INSTALLED_ACCEPTANCE_PARENT: alias,
        ADEA_INSTALLED_ACCEPTANCE_ROOT: join(alias, `adea-acceptance-${PROFILE}`),
      })
    )
  ).toThrow('native lease path is not canonical')
  // So is a cef entry that is a symlink to another directory.
  rmSync(tree.cef, { recursive: true })
  const elsewhere = join(tree.parent, 'elsewhere')
  mkdirSync(elsewhere, { mode: 0o700 })
  symlinkSync(elsewhere, tree.cef)
  expect(() => readInheritedNativeLease(tree.env())).toThrow('native lease path is not canonical')
})

test('each held descriptor must be the named entry with its private mode and type', () => {
  const tree = lease()
  // A descriptor for a different directory than the one named.
  expect(() =>
    readInheritedNativeLease(
      tree.env({
        ADEA_INSTALLED_ACCEPTANCE_PARENT_FD: String(tree.fd.cef),
        ADEA_INSTALLED_ACCEPTANCE_CEF_FD: String(tree.fd.parent),
      })
    )
  ).toThrow('native lease descriptor identity mismatch')
  // A directory where the lease file belongs, and a file where a directory belongs.
  expect(() =>
    readInheritedNativeLease(
      tree.env({
        ADEA_INSTALLED_ACCEPTANCE_LEASE_FD: String(tree.fd.cef),
        ADEA_INSTALLED_ACCEPTANCE_CEF_FD: String(tree.fd.lock),
      })
    )
  ).toThrow('native lease descriptor identity mismatch')
  // Modes that are not exactly owner-only.
  for (const [path, mode, restore] of [
    [tree.root, 0o750, 0o700],
    [tree.cef, 0o701, 0o700],
    [tree.lock, 0o644, 0o600],
  ] as const) {
    chmodSync(path, mode)
    expect(() => readInheritedNativeLease(tree.env())).toThrow(
      'native lease descriptor identity mismatch'
    )
    chmodSync(path, restore)
  }
  // A second link to the lease file.
  const second = join(tree.parent, 'second-link')
  linkSync(tree.lock, second)
  expect(() => readInheritedNativeLease(tree.env())).toThrow(
    'native lease descriptor identity mismatch'
  )
  rmSync(second)
  expect(readInheritedNativeLease(tree.env())).not.toBeNull()
})

test('the leased root holds only the lease file and an empty cef directory', () => {
  const tree = lease()
  writeFileSync(join(tree.cef, 'Cookies'), '')
  expect(() => readInheritedNativeLease(tree.env())).toThrow(
    'native lease root contains unexpected data'
  )
  rmSync(join(tree.cef, 'Cookies'))
  writeFileSync(join(tree.root, 'extra'), '')
  expect(() => readInheritedNativeLease(tree.env())).toThrow(
    'native lease root contains unexpected data'
  )
})

test('installed library requires exact bytes and a regular canonical path', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'native-library-')))
  roots.push(root)
  const path = join(root, 'libNativeWrapper.dylib')
  writeFileSync(path, 'reviewed')
  const digest = createHash('sha256').update('reviewed').digest('hex')
  expect(() => verifyNativeLibrary(path, digest)).not.toThrow()
  expect(() => verifyNativeLibrary(path, '0'.repeat(64))).toThrow()
  expect(() => verifyNativeLibrary(path, digest.toUpperCase())).toThrow(
    'invalid native library path or digest'
  )
  const alias = join(root, 'alias')
  symlinkSync(path, alias)
  expect(() => verifyNativeLibrary(alias, digest)).toThrow()
  const second = join(root, 'second')
  linkSync(path, second)
  expect(() => verifyNativeLibrary(path, digest)).toThrow('invalid native library file')
  rmSync(second)
  expect(() => verifyNativeLibrary(root, digest)).toThrow('invalid native library file')
  writeFileSync(path, 'replaced')
  expect(() => verifyNativeLibrary(path, digest)).toThrow()
})
