import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { slimLinuxCef } from '../shell/scripts/slim-cef'

function bundle(run: (root: string, bin: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'slim-cef-'))
  const bin = join(root, 'Adea', 'bin')
  mkdirSync(join(bin, 'cef/locales'), { recursive: true })
  mkdirSync(join(bin, 'locales'))
  return run(root, bin).finally(() => rmSync(root, { recursive: true, force: true }))
}

test('drops the CEF data files that repeat the ones beside the executables, and the symbols', () =>
  bundle(async (root, bin) => {
    for (const folder of [bin, join(bin, 'cef')]) {
      writeFileSync(join(folder, 'resources.pak'), 'resources')
      writeFileSync(join(folder, 'icudtl.dat'), 'icu')
      writeFileSync(join(folder, 'v8_context_snapshot.bin'), 'v8')
      writeFileSync(join(folder, 'locales/en-US.pak'), 'english')
    }
    writeFileSync(join(bin, 'cef/libcef.so'), 'code+symbols')
    writeFileSync(join(bin, 'cef/libvk_swiftshader.so'), 'gpu')
    symlinkSync('cef/libcef.so', join(bin, 'libcef.so'))

    const freed = await slimLinuxCef(root, (library) => truncateSync(library, 4))

    expect(freed).toEqual({ duplicates: 'resourcesicuv8english'.length, symbols: 8 })
    expect(readFileSync(join(bin, 'libcef.so'), 'utf8')).toBe('code')
    for (const name of [
      'resources.pak',
      'icudtl.dat',
      'v8_context_snapshot.bin',
      'locales/en-US.pak',
    ]) {
      expect(existsSync(join(bin, name))).toBe(true)
      expect(existsSync(join(bin, 'cef', name))).toBe(false)
    }
    expect(existsSync(join(bin, 'cef/libvk_swiftshader.so'))).toBe(true)
  }))

test('keeps a CEF data file that has no identical copy beside the executables', () =>
  bundle(async (root, bin) => {
    writeFileSync(join(bin, 'cef/libcef.so'), 'code')
    writeFileSync(join(bin, 'cef/icudtl.dat'), 'only copy')
    writeFileSync(join(bin, 'resources.pak'), 'one')
    writeFileSync(join(bin, 'cef/resources.pak'), 'two')
    expect(await slimLinuxCef(root, () => {})).toEqual({ duplicates: 0, symbols: 0 })
    expect(readFileSync(join(bin, 'cef/icudtl.dat'), 'utf8')).toBe('only copy')
    expect(readFileSync(join(bin, 'cef/resources.pak'), 'utf8')).toBe('two')
  }))

test('does nothing to a bundle without CEF', () =>
  bundle(async (root) => {
    const refuse = () => {
      throw new Error('nothing to strip')
    }
    expect(await slimLinuxCef(root, refuse)).toEqual({ duplicates: 0, symbols: 0 })
  }))
