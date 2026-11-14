import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { loadDeviceKey } from '../shell/src/device-key'

describe('device key', () => {
  test('is minted once, complete and owner-only, and read back unchanged', () => {
    const directory = mkdtempSync(join(tmpdir(), 'device-key-'))
    try {
      const path = join(directory, 'device.key')
      const first = loadDeviceKey(path)
      expect(first.byteLength).toBe(32)
      if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(loadDeviceKey(path)).toEqual(first)
      expect(readFileSync(path)).toEqual(first)
      // Only the key itself is left: the temporary it was written through is gone.
      expect(readdirSync(directory)).toEqual(['device.key'])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('a short or damaged key is refused rather than used', () => {
    const directory = mkdtempSync(join(tmpdir(), 'device-key-'))
    try {
      const path = join(directory, 'device.key')
      writeFileSync(path, Buffer.alloc(0))
      expect(() => loadDeviceKey(path)).toThrow('DEVICE_KEY_INVALID')
      writeFileSync(path, Buffer.alloc(31, 1))
      expect(() => loadDeviceKey(path)).toThrow('DEVICE_KEY_INVALID')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('the remembered key follows the file: a replaced file is read again', () => {
    const directory = mkdtempSync(join(tmpdir(), 'device-key-'))
    try {
      const path = join(directory, 'device.key')
      const first = loadDeviceKey(path)
      // A caller that scrubs its copy does not scrub the remembered key.
      loadDeviceKey(path).fill(0)
      expect(loadDeviceKey(path)).toEqual(first)
      rmSync(path)
      writeFileSync(path, Buffer.alloc(32, 9))
      expect(loadDeviceKey(path)).toEqual(Buffer.alloc(32, 9))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
