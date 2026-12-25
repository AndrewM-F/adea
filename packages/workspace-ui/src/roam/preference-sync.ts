// Keeps this device's choices and the person's Pi Roam preferences the same.
//
// The device remembers whose preferences it follows and the last values both sides agreed on, so a
// later difference says which side changed. When both did, Roam's wins: it is the one the person's
// other devices already follow.
//
// The first person ever followed here has nothing agreed yet. If Roam still has its default and this
// device has a choice of its own, that choice is kept and sent to Roam. When somebody else signs in,
// the values on the device are the last person's, so Roam's are taken and nothing is sent.
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamPreferenceOps, RoamPreferences } from '@adea-ai/types/roam/preferences'
import type { OutputDetail } from '@adea-ai/dev-view/chat-preferences'

export type SyncedPreferenceName = 'theme' | 'detail'

/** One choice as this device keeps it, and how Roam writes the same choice. */
export type DevicePreference<Value extends string = string> = Readonly<{
  read(): Value
  write(value: Value): void
  subscribe(listener: () => void): () => void
  /** Undefined: Roam has a value this version of Adea does not know. */
  fromRoam(value: unknown): Value | undefined
  toRoam(value: Value): unknown
  /** What Roam answers when the person has chosen nothing. */
  roamDefault: Value
}>

export type ThemeMode = 'system' | 'light' | 'dark'

export const themeCodec = {
  roamDefault: 'system',
  fromRoam: (value: unknown): ThemeMode | undefined =>
    value === 'system' || value === 'light' || value === 'dark' ? value : undefined,
  toRoam: (value: ThemeMode): unknown => value,
} as const

const DETAIL_LEVELS: Readonly<Record<OutputDetail, number>> = {
  minimal: 1,
  standard: 2,
  detailed: 4,
}

/** Roam has four levels to Adea's three: its third shows every step too, so it reads as Detailed. */
export const detailCodec = {
  roamDefault: 'standard',
  fromRoam: (value: unknown): OutputDetail | undefined =>
    value === 1
      ? 'minimal'
      : value === 2
        ? 'standard'
        : value === 3 || value === 4
          ? 'detailed'
          : undefined,
  toRoam: (value: OutputDetail): unknown => DETAIL_LEVELS[value],
} as const

export const ROAM_PREFERENCES_KEY = 'adea:roam-preferences:v1'

type Followed = {
  person: string
  /** Nobody was followed on this device before, so its own choices are this person's. */
  first: boolean
  agreed: Partial<Record<SyncedPreferenceName, string>>
}
type SyncStorage = Pick<Storage, 'getItem' | 'setItem'>

function readFollowed(storage: SyncStorage | undefined): Followed | undefined {
  try {
    const saved = JSON.parse(storage?.getItem(ROAM_PREFERENCES_KEY) ?? 'null') as Followed | null
    return typeof saved?.person === 'string' && saved.agreed && typeof saved.agreed === 'object'
      ? { person: saved.person, first: saved.first === true, agreed: { ...saved.agreed } }
      : undefined
  } catch {
    return undefined
  }
}

export function syncRoamPreferences(options: {
  roam: RoamConnection<RoamPreferenceOps>
  theme: DevicePreference<ThemeMode>
  detail: DevicePreference<OutputDetail>
  storage?: SyncStorage
}): () => void {
  const { roam, storage } = options
  let followed = readFollowed(storage)
  let latest: RoamPreferences | undefined
  let stopped = false

  const save = () => {
    try {
      storage?.setItem(ROAM_PREFERENCES_KEY, JSON.stringify(followed))
    } catch {
      // Still followed until the window closes.
    }
  }
  const agree = (name: SyncedPreferenceName, value: string) => {
    if (!followed || followed.agreed[name] === value) return
    followed.agreed[name] = value
    save()
  }

  /** Settles one preference: follows Roam, sends this device's choice, or finds nothing to do. */
  const reconciler = <Value extends string>(
    name: SyncedPreferenceName,
    preference: DevicePreference<Value>
  ) => {
    let sending = false
    const reconcile = (): void => {
      const stored = latest?.values[name]
      if (stopped || sending || !latest || !stored || !followed) return
      const theirs = preference.fromRoam(stored.value)
      if (theirs === undefined) return
      const { person } = latest
      const ours = preference.read()
      if (ours === theirs) {
        agree(name, theirs)
        return
      }
      const last = followed.agreed[name]
      const keepOurs =
        last === undefined ? followed.first && theirs === preference.roamDefault : theirs === last
      if (!keepOurs) {
        // Agreed first: writing calls this again, which must find nothing left to do.
        agree(name, theirs)
        preference.write(theirs)
        return
      }
      sending = true
      const value = preference.toRoam(ours)
      void roam.call('preferences.set', { name, version: stored.version, value }).then(
        () => {
          sending = false
          if (latest?.person !== person) return
          agree(name, ours)
          // Another device's newer choice may have arrived meanwhile: only the old value goes.
          const now = latest.values[name]
          if (now && preference.fromRoam(now.value) === theirs)
            latest = { ...latest, values: { ...latest.values, [name]: { ...now, value } } }
          reconcile()
        },
        () => {
          // The choice stays on this device and is sent after the next change on either side.
          sending = false
        }
      )
    }
    return { reconcile, stop: preference.subscribe(reconcile) }
  }
  const synced = [reconciler('theme', options.theme), reconciler('detail', options.detail)]

  const stopWatch = roam.watch(
    'preferences.watch',
    {},
    {
      onEvent(event) {
        latest = event.kind === 'preferences' ? event : undefined
        if (latest && followed?.person !== latest.person) {
          followed = { person: latest.person, first: followed === undefined, agreed: {} }
          save()
        }
        for (const { reconcile } of synced) reconcile()
      },
    }
  )
  return () => {
    stopped = true
    stopWatch()
    for (const { stop } of synced) stop()
  }
}
