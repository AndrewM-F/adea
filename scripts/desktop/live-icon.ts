// Both the live shell and its launcher use macOS iconset names in points.
export const liveIconSlots = [16, 32, 128, 256, 512].flatMap((size) => [
  { name: `icon_${size}x${size}.png`, pixels: size },
  { name: `icon_${size}x${size}@2x.png`, pixels: size * 2 },
])

// PNG signature, 13-byte IHDR chunk length and chunk type, followed by width and height.
const pngPrefix = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
export const iconHeaderBytes = pngPrefix.length + 8

export function isCurrentLiveIcon(
  pixels: number,
  sourceTime: number,
  outputTime: number,
  header: Buffer
): boolean {
  return (
    outputTime >= sourceTime &&
    header.length >= iconHeaderBytes &&
    header.subarray(0, pngPrefix.length).equals(pngPrefix) &&
    header.readUInt32BE(16) === pixels &&
    header.readUInt32BE(20) === pixels
  )
}
