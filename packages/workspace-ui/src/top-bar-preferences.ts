import { browserStorage } from '@adea-ai/state/persisted-storage'
import { createSignal } from 'solid-js'

/**
 * Appearance › Top bar customization: which trailing action buttons show in the frame's top bar,
 * their order, and whether the leading Back/Forward arrows show. Saved per device, kept in sync
 * across chunks in this window (via a custom event) and across windows (via `storage`).
 */
export const TOP_BAR_ACTIONS = [
  'resources',
  'appearance',
  'notifications',
  'search',
  'settings',
  'help',
] as const

export type TopBarActionId = (typeof TOP_BAR_ACTIONS)[number]

/** The actions shown in the top bar by default, in their canonical order. */
export const DEFAULT_TOP_BAR_ACTIONS: readonly TopBarActionId[] = [
  'resources',
  'appearance',
  'notifications',
] as const

export const TOP_BAR_ACTION_LABELS: Readonly<Record<TopBarActionId, string>> = {
  resources: 'Runtime resources',
  appearance: 'Appearance',
  notifications: 'Notifications',
  search: 'Search',
  settings: 'Settings',
  help: 'Help',
}

export type TopBarPreferencesV1 = Readonly<{
  version: 1
  /** Visible trailing action buttons, in display order. */
  actions: readonly TopBarActionId[]
  /** Whether Back and Forward history arrows show on the left of the top bar. */
  showNavigation: boolean
}>

export const TOP_BAR_PREFERENCES_STORAGE_KEY = 'adea:top-bar-preferences:v1'
export const TOP_BAR_PREFERENCES_EVENT = 'adea:top-bar-preferences'

export const defaultTopBarPreferences: TopBarPreferencesV1 = Object.freeze({
  version: 1,
  actions: Object.freeze([...DEFAULT_TOP_BAR_ACTIONS]),
  showNavigation: true,
})

export function isTopBarAction(value: string): value is TopBarActionId {
  return (TOP_BAR_ACTIONS as readonly string[]).includes(value)
}

function sameActions(a: readonly TopBarActionId[], b: readonly TopBarActionId[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index])
}

function samePreferences(a: TopBarPreferencesV1, b: TopBarPreferencesV1): boolean {
  return a.showNavigation === b.showNavigation && sameActions(a.actions, b.actions)
}

/** Parse a stored or event-carried record; unknown versions and corrupt data fall back safely. */
export function normalizeTopBarPreferences(raw: unknown): TopBarPreferencesV1 {
  if (typeof raw !== 'object' || raw === null) return defaultTopBarPreferences
  const record = raw as Record<string, unknown>
  if (record.version !== 1 || !Array.isArray(record.actions)) return defaultTopBarPreferences
  const seen = new Set<TopBarActionId>()
  const actions: TopBarActionId[] = []
  for (const item of record.actions) {
    if (typeof item === 'string' && isTopBarAction(item) && !seen.has(item)) {
      seen.add(item)
      actions.push(item)
    }
  }
  const showNavigation = typeof record.showNavigation === 'boolean' ? record.showNavigation : true
  return Object.freeze({
    version: 1,
    actions: Object.freeze(actions),
    showNavigation,
  })
}

type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem'>

export function readTopBarPreferences(
  storage: PreferenceStorage | undefined = browserStorage()
): TopBarPreferencesV1 {
  try {
    const raw = storage?.getItem(TOP_BAR_PREFERENCES_STORAGE_KEY)
    if (!raw) return defaultTopBarPreferences
    return normalizeTopBarPreferences(JSON.parse(raw))
  } catch {
    return defaultTopBarPreferences
  }
}

export function writeTopBarPreferences(
  preferences: TopBarPreferencesV1,
  storage: PreferenceStorage | undefined = browserStorage()
): void {
  try {
    storage?.setItem(TOP_BAR_PREFERENCES_STORAGE_KEY, JSON.stringify(preferences))
  } catch {
    // Persistence is best-effort; the in-memory preference still applies.
  }
}

/** The actions currently hidden from the top bar, in catalog order. */
export function hiddenTopBarActions(preferences: TopBarPreferencesV1): readonly TopBarActionId[] {
  return TOP_BAR_ACTIONS.filter((id) => !preferences.actions.includes(id))
}

/**
 * Places `id` into the visible top-bar actions at `index` (clamped, defaults to end) when
 * `visible` is true, or removes it when `visible` is false.
 */
export function placeTopBarAction(
  preferences: TopBarPreferencesV1,
  id: TopBarActionId,
  visible: boolean,
  index?: number
): TopBarPreferencesV1 {
  const without = preferences.actions.filter((candidate) => candidate !== id)
  let nextActions: TopBarActionId[]
  if (!visible) {
    nextActions = without
  } else {
    const at =
      index === undefined
        ? without.length
        : Math.max(0, Math.min(without.length, Math.trunc(index)))
    nextActions = [...without]
    nextActions.splice(at, 0, id)
  }
  if (sameActions(preferences.actions, nextActions)) return preferences
  return Object.freeze({
    version: 1,
    actions: Object.freeze(nextActions),
    showNavigation: preferences.showNavigation,
  })
}

/**
 * Keyboard step for a focused action chip: Left and Right move within the visible row; stepping
 * right past the end hides the action, and stepping left on a hidden action appends it to the row.
 */
export function stepTopBarAction(
  preferences: TopBarPreferencesV1,
  id: TopBarActionId,
  delta: -1 | 1
): TopBarPreferencesV1 {
  const currentIndex = preferences.actions.indexOf(id)
  if (currentIndex === -1) {
    return delta === -1 ? placeTopBarAction(preferences, id, true) : preferences
  }
  const target = currentIndex + delta
  if (target < 0) return preferences
  if (target >= preferences.actions.length) return placeTopBarAction(preferences, id, false)
  return placeTopBarAction(preferences, id, true, target)
}

export function setTopBarNavigationVisible(
  preferences: TopBarPreferencesV1,
  showNavigation: boolean
): TopBarPreferencesV1 {
  if (preferences.showNavigation === showNavigation) return preferences
  return Object.freeze({
    version: 1,
    actions: preferences.actions,
    showNavigation,
  })
}

export function isDefaultTopBarPreferences(preferences: TopBarPreferencesV1): boolean {
  return samePreferences(preferences, defaultTopBarPreferences)
}

export function resetTopBarPreferences(): TopBarPreferencesV1 {
  return defaultTopBarPreferences
}

const [prefsVersion, bumpPrefs] = createSignal(0)
let current: TopBarPreferencesV1 | undefined
let listenersInstalled = false

function commit(next: TopBarPreferencesV1): void {
  const normalized = normalizeTopBarPreferences(next)
  if (current && samePreferences(current, normalized)) return
  current = normalized
  bumpPrefs((version) => version + 1)
}

function ensureListeners(): void {
  if (listenersInstalled || typeof window === 'undefined') return
  listenersInstalled = true
  window.addEventListener(TOP_BAR_PREFERENCES_EVENT, (event) => {
    commit(normalizeTopBarPreferences((event as CustomEvent).detail))
  })
  window.addEventListener('storage', (event: StorageEvent) => {
    if (event.key === null || event.key === TOP_BAR_PREFERENCES_STORAGE_KEY) {
      commit(readTopBarPreferences())
    }
  })
}

/** Reactive read of this device's top-bar preferences. */
export function topBarPreferences(): TopBarPreferencesV1 {
  ensureListeners()
  prefsVersion()
  return (current ??= readTopBarPreferences())
}

/** Updates top-bar preferences, persists them, and notifies all listeners in this and other windows. */
export function updateTopBarPreferences(
  updater: (previous: TopBarPreferencesV1) => TopBarPreferencesV1
): TopBarPreferencesV1 {
  ensureListeners()
  const previous = (current ??= readTopBarPreferences())
  const next = normalizeTopBarPreferences(updater(previous))
  commit(next)
  writeTopBarPreferences(next)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(TOP_BAR_PREFERENCES_EVENT, { detail: next }))
  }
  return next
}

/** Test helper: resets the cached in-memory preference state so the next read reloads storage. */
export function resetTopBarPreferencesCacheForTests(): void {
  current = undefined
  bumpPrefs((version) => version + 1)
}
