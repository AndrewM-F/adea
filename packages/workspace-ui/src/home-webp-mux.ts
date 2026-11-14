/**
 * An animated WebP muxer. It takes still WebP files of one size, one per frame,
 * and joins them into a single looping WebP (RIFF `VP8X` + `ANIM` + one `ANMF`
 * per frame). Each still is used as encoded: its `ALPH`, `VP8 ` or `VP8L` chunks
 * move into the frame unchanged, so no pixel is re-encoded here.
 *
 * Spec: https://developers.google.com/speed/webp/docs/riff_container
 */

export type WebpFrame = Readonly<{ webp: Uint8Array; durationMs: number }>

type Chunk = Readonly<{ fourcc: string; data: Uint8Array }>

const te = new TextEncoder()

function fourcc(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!)
}

function u32le(bytes: Uint8Array, at: number): number {
  return (
    (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0
  )
}

/** Splits a WebP file into its chunks; throws on anything that is not a RIFF WEBP. */
export function readWebpChunks(file: Uint8Array): Chunk[] {
  if (file.length < 12 || fourcc(file, 0) !== 'RIFF' || fourcc(file, 8) !== 'WEBP')
    throw new Error('Not a WebP file')
  const chunks: Chunk[] = []
  let at = 12
  while (at + 8 <= file.length) {
    const id = fourcc(file, at)
    const size = u32le(file, at + 4)
    const start = at + 8
    if (start + size > file.length) throw new Error('Truncated WebP chunk')
    chunks.push({ fourcc: id, data: file.subarray(start, start + size) })
    at = start + size + (size & 1)
  }
  return chunks
}

function chunkBytes(id: string, data: Uint8Array): Uint8Array {
  const padded = data.length + (data.length & 1)
  const out = new Uint8Array(8 + padded)
  out.set(te.encode(id), 0)
  new DataView(out.buffer).setUint32(4, data.length, true)
  out.set(data, 8)
  return out
}

function u24(out: Uint8Array, at: number, value: number): void {
  out[at] = value & 0xff
  out[at + 1] = (value >> 8) & 0xff
  out[at + 2] = (value >> 16) & 0xff
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/**
 * Joins still WebP frames into one animated WebP that loops forever. All frames
 * must share `width` x `height` (the caller draws them on one canvas size).
 * A single frame still produces a valid, one-frame animation.
 */
export function muxAnimatedWebp(
  frames: readonly WebpFrame[],
  width: number,
  height: number
): Uint8Array {
  if (frames.length === 0) throw new Error('No frames')
  if (width < 1 || height < 1 || width > 16384 || height > 16384)
    throw new Error('Frame size out of range')
  let alpha = false
  const anmf = frames.map((frame) => {
    const image = readWebpChunks(frame.webp).filter((chunk) =>
      ['ALPH', 'VP8 ', 'VP8L'].includes(chunk.fourcc)
    )
    if (!image.some((chunk) => chunk.fourcc === 'VP8 ' || chunk.fourcc === 'VP8L'))
      throw new Error('Frame has no image data')
    if (image.some((chunk) => chunk.fourcc === 'ALPH' || chunk.fourcc === 'VP8L')) alpha = true
    const header = new Uint8Array(16)
    // X and Y offsets stay 0: every frame covers the whole canvas.
    u24(header, 6, width - 1)
    u24(header, 9, height - 1)
    u24(header, 12, Math.max(1, Math.min(0xffffff, Math.round(frame.durationMs))))
    // Bit 1 set: do not blend, the frame replaces the canvas. Bit 0 clear: no dispose.
    header[15] = 0b10
    return chunkBytes('ANMF', concat([header, ...image.map((c) => chunkBytes(c.fourcc, c.data))]))
  })
  const vp8x = new Uint8Array(10)
  vp8x[0] = 0b10 | (alpha ? 0b1_0000 : 0)
  u24(vp8x, 4, width - 1)
  u24(vp8x, 7, height - 1)
  // Background color (unused by players that honor no-blend frames), then loop count 0: forever.
  const anim = new Uint8Array(6)
  const body = concat([
    te.encode('WEBP'),
    chunkBytes('VP8X', vp8x),
    chunkBytes('ANIM', anim),
    ...anmf,
  ])
  const riff = new Uint8Array(8)
  riff.set(te.encode('RIFF'), 0)
  new DataView(riff.buffer).setUint32(4, body.length, true)
  return concat([riff, body])
}
