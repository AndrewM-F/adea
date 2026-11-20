import { createSignal } from 'solid-js'

/**
 * The person's profile photo and optional username (Settings › Account). Local first: both stay
 * on this device, signed in or not, and never reach the account server. The side rail shows the
 * photo in place of the default user icon either way.
 */
export const LOCAL_PROFILE_STORAGE_KEY = 'adea:local-profile:v1'
export const PROFILE_NAME_MAX_LENGTH = 40
/** Uploads are center-cropped and scaled to this square, in pixels. */
export const PROFILE_PHOTO_SIZE = 192
const PROFILE_PHOTO_MAX_LENGTH = 200_000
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

/** False when the device refused to store it (quota, private mode); the change still shows. */
export function writeLocalProfile(
  profile: LocalProfile,
  storage: ProfileStorage | undefined = browserStorage()
): boolean {
  try {
    const normalized = normalizeLocalProfile(profile)
    if (!normalized.name && !normalized.photo) storage?.removeItem(LOCAL_PROFILE_STORAGE_KEY)
    else storage?.setItem(LOCAL_PROFILE_STORAGE_KEY, JSON.stringify(normalized))
    return Boolean(storage)
  } catch {
    return false
  }
}

let profileSignal: ReturnType<typeof createSignal<LocalProfile>> | undefined

function signal() {
  if (profileSignal) return profileSignal
  profileSignal = createSignal(readLocalProfile())
  const [, set] = profileSignal
  // Another window of the app changed it.
  globalThis.addEventListener?.('storage', (event: StorageEvent) => {
    if (event.key === LOCAL_PROFILE_STORAGE_KEY || event.key === null) set(readLocalProfile())
  })
  return profileSignal
}

/** The profile, tracked: the rail and Settings › Account read the same value. */
export function localProfile(): LocalProfile {
  return signal()[0]()
}

export function updateLocalProfile(patch: Partial<LocalProfile>): boolean {
  // The updater sees an earlier update not flushed yet; a read of the signal would not.
  let next = readLocalProfile()
  signal()[1]((current) => (next = normalizeLocalProfile({ ...current, ...patch })))
  return writeLocalProfile(next)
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
