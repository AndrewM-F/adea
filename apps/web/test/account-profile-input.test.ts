import { describe, expect, test } from 'bun:test'

import {
  profileNameInput,
  profilePatchInput,
  profilePhotoDataUrl,
  profilePhotoSize,
  profilePhotoType,
} from '../src/server/account-profile-input'

const bytes = (...values: number[]) => new Uint8Array(values)
const ascii = (text: string) => [...text].map((character) => character.charCodeAt(0))

/** A baseline JPEG's first segments: SOI, an APP0 of 16 bytes, then SOF0 naming the size. */
function jpeg(width: number, height: number) {
  return bytes(
    0xff,
    0xd8,
    0xff,
    0xe0,
    0x00,
    0x10,
    ...Array.from({ length: 14 }, () => 0),
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    0x03
  )
}

function webp(chunk: 'VP8 ' | 'VP8L' | 'VP8X', width: number, height: number) {
  const out = new Uint8Array(30)
  out.set(ascii('RIFF'), 0)
  out.set(ascii('WEBP'), 8)
  out.set(ascii(chunk), 12)
  if (chunk === 'VP8 ') {
    out.set([0x9d, 0x01, 0x2a], 23)
    out.set([width & 0xff, width >> 8, height & 0xff, height >> 8], 26)
  } else if (chunk === 'VP8L') {
    out[20] = 0x2f
    const bits = (width - 1) | ((height - 1) << 14)
    out.set([bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >>> 24) & 0xff], 21)
  } else {
    const w = width - 1
    const h = height - 1
    out.set([w & 0xff, (w >> 8) & 0xff, w >> 16, h & 0xff, (h >> 8) & 0xff, h >> 16], 24)
  }
  return out
}

describe('account profile input', () => {
  test('accepts only PNG, JPEG and WebP content types', () => {
    expect(profilePhotoType('image/png')).toBe('image/png')
    expect(profilePhotoType('IMAGE/JPEG; charset=binary')).toBe('image/jpeg')
    expect(profilePhotoType('image/webp')).toBe('image/webp')
    for (const type of ['image/gif', 'image/svg+xml', 'text/html', '', null])
      expect(profilePhotoType(type)).toBeNull()
  })

  test('reads the pixel size from each format, and nothing from bytes of another type', () => {
    expect(profilePhotoSize(jpeg(300, 200), 'image/jpeg')).toEqual({ width: 300, height: 200 })
    expect(profilePhotoSize(webp('VP8 ', 192, 160), 'image/webp')).toEqual({
      width: 192,
      height: 160,
    })
    expect(profilePhotoSize(webp('VP8L', 512, 1), 'image/webp')).toEqual({ width: 512, height: 1 })
    expect(profilePhotoSize(webp('VP8X', 640, 480), 'image/webp')).toEqual({
      width: 640,
      height: 480,
    })
    expect(profilePhotoSize(jpeg(10, 10), 'image/png')).toBeNull()
    expect(profilePhotoSize(webp('VP8 ', 10, 10), 'image/jpeg')).toBeNull()
  })

  test('encodes an accepted image as a data URL and refuses an oversize one', () => {
    const small = jpeg(256, 256)
    expect(profilePhotoDataUrl(small, 'image/jpeg')).toEqual({
      ok: true,
      photo: `data:image/jpeg;base64,${Buffer.from(small).toString('base64')}`,
    })
    expect(profilePhotoDataUrl(jpeg(600, 100), 'image/jpeg')).toEqual({
      ok: false,
      reason: 'too_large',
    })
    expect(profilePhotoDataUrl(webp('VP8X', 640, 480), 'image/webp')).toEqual({
      ok: false,
      reason: 'too_large',
    })
    expect(profilePhotoDataUrl(bytes(1, 2, 3), 'image/png')).toEqual({
      ok: false,
      reason: 'invalid_image',
    })
  })

  test('names are trimmed, collapsed and bounded; an empty name clears', () => {
    expect(profileNameInput('  a   b ')).toBe('a b')
    expect(profileNameInput('   ')).toBeNull()
    expect(profileNameInput(null)).toBeNull()
    expect(profileNameInput('x'.repeat(41))).toBeUndefined()
    expect(profileNameInput(1)).toBeUndefined()
    expect(profilePatchInput({ name: 'a', photo: null })).toEqual({ name: 'a', photo: null })
    expect(profilePatchInput({ photo: 'data:' })).toBeUndefined()
  })
})
