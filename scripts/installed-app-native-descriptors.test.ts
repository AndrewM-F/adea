import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readInheritedNativeLease, verifyNativeLibrary } from './installed-app-native-descriptors'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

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

test('installed library requires exact bytes and a regular canonical path', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'native-library-')))
  roots.push(root)
  const path = join(root, 'libNativeWrapper.dylib')
  writeFileSync(path, 'reviewed')
  const digest = createHash('sha256').update('reviewed').digest('hex')
  expect(() => verifyNativeLibrary(path, digest)).not.toThrow()
  expect(() => verifyNativeLibrary(path, '0'.repeat(64))).toThrow()
  const alias = join(root, 'alias')
  symlinkSync(path, alias)
  expect(() => verifyNativeLibrary(alias, digest)).toThrow()
  writeFileSync(path, 'replaced')
  expect(() => verifyNativeLibrary(path, digest)).toThrow()
})
