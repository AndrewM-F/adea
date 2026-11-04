import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'
import { ensureZstd } from './zstd-shim'

const shim = join(import.meta.dir, 'zstd-shim-bin.ts')
const run = (args: string[], input: Uint8Array) =>
  spawnSync(process.execPath, [shim, ...args], { input, maxBuffer: 64 * 1024 * 1024 })

describe('zstd shim for hosts with no zstd binary', () => {
  test('compresses stdin by default and decompresses with -d, so tar --zstd round-trips', () => {
    const original = Buffer.from('release payload '.repeat(5000))
    const packed = run([], original)
    expect(packed.status).toBe(0)
    expect(packed.stdout.length).toBeLessThan(original.length)
    for (const flag of ['-d', '-dq', '--decompress']) {
      const unpacked = run([flag], packed.stdout)
      expect(unpacked.status).toBe(0)
      expect(Buffer.compare(unpacked.stdout, original)).toBe(0)
    }
  })

  test('refuses file arguments so it cannot pass for the real tool', () => {
    const result = run(['-d', 'archive.zst'], new Uint8Array())
    expect(result.status).toBe(2)
    expect(result.stderr.toString()).toContain('only stdin to stdout')
  })
})

describe('ensureZstd', () => {
  test('leaves a host that has zstd alone', () => {
    expect(ensureZstd(() => '/usr/bin/zstd')).toBe('system')
  })

  test('puts a launcher for the shim first on PATH when the host has no zstd', () => {
    const originalSpawn = Bun.spawn
    const originalSpawnSync = Bun.spawnSync
    const path = process.env.PATH
    try {
      expect(ensureZstd(() => null)).toBe('shim')
      const directory = process.env.PATH!.split(delimiter)[0]!
      expect(() => accessSync(join(directory, 'zstd'), constants.X_OK)).not.toThrow()
      // Bun's own spawn reads the environment the process began with, so the shim hands it the live one.
      const found = Bun.spawnSync(['sh', '-c', 'command -v zstd'])
      expect(found.stdout.toString().trim()).toBe(join(directory, 'zstd'))
      const withEnv = Bun.spawnSync(['sh', '-c', 'echo "$ZSTD_SHIM_PROBE"'], {
        env: { ...process.env, ZSTD_SHIM_PROBE: 'kept' },
      })
      expect(withEnv.stdout.toString().trim()).toBe('kept')
      const objectForm = Bun.spawnSync({ cmd: ['sh', '-c', 'command -v zstd'] })
      expect(objectForm.stdout.toString().trim()).toBe(join(directory, 'zstd'))
    } finally {
      Bun.spawn = originalSpawn
      Bun.spawnSync = originalSpawnSync
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
  })
})
