// A minimal thin 64-bit Mach-O for tests of the signature-independent code digest.
const MAGIC = 0xfeedfacf

/**
 * A minimal thin 64-bit Mach-O: header, a __TEXT-ish segment, a __LINKEDIT segment and, when
 * `signature` is given, an LC_CODE_SIGNATURE command last in the table with that blob at the end.
 */
export function macho(options: {
  code?: string
  signature?: Buffer | null
  unsignedPadding?: number
}) {
  const code = Buffer.from(options.code ?? 'code bytes')
  const signature = options.signature ?? null
  const commandCount = signature ? 3 : 2
  const commandsSize = 72 + 72 + (signature ? 16 : 0)
  const bodyStart = 4096
  const linkeditStart = bodyStart + 64
  const dataOffset = linkeditStart + 48
  const file = Buffer.alloc(
    dataOffset + (signature ? signature.length : (options.unsignedPadding ?? 0))
  )
  file.writeUInt32LE(MAGIC, 0)
  file.writeUInt32LE(0x0100000c, 4) // arm64
  file.writeUInt32LE(2, 12) // MH_EXECUTE
  file.writeUInt32LE(commandCount, 16)
  file.writeUInt32LE(commandsSize, 20)
  let offset = 32
  const segment = (name: string, fileOffset: number, fileSize: number, vmSize: number) => {
    file.writeUInt32LE(0x19, offset)
    file.writeUInt32LE(72, offset + 4)
    file.write(name, offset + 8, 'latin1')
    file.writeBigUInt64LE(BigInt(fileOffset), offset + 24)
    file.writeBigUInt64LE(BigInt(vmSize), offset + 32)
    file.writeBigUInt64LE(BigInt(fileOffset), offset + 40)
    file.writeBigUInt64LE(BigInt(fileSize), offset + 48)
    offset += 72
  }
  segment('__TEXT', 0, bodyStart + 64, 16384)
  segment('__LINKEDIT', linkeditStart, file.length - linkeditStart, 16384 * (signature ? 2 : 1))
  if (signature) {
    file.writeUInt32LE(0x1d, offset)
    file.writeUInt32LE(16, offset + 4)
    file.writeUInt32LE(dataOffset, offset + 8)
    file.writeUInt32LE(signature.length, offset + 12)
    signature.copy(file, dataOffset)
  }
  code.copy(file, bodyStart)
  file.fill(7, linkeditStart, linkeditStart + 40) // symbol and string tables
  return file
}
