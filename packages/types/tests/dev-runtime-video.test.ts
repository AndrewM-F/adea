import { expect, test } from 'bun:test'

import * as runtime from '../src/dev-runtime'
import * as video from '../src/dev-runtime-video'
import { startCpuBound } from './support/cpu-time'

test('video relay helpers have a narrow module and compatible runtime exports', () => {
  expect(video.assertDevStreamRelayEnvelope).toBe(runtime.assertDevStreamRelayEnvelope)
  expect(video.decodeDevStreamRelayBase64).toBe(runtime.decodeDevStreamRelayBase64)
  expect(video.decodeDevStreamRelayVideoChunk).toBe(runtime.decodeDevStreamRelayVideoChunk)
  expect(video.encodeDevStreamVideoRelayChunks).toBe(runtime.encodeDevStreamVideoRelayChunks)
  expect(video.BROWSER_VIDEO_FRAME_BYTES_MAX).toBe(runtime.BROWSER_VIDEO_FRAME_BYTES_MAX)
})

function sampleBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  for (let index = 0; index < length; index += 1) bytes[index] = (index * 131 + 7) & 0xff
  return bytes
}

test('relay base64 decode matches the reference codec at every tail length', () => {
  for (const length of [1, 2, 3, 4, 5, 63, 64, 65, 32_766, 32_767, 64 * 1024]) {
    const bytes = sampleBytes(length)
    const text = Buffer.from(bytes).toString('base64')
    expect(video.decodeDevStreamRelayBase64(text, 64 * 1024)).toEqual(bytes)
    expect(video.decodeRelayBase64Portable(text, length)).toEqual(bytes)
  }
})

test('relay base64 encode (native and portable) matches the reference codec', () => {
  for (const length of [1, 2, 3, 32_765, 32_766, 32_767, 65_533, 200_001]) {
    const bytes = sampleBytes(length)
    const expected = Buffer.from(bytes).toString('base64')
    expect(video.encodeRelayBase64Portable(bytes)).toBe(expected)
  }
  const frame = sampleBytes(64 * 1024 + 5)
  const chunks = video.encodeDevStreamVideoRelayChunks({
    type: 'video',
    sequence: '1',
    timestampMs: 0,
    generation: 1,
    viewportSequence: 0,
    width: 1,
    height: 1,
    keyframe: true,
    bytes: frame,
  })
  const joined = chunks.map((chunk) => video.decodeDevStreamRelayBase64(chunk.bytes, 64 * 1024))
  expect(Buffer.concat(joined)).toEqual(Buffer.from(frame))
})

test('relay base64 decode still refuses permissive input', () => {
  for (const text of ['AB==', 'AAB=', 'AA=A', 'AAAA\n', 'AA-_', 'AAA', '====', 'ÀAAA', '']) {
    expect(() => video.decodeDevStreamRelayBase64(text, 64)).toThrow()
  }
  // A non-alphabet character that the shape check would never let through is
  // still refused by the portable table on its own.
  expect(() => video.decodeRelayBase64Portable('AA-A', 3)).toThrow('canonical base64')
})

test('relay base64 round-trips every tail length and refuses what is not canonical', () => {
  for (const length of [1, 2, 3, 4, 5, 64 * 1024 - 1, 64 * 1024]) {
    const bytes = Uint8Array.from({ length }, (_, index) => (index * 37 + 11) % 256)
    const [chunk] = video.encodeDevStreamVideoRelayChunks({
      type: 'video',
      sequence: '1',
      timestampMs: 1,
      generation: 0,
      viewportSequence: 0,
      width: 2,
      height: 2,
      keyframe: false,
      bytes,
    })
    expect(chunk!.bytes).toBe(Buffer.from(bytes).toString('base64'))
    expect(video.decodeDevStreamRelayBase64(chunk!.bytes, 64 * 1024)).toEqual(bytes)
  }
  for (const text of ['QQ', 'QR==', 'Q Q=', 'QQ=\n', 'QUJD====', 'Q-_A'])
    expect(() => video.decodeDevStreamRelayBase64(text, 64 * 1024)).toThrow()
})

test('an 8 MiB frame is cut into relay chunks without building its base64 a character at a time', () => {
  const bytes = Uint8Array.from({ length: video.BROWSER_VIDEO_FRAME_BYTES_MAX }, (_, i) => i % 251)
  const frame = {
    type: 'video' as const,
    sequence: '1',
    timestampMs: 1,
    generation: 0,
    viewportSequence: 0,
    width: 1280,
    height: 720,
    keyframe: true,
    bytes,
  }
  video.encodeDevStreamVideoRelayChunks({
    ...frame,
    bytes: bytes.subarray(0, 1024),
  })
  const stop = startCpuBound()
  const chunks = video.encodeDevStreamVideoRelayChunks(frame)
  const elapsed = stop()
  expect(chunks).toHaveLength(128)
  // Before: about 950 ms in this container; after: about 10 ms.
  expect(elapsed).toBeLessThan(150)
})

test('the relay envelope check returns the JSON it measured and counts UTF-8 bytes', () => {
  const envelope = {
    streamId: 's',
    frame: { type: 'error', error: { message: 'é✓😀' } },
  }
  expect(video.assertDevStreamRelayEnvelope(envelope)).toBe(JSON.stringify(envelope))
  // 43,690 three-byte characters fit by length but not by bytes.
  const wide = {
    streamId: 's',
    frame: { type: 'close', reason: '✓'.repeat(43_690) },
  }
  expect(() => video.assertDevStreamRelayEnvelope(wide)).toThrow('exceeds 128 KiB')
  const narrow = {
    streamId: 's',
    frame: { type: 'close', reason: 'a'.repeat(120_000) },
  }
  expect(video.assertDevStreamRelayEnvelope(narrow)).toBe(JSON.stringify(narrow))
})

test('a browser frame carries its page state on the first relay chunk only, checked', () => {
  const page = {
    scrollX: 0,
    scrollY: 240.5,
    scale: 1,
    contentWidth: 1280,
    contentHeight: 9000,
    inputSequence: 12,
  }
  const frame = {
    type: 'video' as const,
    sequence: '3',
    timestampMs: 1,
    generation: 0,
    viewportSequence: 0,
    width: 1280,
    height: 720,
    keyframe: true,
    bytes: Uint8Array.from({ length: 70_000 }, (_, i) => i % 251),
    page,
  }
  expect(video.decodeDevStreamVideoFrame(frame).page).toEqual(page)
  const chunks = video.encodeDevStreamVideoRelayChunks(frame)
  expect(chunks).toHaveLength(2)
  expect(chunks[0]?.page).toEqual(page)
  expect(chunks[1]).not.toHaveProperty('page')
  expect(video.decodeDevStreamRelayVideoChunk(chunks[0]).page).toEqual(page)
  expect(() => video.decodeDevStreamRelayVideoChunk({ ...chunks[1], page })).toThrow(
    'only the first chunk'
  )
  expect(() => video.decodeDevStreamVideoFrame({ ...frame, page: { ...page, scale: 0 } })).toThrow()
  expect(() =>
    video.decodeDevStreamVideoFrame({
      ...frame,
      page: { ...page, inputSequence: 1.5 },
    })
  ).toThrow()
  expect(() => video.decodeDevStreamVideoFrame({ ...frame, page: { ...page, extra: 1 } })).toThrow()
  // A frame that shows a surface larger than the page names both of its sides, in range.
  const surfaced = { ...page, surfaceWidth: 1500, surfaceHeight: 720 }
  expect(video.decodeDevStreamVideoFrame({ ...frame, page: surfaced }).page).toEqual(surfaced)
  expect(() =>
    video.decodeDevStreamVideoFrame({
      ...frame,
      page: { ...page, surfaceWidth: 1500 },
    })
  ).toThrow('together')
  expect(() =>
    video.decodeDevStreamVideoFrame({
      ...frame,
      page: { ...page, surfaceWidth: 5000, surfaceHeight: 720 },
    })
  ).toThrow()
  const { page: _page, ...plain } = frame
  expect(video.decodeDevStreamVideoFrame(plain)).not.toHaveProperty('page')
})
