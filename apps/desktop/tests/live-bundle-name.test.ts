import { describe, expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nameLiveBundle } from '../shell/scripts/live-bundle-name'

function build(dir: string, marker: string) {
  const contents = join(dir, 'Adea (Dev)-dev.app', 'Contents')
  mkdirSync(contents, { recursive: true })
  writeFileSync(join(contents, 'marker'), marker)
}

describe('nameLiveBundle', () => {
  test('moves the channel bundle to Adea (Dev).app and links the channel path to it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'live-bundle-'))
    build(dir, 'first')
    expect(nameLiveBundle(dir, 'Adea (Dev)')).toBe(join(dir, 'Adea (Dev).app'))
    expect(readFileSync(join(dir, 'Adea (Dev).app', 'Contents', 'marker'), 'utf8')).toBe('first')
    expect(lstatSync(join(dir, 'Adea (Dev)-dev.app')).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(dir, 'Adea (Dev)-dev.app'))).toBe('Adea (Dev).app')
    expect(readFileSync(join(dir, 'Adea (Dev)-dev.app', 'Contents', 'marker'), 'utf8')).toBe(
      'first'
    )
    rmSync(dir, { recursive: true, force: true })
  })

  test('a rebuild that replaced the link replaces the old bundle', () => {
    const dir = mkdtempSync(join(tmpdir(), 'live-bundle-'))
    build(dir, 'first')
    nameLiveBundle(dir, 'Adea (Dev)')
    rmSync(join(dir, 'Adea (Dev)-dev.app'))
    build(dir, 'second')
    nameLiveBundle(dir, 'Adea (Dev)')
    expect(readFileSync(join(dir, 'Adea (Dev).app', 'Contents', 'marker'), 'utf8')).toBe('second')
    expect(lstatSync(join(dir, 'Adea (Dev)-dev.app')).isSymbolicLink()).toBe(true)
    rmSync(dir, { recursive: true, force: true })
  })

  test('a rebuild that wrote through the link keeps it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'live-bundle-'))
    build(dir, 'first')
    nameLiveBundle(dir, 'Adea (Dev)')
    build(dir, 'second')
    expect(nameLiveBundle(dir, 'Adea (Dev)')).toBe(join(dir, 'Adea (Dev).app'))
    expect(readFileSync(join(dir, 'Adea (Dev).app', 'Contents', 'marker'), 'utf8')).toBe('second')
    rmSync(dir, { recursive: true, force: true })
  })

  test('no bundle, nothing to do', () => {
    const dir = mkdtempSync(join(tmpdir(), 'live-bundle-'))
    expect(nameLiveBundle(dir, 'Adea (Dev)')).toBeUndefined()
    expect(existsSync(join(dir, 'Adea (Dev).app'))).toBe(false)
    rmSync(dir, { recursive: true, force: true })
  })
})
