import { createSignal } from 'solid-js'

/**
 * Appearance › Global "Tooltips", a device preference: `theme` (the default) paints every tip on
 * the theme's overlay surface, like a menu; `inverted` paints the high-contrast chip, foreground
 * on background.
 *
 * The choice is one attribute on the document root, `data-tooltip-style="inverted"`, which
 * @adea-ai/ui's stylesheet keys every tip off (Tooltip, the rail's tips and the shortcut caps in
 * them), portaled tips included. The default writes nothing, so a ui release that predates the
 * attribute simply ignores it. The names match `@adea-ai/ui/lib/tooltip-style`; they are restated
 * here so this module runs against a ui that does not ship that file.
 */
export type TooltipStyle = 'theme' | 'inverted'

export const DEFAULT_TOOLTIP_STYLE: TooltipStyle = 'theme'
export const TOOLTIP_STYLE_ATTRIBUTE = 'data-tooltip-style'
export const TOOLTIP_STYLE_STORAGE_KEY = 'adea.appearance.tooltip-style.v1'
/**
 * Said on the window whenever the style changes, so every copy of this module (Appearance and the
 * shell can load it from different chunks) stays on the person's choice; another window hears the
 * storage event instead.
 */
export const TOOLTIP_STYLE_EVENT = 'adea:tooltip-style'

type StyleStorage = Pick<Storage, 'getItem' | 'setItem'>

function browserStorage(): StyleStorage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

export const normalizeTooltipStyle = (value: unknown): TooltipStyle =>
  value === 'inverted' ? 'inverted' : DEFAULT_TOOLTIP_STYLE

/** The saved style; blocked storage and anything unreadable read as the default. */
export function readTooltipStyle(
  storage: StyleStorage | undefined = browserStorage()
): TooltipStyle {
  try {
    return normalizeTooltipStyle(storage?.getItem(TOOLTIP_STYLE_STORAGE_KEY))
  } catch {
    return DEFAULT_TOOLTIP_STYLE
  }
}

/** Writes the style on a document root: the attribute for `inverted`, none for the default. */
export function applyTooltipStyle(style: TooltipStyle, root: Element | undefined): void {
  if (!root) return
  if (style === 'inverted') root.setAttribute(TOOLTIP_STYLE_ATTRIBUTE, 'inverted')
  else root.removeAttribute(TOOLTIP_STYLE_ATTRIBUTE)
}

// The signal only notifies readers; the value is the plain copy beside it. Solid 2 applies a write
// on the next flush, and a window that follows a pick reads the style straight back.
const [styleVersion, bumpStyle] = createSignal(0)
let current: TooltipStyle | undefined

/** The person's tooltip style. Every reader shares one signal. */
export function tooltipStyle(): TooltipStyle {
  styleVersion()
  // The saved style is read once, on first use, not at import.
  return (current ??= readTooltipStyle())
}

function commit(next: TooltipStyle): void {
  if (current === next) return
  current = next
  bumpStyle((version) => version + 1)
}

const documentRoot = () => (typeof document === 'undefined' ? undefined : document.documentElement)

/** Picks a style: kept on this device, applied to this window at once, and said to the others. */
export function setTooltipStyle(next: TooltipStyle): void {
  const value = normalizeTooltipStyle(next)
  commit(value)
  applyTooltipStyle(value, documentRoot())
  try {
    // Both choices are stored: the key is the record of a pick, and a later default can change
    // without moving someone who chose the theme look.
    browserStorage()?.setItem(TOOLTIP_STYLE_STORAGE_KEY, value)
  } catch {
    // The choice still applies for this page load.
  }
  if (typeof window !== 'undefined')
    window.dispatchEvent(new CustomEvent(TOOLTIP_STYLE_EVENT, { detail: value }))
}

/**
 * Applies the saved style to this window's document root and keeps it current: a pick in this
 * window (from any copy of the module) or another window's pick through storage. Returns the
 * cleanup. The app installs it once where it mounts.
 */
export function installTooltipStyle(
  win: Window | undefined = typeof window === 'undefined' ? undefined : window
): () => void {
  if (!win) return () => {}
  const root = win.document.documentElement
  const follow = (next: TooltipStyle) => {
    commit(next)
    applyTooltipStyle(next, root)
  }
  applyTooltipStyle(tooltipStyle(), root)
  const onEvent = (event: Event) => follow(normalizeTooltipStyle((event as CustomEvent).detail))
  const onStorage = (event: StorageEvent) => {
    if (event.key === TOOLTIP_STYLE_STORAGE_KEY) follow(normalizeTooltipStyle(event.newValue))
  }
  win.addEventListener(TOOLTIP_STYLE_EVENT, onEvent)
  win.addEventListener('storage', onStorage)
  return () => {
    win.removeEventListener(TOOLTIP_STYLE_EVENT, onEvent)
    win.removeEventListener('storage', onStorage)
  }
}
