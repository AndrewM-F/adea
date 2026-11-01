// Herdr Core framed mode (schema/README.md "Framed mode"): every frame is
// [channel u32 LE][kind u8][len u32 LE][payload], payload at most 16 MiB.
export const FRAME_KIND = { data: 0, credit: 1, close: 2, resize: 3, focus: 4, facts: 5 } as const
export type FrameKind = (typeof FRAME_KIND)[keyof typeof FRAME_KIND]

export const FRAME_HEADER_BYTES = 9
export const FRAME_PAYLOAD_MAX = 16 * 1024 * 1024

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

/** Incremental decoder: tolerates frames split or joined across reads. */
export function createFrameDecoder(): (chunk: Uint8Array) => Frame[] {
  let pending = new Uint8Array(0)
  return (chunk) => {
    const merged = new Uint8Array(pending.byteLength + chunk.byteLength)
    merged.set(pending)
    merged.set(chunk, pending.byteLength)
    const frames: Frame[] = []
    let offset = 0
    while (merged.byteLength - offset >= FRAME_HEADER_BYTES) {
      const view = new DataView(merged.buffer, merged.byteOffset + offset)
      const length = view.getUint32(5, true)
      if (length > FRAME_PAYLOAD_MAX) throw new RangeError('herdr-core frame exceeds 16 MiB')
      if (merged.byteLength - offset < FRAME_HEADER_BYTES + length) break
      frames.push({
        channel: view.getUint32(0, true),
        kind: merged[offset + 4] as FrameKind,
        payload: merged.slice(offset + FRAME_HEADER_BYTES, offset + FRAME_HEADER_BYTES + length),
      })
      offset += FRAME_HEADER_BYTES + length
    }
    pending = merged.slice(offset)
    return frames
  }
}
