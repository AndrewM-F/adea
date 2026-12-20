/**
 * Checks for the account profile routes (`/api/v1/account/profile`). Pure: no store, no request.
 *
 * The photo is stored as a small data URL on the account's profile row, so the checks here are the
 * whole of what an upload may be: PNG, JPEG or WebP, its bytes matching the type it claims, at most
 * {@link PROFILE_PHOTO_MAX_BYTES} and {@link PROFILE_PHOTO_MAX_SIDE} px on each side.
 */

const PROFILE_NAME_MAX_LENGTH = 40
export const PROFILE_PHOTO_MAX_BYTES = 256 * 1024
const PROFILE_PHOTO_MAX_SIDE = 512
/** The name/clear command is a few dozen bytes; anything past this is refused unread. */
export const PROFILE_PATCH_BODY_LIMIT = 1024

export type ProfilePhotoType = 'image/png' | 'image/jpeg' | 'image/webp'

const PHOTO_TYPES: readonly ProfilePhotoType[] = ['image/png', 'image/jpeg', 'image/webp']

/** The type a `Content-Type` header names, without parameters, or null when it is not allowed. */
export function profilePhotoType(header: string | null): ProfilePhotoType | null {
  const type = header?.split(';')[0]?.trim().toLowerCase()
  return (PHOTO_TYPES as readonly (string | undefined)[]).includes(type)
    ? (type as ProfilePhotoType)
    : null
}

/** Collapses whitespace and trims. Empty is a cleared name (null); over the bound is refused. */
export function profileNameInput(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string') return undefined
  const name = value.replace(/\s+/g, ' ').trim()
  if (!name) return null
  return [...name].length <= PROFILE_NAME_MAX_LENGTH && name.length <= PROFILE_NAME_MAX_LENGTH * 2
    ? name
    : undefined
}

export type ProfilePatchInput = Readonly<{ name?: string | null; photo?: null }>

/**
 * `{ name?: string | null, photo?: null }`: a name to set or clear, and the photo to clear. A photo
 * is only ever set by the upload route. Undefined when the body is not exactly that.
 */
export function profilePatchInput(value: unknown): ProfilePatchInput | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const body = value as Record<string, unknown>
  const keys = Object.keys(body)
  if (!keys.length || keys.some((key) => key !== 'name' && key !== 'photo')) return undefined
  let name: string | null | undefined
  if ('name' in body) {
    name = profileNameInput(body.name)
    if (name === undefined) return undefined
  }
  if ('photo' in body && body.photo !== null) return undefined
  return {
    ...(name !== undefined ? { name } : {}),
    ...('photo' in body ? { photo: null } : {}),
  }
}

type Size = Readonly<{ width: number; height: number }>

const ascii = (bytes: Uint8Array, start: number, length: number) =>
  String.fromCharCode(...bytes.subarray(start, start + length))

function pngSize(bytes: Uint8Array): Size | null {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (bytes.length < 24 || signature.some((byte, index) => bytes[index] !== byte)) return null
  if (ascii(bytes, 12, 4) !== 'IHDR') return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return { width: view.getUint32(16), height: view.getUint32(20) }
}

function jpegSize(bytes: Uint8Array): Size | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null
  let offset = 2
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) return null
    const marker = bytes[offset + 1]!
    // Fill bytes before a marker.
    if (marker === 0xff) {
      offset += 1
      continue
    }
    // Markers with no length.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    const length = (bytes[offset + 2]! << 8) | bytes[offset + 3]!
    if (length < 2) return null
    const frame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (frame) {
      return {
        height: (bytes[offset + 5]! << 8) | bytes[offset + 6]!,
        width: (bytes[offset + 7]! << 8) | bytes[offset + 8]!,
      }
    }
    offset += 2 + length
  }
  return null
}

function webpSize(bytes: Uint8Array): Size | null {
  if (bytes.length < 30 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WEBP')
    return null
  const chunk = ascii(bytes, 12, 4)
  const at = (index: number) => bytes[index]!
  if (chunk === 'VP8 ') {
    if (at(23) !== 0x9d || at(24) !== 0x01 || at(25) !== 0x2a) return null
    return {
      width: (at(26) | (at(27) << 8)) & 0x3fff,
      height: (at(28) | (at(29) << 8)) & 0x3fff,
    }
  }
  if (chunk === 'VP8L') {
    if (at(20) !== 0x2f) return null
    const bits = at(21) | (at(22) << 8) | (at(23) << 16) | (at(24) << 24)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8X') {
    return {
      width: (at(24) | (at(25) << 8) | (at(26) << 16)) + 1,
      height: (at(27) | (at(28) << 8) | (at(29) << 16)) + 1,
    }
  }
  return null
}

/** The image's pixel size when its bytes really are `type`, else null. */
export function profilePhotoSize(bytes: Uint8Array, type: ProfilePhotoType): Size | null {
  return type === 'image/png'
    ? pngSize(bytes)
    : type === 'image/jpeg'
      ? jpegSize(bytes)
      : webpSize(bytes)
}

function base64(bytes: Uint8Array): string {
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  }
  return btoa(binary)
}

export type ProfilePhotoRefusal = 'unsupported_type' | 'too_large' | 'invalid_image'

/** The stored form of an upload: a data URL, or why the upload is refused. */
export function profilePhotoDataUrl(
  bytes: Uint8Array,
  type: ProfilePhotoType
): Readonly<{ ok: true; photo: string }> | Readonly<{ ok: false; reason: ProfilePhotoRefusal }> {
  if (bytes.byteLength > PROFILE_PHOTO_MAX_BYTES) return { ok: false, reason: 'too_large' }
  const size = profilePhotoSize(bytes, type)
  if (!size || size.width < 1 || size.height < 1) return { ok: false, reason: 'invalid_image' }
  if (size.width > PROFILE_PHOTO_MAX_SIDE || size.height > PROFILE_PHOTO_MAX_SIDE)
    return { ok: false, reason: 'too_large' }
  return { ok: true, photo: `data:${type};base64,${base64(bytes)}` }
}
