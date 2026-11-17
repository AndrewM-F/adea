import { createSignal } from 'solid-js'

/**
 * How the Dev view lists sessions, a device preference set in Appearance › Global:
 * `vertical` (the default) nests each project's sessions under it in the sidebar; `horizontal`
 * lists only projects in the sidebar and shows the selected project's sessions as tabs.
 */
export type DevSessionLayout = 'vertical' | 'horizontal'

export const DEV_SESSION_LAYOUT_STORAGE_KEY = 'adea.dev-sessions.layout.v1'
/** The earlier Tabs switch; on meant tabs above the panes, which is now the horizontal layout. */
const LEGACY_TABS_KEY = 'adea.dev-tabs.enabled.v1'

type LayoutStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function browserStorage(): LayoutStorage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

/** Reads the saved layout, carrying the old Tabs switch over once. */
export function readDevSessionLayout(
  storage: LayoutStorage | undefined = browserStorage()
): DevSessionLayout {
  try {
    const saved = storage?.getItem(DEV_SESSION_LAYOUT_STORAGE_KEY)
    if (saved === 'vertical' || saved === 'horizontal') return saved
    if (storage?.getItem(LEGACY_TABS_KEY) === 'true') {
      storage.setItem(DEV_SESSION_LAYOUT_STORAGE_KEY, 'horizontal')
      storage.removeItem(LEGACY_TABS_KEY)
      return 'horizontal'
    }
  } catch {
    // Blocked storage reads as the default.
  }
  return 'vertical'
}

const [layout, setLayout] = createSignal<DevSessionLayout | undefined>()

/** The Dev view's session layout. Every reader shares one signal. */
export function devSessionLayout(): DevSessionLayout {
  const current = layout()
  if (current !== undefined) return current
  const saved = readDevSessionLayout()
  setLayout(saved)
  return saved
}

export function setDevSessionLayout(next: DevSessionLayout): void {
  setLayout(next)
  try {
    const storage = browserStorage()
    if (next === 'vertical') storage?.removeItem(DEV_SESSION_LAYOUT_STORAGE_KEY)
    else storage?.setItem(DEV_SESSION_LAYOUT_STORAGE_KEY, next)
    storage?.removeItem(LEGACY_TABS_KEY)
  } catch {
    // The choice still applies for this page load.
  }
}

/** Sessions are tabs over the panes (the horizontal layout). */
export const devSessionTabsOn = (): boolean => devSessionLayout() === 'horizontal'
