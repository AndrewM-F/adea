// Herdr Core framed mode (schema/README.md "Framed mode"): every frame is
// [channel u32 LE][kind u8][len u32 LE][payload], payload at most 16 MiB.
export const FRAME_KIND = { data: 0, credit: 1, close: 2, resize: 3, focus: 4, facts: 5 } as const
export type FrameKind = (typeof FRAME_KIND)[keyof typeof FRAME_KIND]

const FRAME_HEADER_BYTES = 9
const FRAME_PAYLOAD_MAX = 16 * 1024 * 1024

export type Frame = Readonly<{ channel: number; kind: FrameKind; payload: Uint8Array }>

export function encodeFrame(channel: number, kind: FrameKind, payload: Uint8Array): Uint8Array {
  if (payload.byteLength > FRAME_PAYLOAD_MAX)
    throw new RangeError('herdr-core frame exceeds 16 MiB')
  const out = new Uint8Array(FRAME_HEADER_BYTES + payload.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, channel, true)
  out[4] = kind
  view.setUint32(5, payload.byteLength, true)
  out.set(payload, FRAME_HEADER_BYTES)
  return out
}

export function encodeCredit(bytes: number): Uint8Array {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, bytes, true)
  return out
}

export function encodeResize(cols: number, rows: number): Uint8Array {
  const out = new Uint8Array(4)
  const view = new DataView(out.buffer)
  view.setUint16(0, cols, true)
  view.setUint16(2, rows, true)
  return out
}

/**
 * Incremental decoder: tolerates frames split or joined across reads. Reads are kept as they
 * arrive until the frame they belong to is complete, so a large frame split over many reads is
 * copied once, not once per read.
 */
export function createFrameDecoder(): (chunk: Uint8Array) => Frame[] {
  let held: Uint8Array[] = []
  let heldBytes = 0
  // Bytes the first held frame needs before decoding can make progress.
  let needed = FRAME_HEADER_BYTES
  return (chunk) => {
    if (chunk.byteLength === 0) return []
    held.push(chunk)
    heldBytes += chunk.byteLength
    if (heldBytes < needed) return []
    let merged: Uint8Array
    if (held.length === 1) merged = held[0]!
    else {
      merged = new Uint8Array(heldBytes)
      let at = 0
      for (const part of held) {
        merged.set(part, at)
        at += part.byteLength
      }
    }
    const frames: Frame[] = []
    let offset = 0
    needed = FRAME_HEADER_BYTES
    while (merged.byteLength - offset >= FRAME_HEADER_BYTES) {
      const view = new DataView(merged.buffer, merged.byteOffset + offset)
      const length = view.getUint32(5, true)
      if (length > FRAME_PAYLOAD_MAX) throw new RangeError('herdr-core frame exceeds 16 MiB')
      if (merged.byteLength - offset < FRAME_HEADER_BYTES + length) {
        needed = FRAME_HEADER_BYTES + length
        break
      }
      frames.push({
        channel: view.getUint32(0, true),
        kind: merged[offset + 4] as FrameKind,
        payload: merged.slice(offset + FRAME_HEADER_BYTES, offset + FRAME_HEADER_BYTES + length),
      })
      offset += FRAME_HEADER_BYTES + length
    }
    const rest = merged.subarray(offset)
    held = rest.byteLength > 0 ? [rest.slice()] : []
    heldBytes = rest.byteLength
    return frames
  }
}
