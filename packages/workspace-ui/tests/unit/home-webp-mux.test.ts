import { describe, expect, test } from 'bun:test'
import { muxAnimatedWebp, readWebpChunks } from '../../src/home-webp-mux'
import { fitHomeUploadSize, homeUploadKind } from '../../src/home-webp'

function chunk(id: string, data: number[]) {
  const out = [...id].map((c) => c.charCodeAt(0))
  out.push(data.length & 0xff, (data.length >> 8) & 0xff, 0, 0, ...data)
  if (data.length & 1) out.push(0)
  return out
}

/** A still WebP container around a stand-in bitstream; the muxer never decodes it. */
function still(fourcc: 'VP8 ' | 'VP8L', payload: number[], alpha?: number[]): Uint8Array {
  const body = [
    ...'WEBP'.split('').map((c) => c.charCodeAt(0)),
    ...(alpha ? chunk('ALPH', alpha) : []),
    ...chunk(fourcc, payload),
  ]
  return new Uint8Array([
    ...'RIFF'.split('').map((c) => c.charCodeAt(0)),
    body.length & 0xff,
    (body.length >> 8) & 0xff,
    0,
    0,
    ...body,
  ])
}

const u24 = (bytes: Uint8Array, at: number) =>
  bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16)

describe('animated WebP muxer', () => {
  test('writes VP8X, ANIM and one ANMF per frame with sizes and durations', () => {
    const file = muxAnimatedWebp(
      [
        { webp: still('VP8 ', [1, 2, 3]), durationMs: 83.4 },
        { webp: still('VP8 ', [4, 5]), durationMs: 100 },
      ],
      320,
      180
    )
    const chunks = readWebpChunks(file)
    expect(chunks.map((c) => c.fourcc)).toEqual(['VP8X', 'ANIM', 'ANMF', 'ANMF'])
    const vp8x = chunks[0]!.data
    expect(vp8x[0]).toBe(0b10)
    expect(u24(vp8x, 4) + 1).toBe(320)
    expect(u24(vp8x, 7) + 1).toBe(180)
    const anim = chunks[1]!.data
    expect(anim[4] | (anim[5]! << 8)).toBe(0)
    const frame = chunks[2]!.data
    expect(u24(frame, 6) + 1).toBe(320)
    expect(u24(frame, 9) + 1).toBe(180)
    expect(u24(frame, 12)).toBe(83)
    expect(frame[15]).toBe(0b10)
    // The frame's own image chunk follows its 16-byte header, padded to even length.
    expect(String.fromCharCode(...frame.subarray(16, 20))).toBe('VP8 ')
    // RIFF size covers everything after the first 8 bytes.
    expect(new DataView(file.buffer).getUint32(4, true)).toBe(file.length - 8)
  })

  test('sets the alpha flag when a frame carries alpha', () => {
    const file = muxAnimatedWebp([{ webp: still('VP8 ', [1, 2], [9]), durationMs: 50 }], 10, 10)
    const [vp8x, , anmf] = readWebpChunks(file)
    expect(vp8x!.data[0]! & 0b1_0000).toBeTruthy()
    expect(String.fromCharCode(...anmf!.data.subarray(16, 20))).toBe('ALPH')
  })

  test('rejects empty input, bad sizes and non-WebP frames', () => {
    expect(() => muxAnimatedWebp([], 10, 10)).toThrow()
    expect(() => muxAnimatedWebp([{ webp: still('VP8L', [1]), durationMs: 10 }], 0, 10)).toThrow()
    expect(() =>
      muxAnimatedWebp([{ webp: new Uint8Array([1, 2, 3]), durationMs: 10 }], 10, 10)
    ).toThrow('Not a WebP file')
  })
})

describe('upload rules', () => {
  test('sorts files by kind', () => {
    expect(homeUploadKind({ type: 'image/gif', name: 'a.gif' })).toBe('gif')
    expect(homeUploadKind({ type: 'image/png', name: 'a.png' })).toBe('image')
    expect(homeUploadKind({ type: '', name: 'clip.MOV' })).toBe('video')
    expect(homeUploadKind({ type: 'video/webm', name: 'a.webm' })).toBe('video')
    expect(homeUploadKind({ type: 'application/pdf', name: 'a.pdf' })).toBeUndefined()
  })

  test('fits the longest edge to 1280 px and never upscales', () => {
    expect(fitHomeUploadSize(3840, 2160)).toEqual({ width: 1280, height: 720 })
    expect(fitHomeUploadSize(1080, 1920)).toEqual({ width: 720, height: 1280 })
    expect(fitHomeUploadSize(640, 360)).toEqual({ width: 640, height: 360 })
  })
})
