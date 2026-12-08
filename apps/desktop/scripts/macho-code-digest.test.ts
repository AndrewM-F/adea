// The code digest ignores the code signature and nothing else, so a binary signed again after
// staging still matches the record while any changed byte of code does not.
import { describe, expect, test } from 'bun:test'

import { macho } from '../tests/fixtures/macho'
import { machoCodeDigest } from './macho-code-digest.mjs'

const intel = (signature?: Buffer) => {
  const binary = macho(signature ? { signature } : {})
  binary.writeUInt32LE(0x01000007, 4)
  return binary
}

describe('machoCodeDigest', () => {
  test('is the same for an unsigned binary and the same code signed, even with a bigger signature', () => {
    const unsigned = machoCodeDigest(macho({}))
    expect(unsigned).toMatch(/^[0-9a-f]{64}$/)
    expect(machoCodeDigest(macho({ signature: Buffer.alloc(300, 1) }))).toBe(unsigned)
    expect(machoCodeDigest(macho({ signature: Buffer.alloc(1200, 2) }))).toBe(unsigned)
    expect(machoCodeDigest(macho({ unsignedPadding: 6 }))).toBe(unsigned)
  })

  test('requires the requested CPU type on Intel and Apple Silicon', () => {
    expect(machoCodeDigest(intel(), 'x64')).toMatch(/^[0-9a-f]{64}$/)
    expect(machoCodeDigest(intel(Buffer.alloc(300, 1)), 'x64')).toBe(
      machoCodeDigest(intel(), 'x64')
    )
    expect(machoCodeDigest(intel(), 'arm64')).toBeUndefined()
    expect(machoCodeDigest(macho({}), 'x64')).toBeUndefined()
    expect(machoCodeDigest(macho({}), 'arm64')).toBeDefined()
  })

  test('changes with any byte of code or of the tables', () => {
    const signed = macho({ signature: Buffer.alloc(300, 1) })
    const reference = machoCodeDigest(signed)
    expect(
      machoCodeDigest(macho({ code: 'code byteZ', signature: Buffer.alloc(300, 1) }))
    ).not.toBe(reference)
    const tampered = Buffer.from(signed)
    tampered[4096 + 64 + 3] = 9
    expect(machoCodeDigest(tampered)).not.toBe(reference)
  })

  test('declines anything that is not a thin 64-bit Mach-O of the usual shape', () => {
    expect(
      machoCodeDigest(Buffer.from('not a mach-o at all, just text of some length'))
    ).toBeUndefined()
    expect(machoCodeDigest(Buffer.alloc(8))).toBeUndefined()
    const truncated = macho({ signature: Buffer.alloc(300, 1) }).subarray(0, 100)
    expect(machoCodeDigest(truncated)).toBeUndefined()
    const fat = Buffer.from(macho({}))
    fat.writeUInt32LE(0xbebafeca, 0)
    expect(machoCodeDigest(fat)).toBeUndefined()
    const badSignatureOffset = Buffer.from(macho({ signature: Buffer.alloc(300, 1) }))
    badSignatureOffset.writeUInt32LE(0xfffffff0, 32 + 144 + 8)
    expect(machoCodeDigest(badSignatureOffset)).toBeUndefined()
  })
})
