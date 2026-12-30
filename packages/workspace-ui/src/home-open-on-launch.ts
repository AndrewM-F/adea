/**
 * Whether the app should open on Home, read once at launch. It lives apart from `home-settings`
 * so the workspace shell can ask it without loading Home's layouts, backgrounds and reminders;
 * it reads the saved record the way `readHomeSettings` does, quarantine included.
 */
const HOME_SETTINGS_STORAGE_KEY = 'adea:home-settings:v1'

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>

export function homeOpensOnLaunch(storage: () => StorageLike | undefined): boolean {
  try {
    const raw = storage()?.getItem(HOME_SETTINGS_STORAGE_KEY)
    if (!raw) return false
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = undefined
    }
    const record =
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as { version?: unknown }).version === 1
        ? (parsed as { openOnLaunch?: unknown })
        : undefined
    if (record === undefined) {
      storage()?.setItem(`${HOME_SETTINGS_STORAGE_KEY}:quarantine:v1`, raw)
      return false
    }
    return typeof record.openOnLaunch === 'boolean' ? record.openOnLaunch : false
  } catch {
    return false
  }
}
