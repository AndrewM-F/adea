import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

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
