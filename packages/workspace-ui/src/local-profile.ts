/** Profile photo and name helpers (Settings › Account); the profile itself is `account-profile.ts`. */
export const PROFILE_NAME_MAX_LENGTH = 40
/** Uploads are center-cropped and scaled to this square, in pixels. */
export const PROFILE_PHOTO_SIZE = 192
/** A data URL of the account route's largest photo (256 KB) fits. */
const PROFILE_PHOTO_MAX_LENGTH = 350_000
const PROFILE_PHOTO_PATTERN = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/

export function normalizeProfileName(value: unknown): string {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().slice(0, PROFILE_NAME_MAX_LENGTH)
    : ''
}

export function isProfilePhoto(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= PROFILE_PHOTO_MAX_LENGTH &&
    PROFILE_PHOTO_PATTERN.test(value)
  )
}

/** The bytes of a `data:` URL as a Blob of its own type, for an upload. */
export function profilePhotoBlob(photo: string): Blob {
  const comma = photo.indexOf(',')
  const type = photo.slice(5, photo.indexOf(';'))
  const binary = atob(photo.slice(comma + 1))
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return new Blob([bytes], { type })
}

/** The square crop drawn from an image of `width` × `height`: its centered largest square. */
export function centerSquare(width: number, height: number) {
  const side = Math.min(width, height)
  return { x: (width - side) / 2, y: (height - side) / 2, side }
}

/**
 * Reads an image file into a small square data URL suitable for the rail and Settings: center
 * cropped, scaled to `PROFILE_PHOTO_SIZE`, WebP where the engine encodes it, JPEG otherwise.
 * Rejects a file the browser cannot decode.
 */
export async function profilePhotoFromFile(file: Blob): Promise<string> {
  const bitmap = await createImageBitmap(file)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = PROFILE_PHOTO_SIZE
    canvas.height = PROFILE_PHOTO_SIZE
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas unavailable')
    const { x, y, side } = centerSquare(bitmap.width, bitmap.height)
    context.imageSmoothingQuality = 'high'
    context.drawImage(bitmap, x, y, side, side, 0, 0, PROFILE_PHOTO_SIZE, PROFILE_PHOTO_SIZE)
    const webp = canvas.toDataURL('image/webp', 0.85)
    const photo = webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/jpeg', 0.85)
    if (!isProfilePhoto(photo)) throw new Error('Image could not be encoded')
    return photo
  } finally {
    bitmap.close()
  }
}
