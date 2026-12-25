// Links to one place's settings: `#settings/workspace-overrides/<place id>`. Roam's place ids never
// change, so a link still opens the right project after it is renamed or moved.
const PREFIX = '#settings/workspace-overrides/'

let chosen: string | undefined
const listeners = new Set<() => void>()

/** The place whose settings were last opened, by link or by choice. */
export const chosenRoamPlace = (): string | undefined => chosen

export function chooseRoamPlace(place: string): void {
  if (place === chosen) return
  chosen = place
  for (const listener of listeners) listener()
}

export function subscribeRoamPlace(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export const roamPlaceHash = (place: string): string => `${PREFIX}${encodeURIComponent(place)}`

/** Chooses the place a link names and returns the section's own link, which is what Settings opens. */
export function takeRoamPlaceHash(hash: string): string | undefined {
  if (!hash.startsWith(PREFIX)) return undefined
  try {
    const place = decodeURIComponent(hash.slice(PREFIX.length))
    if (place.length > 0 && place.length <= 256) chooseRoamPlace(place)
  } catch {
    // A damaged link still opens the section.
  }
  return PREFIX.slice(0, -1)
}
