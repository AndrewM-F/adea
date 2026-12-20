/**
 * Profile photo helpers, and the copy of the photo and username that earlier versions kept on this
 * device (Settings › Account). The profile now belongs to the account (`account-profile.ts`): this
 * device's copy is only read once, to offer moving it to the account on sign-in, and then deleted.
 * Signed out, nothing here is shown.
 */
export const LOCAL_PROFILE_STORAGE_KEY = 'adea:local-profile:v1'
export const PROFILE_NAME_MAX_LENGTH = 40
/** Uploads are center-cropped and scaled to this square, in pixels. */
export const PROFILE_PHOTO_SIZE = 192
/** A data URL of the account route's largest photo (256 KB) fits. */
const PROFILE_PHOTO_MAX_LENGTH = 350_000
const PROFILE_PHOTO_PATTERN = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/

export type LocalProfile = Readonly<{ name: string; photo: string }>

export const emptyLocalProfile: LocalProfile = Object.freeze({ name: '', photo: '' })

type ProfileStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function browserStorage(): ProfileStorage | undefined {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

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

export function normalizeLocalProfile(value: unknown): LocalProfile {
  if (!value || typeof value !== 'object') return emptyLocalProfile
  const candidate = value as Partial<Record<keyof LocalProfile, unknown>>
  return Object.freeze({
    name: normalizeProfileName(candidate.name),
    photo: isProfilePhoto(candidate.photo) ? candidate.photo : '',
  })
}

export function readLocalProfile(
  storage: ProfileStorage | undefined = browserStorage()
): LocalProfile {
  try {
    return normalizeLocalProfile(JSON.parse(storage?.getItem(LOCAL_PROFILE_STORAGE_KEY) ?? 'null'))
  } catch {
    return emptyLocalProfile
  }
}

/**
 * Takes the copy an earlier version kept on this device: returns it and deletes it, so it is offered
 * to the account once. Empty when there is none.
 */
export function takeLegacyLocalProfile(
  storage: ProfileStorage | undefined = browserStorage()
): LocalProfile {
  const profile = readLocalProfile(storage)
  clearLegacyLocalProfile(storage)
  return profile
}

/** Deletes the copy an earlier version kept on this device. */
export function clearLegacyLocalProfile(
  storage: ProfileStorage | undefined = browserStorage()
): void {
  try {
    storage?.removeItem(LOCAL_PROFILE_STORAGE_KEY)
  } catch {
    // A device that refuses storage keeps nothing to clear.
  }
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
