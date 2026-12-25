// The staged Core is trusted only when its record, the pinned version and every digest agree:
// the binary and the files that ship beside it (the Windows console host runs with it).
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { stagedCompanionDigests } from '../../../scripts/herdr-core.ts'
import { macho } from '../../../tests/fixtures/macho'
import { machoCodeDigest } from '../../../scripts/macho-code-digest.ts'
import { coreCopy, PINNED_CORE_VERSION, verifyStagedCore } from './binary'
import { CoreError } from './connection'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function stage(platform: 'win32' | 'linux', overrides: { version?: string } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'adea-core-verify-'))
  roots.push(directory)
  const name = platform === 'win32' ? 'herdr-core.exe' : 'herdr-core'
  const files: Record<string, string> = { [name]: 'core', LICENSE: 'license' }
  if (platform === 'win32') {
    files['conpty/conpty.dll'] = 'dll'
    files['conpty/x64/OpenConsole.exe'] = 'console host'
  }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true })
    writeFileSync(join(directory, path), text)
  }
  writeFileSync(
    join(directory, 'herdr-core.json'),
    JSON.stringify({
      version: overrides.version ?? PINNED_CORE_VERSION,
      target: platform === 'win32' ? 'windows-x86_64' : 'linux-x86_64',
      archiveSha256: 'a'.repeat(64),
      binarySha256: sha('core'),
      files: stagedCompanionDigests(directory, name),
    })
  )
  return { directory, name }
}

const refusal = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    return error as CoreError
  }
  throw new Error('expected a refusal')
}

describe('verifyStagedCore', () => {
  test('digests every file beside the binary, by relative path', () => {
    const { directory, name } = stage('win32')
    expect(stagedCompanionDigests(directory, name)).toEqual({
      LICENSE: sha('license'),
      'conpty/conpty.dll': sha('dll'),
      'conpty/x64/OpenConsole.exe': sha('console host'),
    })
  })

  test('accepts an intact stage on each platform and nothing when nothing is staged', () => {
    for (const platform of ['win32', 'linux'] as const) {
      const { directory, name } = stage(platform)
      expect(verifyStagedCore(directory, platform)).toBe(join(directory, name))
    }
    const empty = mkdtempSync(join(tmpdir(), 'adea-core-empty-'))
    roots.push(empty)
    expect(verifyStagedCore(empty, 'linux')).toBeUndefined()
  })

  test('refuses a changed console host file, a missing one, and a changed binary', () => {
    const changed = stage('win32')
    writeFileSync(join(changed.directory, 'conpty', 'x64', 'OpenConsole.exe'), 'swapped')
    expect(refusal(() => verifyStagedCore(changed.directory, 'win32')).message).toContain(
      'conpty/x64/OpenConsole.exe'
    )

    const missing = stage('win32')
    rmSync(join(missing.directory, 'conpty', 'conpty.dll'))
    expect(refusal(() => verifyStagedCore(missing.directory, 'win32')).message).toContain(
      'conpty/conpty.dll'
    )

    const binary = stage('linux')
    writeFileSync(join(binary.directory, binary.name), 'swapped')
    expect(refusal(() => verifyStagedCore(binary.directory, 'linux')).message).toContain(
      'binary does not match'
    )
  })

  test('an unchanged stage is hashed once; a binary changed behind its old times is hashed again', () => {
    const { directory, name } = stage('win32')
    const binary = join(directory, name)
    expect(verifyStagedCore(directory, 'win32')).toBe(binary)
    const read = spyOn(fs, 'readFileSync')
    let hashedReads = 0
    try {
      for (let index = 0; index < 3; index += 1)
        expect(verifyStagedCore(directory, 'win32')).toBe(binary)
      // Only the small record is read again; the binary and its companions are not re-hashed.
      hashedReads = read.mock.calls.filter(([path]) => !String(path).endsWith('.json')).length
    } finally {
      read.mockRestore()
    }
    expect(hashedReads).toBe(0)
    // Same length, modification time put back: the change still shows in ctime.
    const { atime, mtime } = statSync(binary)
    writeFileSync(binary, 'eroc')
    utimesSync(binary, atime, mtime)
    expect(refusal(() => verifyStagedCore(directory, 'win32')).message).toContain(
      'binary does not match'
    )
  })

  test('refuses another version and an unreadable record', () => {
    const other = stage('linux', { version: '0.0.1' })
    expect(refusal(() => verifyStagedCore(other.directory, 'linux')).message).toContain('pins')
    const broken = stage('linux')
    writeFileSync(join(broken.directory, 'herdr-core.json'), '{')
    expect(refusal(() => verifyStagedCore(broken.directory, 'linux')).message).toContain(
      'unreadable'
    )
    const old = stage('linux')
    writeFileSync(
      join(old.directory, 'herdr-core.json'),
      JSON.stringify({
        version: PINNED_CORE_VERSION,
        target: 'linux-x86_64',
        binarySha256: sha('core'),
      })
    )
    expect(refusal(() => verifyStagedCore(old.directory, 'linux')).message).toContain('restage')
  })

  test('on macOS the shipped copy may be signed again, but only its signature may differ', () => {
    const staged = macho({})
    const directory = mkdtempSync(join(tmpdir(), 'adea-core-macho-'))
    roots.push(directory)
    const record = {
      version: PINNED_CORE_VERSION,
      target: 'macos-aarch64',
      archiveSha256: 'a'.repeat(64),
      binarySha256: createHash('sha256').update(staged).digest('hex'),
      machoCodeSha256: machoCodeDigest(staged),
      files: {},
    }
    writeFileSync(join(directory, 'herdr-core.json'), JSON.stringify(record))
    // As packaged: the same code with a new signature.
    writeFileSync(join(directory, 'herdr-core'), macho({ signature: Buffer.alloc(900, 3) }))
    expect(verifyStagedCore(directory, 'darwin')).toBe(join(directory, 'herdr-core'))
    // The leniency is macOS-only, and never for different code.
    expect(refusal(() => verifyStagedCore(directory, 'linux')).message).toContain('staged digest')
    writeFileSync(
      join(directory, 'herdr-core'),
      macho({ code: 'evil bytes', signature: Buffer.alloc(900, 3) })
    )
    expect(refusal(() => verifyStagedCore(directory, 'darwin')).message).toContain('staged digest')
    // A record from before the code digest existed keeps the strict check.
    writeFileSync(
      join(directory, 'herdr-core.json'),
      JSON.stringify({ ...record, machoCodeSha256: undefined })
    )
    writeFileSync(join(directory, 'herdr-core'), macho({ signature: Buffer.alloc(900, 3) }))
    expect(refusal(() => verifyStagedCore(directory, 'darwin')).message).toContain('staged digest')
  })
})

function copyRoot() {
  const path = mkdtempSync(join(tmpdir(), 'adea-core-copy-'))
  roots.push(path)
  return path
}

describe('coreCopy (adea#521)', () => {
  test('runs the whole stage from outside the build folder, copied once', () => {
    const { directory, name } = stage('win32')
    const copies = copyRoot()
    const copy = coreCopy(join(directory, name), copies, 'win32')
    expect(copy.startsWith(copies)).toBe(true)
    const made = statSync(copy).ino
    // The build folder is replaced while the copy runs.
    rmSync(directory, { recursive: true })
    expect(verifyStagedCore(dirname(copy), 'win32')).toBe(copy)
    const again = stage('win32')
    expect(coreCopy(join(again.directory, name), copies, 'win32')).toBe(copy)
    expect(statSync(copy).ino).toBe(made)
  })

  test('replaces a damaged copy and removes the one of another build', () => {
    const { directory, name } = stage('win32')
    const copies = copyRoot()
    const copy = coreCopy(join(directory, name), copies, 'win32')
    writeFileSync(copy, 'swapped')
    mkdirSync(join(copies, 'older'))
    expect(coreCopy(join(directory, name), copies, 'win32')).toBe(copy)
    expect(fs.readFileSync(copy, 'utf8')).toBe('core')
    expect(fs.readdirSync(copies)).toHaveLength(1)
  })
})
