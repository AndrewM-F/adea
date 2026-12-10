// A digest of a Mach-O executable's code that does not change when the file is (re)signed.
//
// macOS needs the binary signed, and the app build signs every nested executable again (with its
// own entitlements and the hardened runtime) after Herdr Core was staged, so the file's own sha256
// differs between the staged copy and the shipped one. This digest covers everything but the code
// signature: the signature blob, the load command that points to it, and the __LINKEDIT sizes that
// grow with it are left out, and trailing zero padding is ignored. Anything else that differs, a
// byte of code or data, changes it.
import { createHash } from 'node:crypto'

const MH_MAGIC_64 = 0xfeedfacf
const LC_SEGMENT_64 = 0x19
const LC_CODE_SIGNATURE = 0x1d
const HEADER_SIZE = 32
const CPU_TYPE_ARM64 = 0x0100000c
const CPU_TYPE_X86_64 = 0x01000007
const SIGNATURE_COMMAND_SIZE = 16

/**
 * The sha256 (hex) of a thin little-endian 64-bit Mach-O with its code signature left out, or
 * undefined for any other file (universal, 32-bit, not Mach-O, or malformed).
 */
export function machoCodeDigest(
  bytes: Uint8Array,
  expectedArch?: 'arm64' | 'x64'
): string | undefined {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (file.length < HEADER_SIZE || file.readUInt32LE(0) !== MH_MAGIC_64) return undefined
  if (expectedArch !== undefined) {
    const expected =
      expectedArch === 'arm64'
        ? CPU_TYPE_ARM64
        : expectedArch === 'x64'
          ? CPU_TYPE_X86_64
          : undefined
    if (expected === undefined || file.readUInt32LE(4) !== expected) return undefined
  }
  const commandCount = file.readUInt32LE(16)
  const commandsSize = file.readUInt32LE(20)
  if (HEADER_SIZE + commandsSize > file.length) return undefined

  let signature: { offset: number; dataOffset: number } | undefined
  const linkedit: number[] = []
  let offset = HEADER_SIZE
  for (let index = 0; index < commandCount; index += 1) {
    if (offset + 8 > HEADER_SIZE + commandsSize) return undefined
    const command = file.readUInt32LE(offset)
    const size = file.readUInt32LE(offset + 4)
    if (size < 8 || offset + size > HEADER_SIZE + commandsSize) return undefined
    if (command === LC_CODE_SIGNATURE) {
      // Only the usual shape: one signature command, last in the table.
      if (signature || size !== SIGNATURE_COMMAND_SIZE || index !== commandCount - 1)
        return undefined
      signature = { offset, dataOffset: file.readUInt32LE(offset + 8) }
    } else if (
      command === LC_SEGMENT_64 &&
      size >= 56 &&
      file.toString('latin1', offset + 8, offset + 24).replace(/\0+$/, '') === '__LINKEDIT'
    ) {
      linkedit.push(offset)
    }
    offset += size
  }
  if (offset !== HEADER_SIZE + commandsSize) return undefined

  const end = signature ? signature.dataOffset : file.length
  if (end > file.length || end < HEADER_SIZE + commandsSize) return undefined
  const code = Buffer.from(file.subarray(0, end))
  if (signature) {
    code.writeUInt32LE(commandCount - 1, 16)
    code.writeUInt32LE(commandsSize - SIGNATURE_COMMAND_SIZE, 20)
    code.fill(0, signature.offset, signature.offset + SIGNATURE_COMMAND_SIZE)
  }
  for (const segment of linkedit) code.fill(0, segment + 32, segment + 40) // vmsize
  for (const segment of linkedit) code.fill(0, segment + 48, segment + 56) // filesize
  let length = code.length
  while (length > 0 && code[length - 1] === 0) length -= 1
  return createHash('sha256').update(code.subarray(0, length)).digest('hex')
}
