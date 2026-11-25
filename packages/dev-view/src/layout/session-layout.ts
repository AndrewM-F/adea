import { createCurrentSignal } from '../current-signal'

/**
 * How the Dev view lists sessions, a device preference set in Appearance › Global:
 * `horizontal` (the default) lists only projects in the sidebar and shows the selected project's
 * sessions as tabs; `vertical` nests each project's sessions under it in the sidebar.
 */
export type DevSessionLayout = 'vertical' | 'horizontal'

/** The layout before the person picks one, and after a stored value is cleared or unreadable. */
export const DEFAULT_DEV_SESSION_LAYOUT: DevSessionLayout = 'horizontal'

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
  return DEFAULT_DEV_SESSION_LAYOUT
}

const [layout, setLayout] = createCurrentSignal<DevSessionLayout | undefined>()
let savedLayout: DevSessionLayout | undefined

/**
 * Said on the window whenever the layout changes. Appearance and the Dev view can load this module
 * from different chunks (or windows), and each copy keeps its own signal; the event (and the
 * storage event from another window) keeps every copy on the person's choice, so the switch
 * applies at once instead of after a restart.
 */
export const DEV_SESSION_LAYOUT_EVENT = 'adea:dev-session-layout'

const isLayout = (value: unknown): value is DevSessionLayout =>
  value === 'vertical' || value === 'horizontal'

let listening = false
function listen(): void {
  if (listening || typeof window === 'undefined') return
  listening = true
  window.addEventListener(DEV_SESSION_LAYOUT_EVENT, (event) => {
    const next = (event as CustomEvent<unknown>).detail
    if (isLayout(next) && layout() !== next) setLayout(next)
  })
  window.addEventListener('storage', (event) => {
    if (event.key === DEV_SESSION_LAYOUT_STORAGE_KEY)
      setLayout(isLayout(event.newValue) ? event.newValue : DEFAULT_DEV_SESSION_LAYOUT)
  })
}

/** The Dev view's session layout. Every reader shares one signal. */
export function devSessionLayout(): DevSessionLayout {
  listen()
  // Before the first change the saved layout is read once and kept here, not written into the
  // signal: a read can happen during render, where Solid 2 forbids writes.
  return layout() ?? (savedLayout ??= readDevSessionLayout())
}

export function setDevSessionLayout(next: DevSessionLayout): void {
  listen()
  setLayout(next)
  try {
    const storage = browserStorage()
    // Both choices are stored: an absent key reads as the default, so removing it for the
    // non-default choice would silently undo the person's pick on the next load.
    storage?.setItem(DEV_SESSION_LAYOUT_STORAGE_KEY, next)
    storage?.removeItem(LEGACY_TABS_KEY)
  } catch {
    // The choice still applies for this page load.
  }
  if (typeof window !== 'undefined')
    window.dispatchEvent(new CustomEvent(DEV_SESSION_LAYOUT_EVENT, { detail: next }))
}

/** Sessions are tabs over the panes (the horizontal layout). */
export const devSessionTabsOn = (): boolean => devSessionLayout() === 'horizontal'
