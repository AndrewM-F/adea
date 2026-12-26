import { expect, test } from 'bun:test'

import { isCurrentLiveIcon, liveIconSlots } from './live-icon.ts'

function pngHeader(width: number, height = width): Buffer {
  const header = Buffer.alloc(24)
  header.write('89504e470d0a1a0a0000000d49484452', 'hex')
  header.writeUInt32BE(width, 16)
  header.writeUInt32BE(height, 20)
  return header
}

test('only the capped Retina slot needs rebuilding in a recent legacy iconset', () => {
  expect(liveIconSlots.map(({ pixels }) => pixels)).toEqual([
    16, 32, 32, 64, 128, 256, 256, 512, 512, 1024,
  ])
  const stale = liveIconSlots.filter(
    ({ pixels }) => !isCurrentLiveIcon(pixels, 10, 11, pngHeader(Math.min(pixels, 512)))
  )
  expect(stale).toEqual([{ name: 'icon_512x512@2x.png', pixels: 1024 }])
  expect(isCurrentLiveIcon(1024, 10, 10, pngHeader(1024))).toBeTrue()
})

test('rejects older entries, wrong dimensions and invalid PNG headers', () => {
  expect(isCurrentLiveIcon(1024, 10, 9, pngHeader(1024))).toBeFalse()
  const invalid = pngHeader(1024)
  invalid[12] = 0
  for (const header of [
    pngHeader(512, 1024),
    pngHeader(1024, 512),
    pngHeader(1024).subarray(0, 23),
    invalid,
  ]) {
    expect(isCurrentLiveIcon(1024, 10, 11, header)).toBeFalse()
  }
})
