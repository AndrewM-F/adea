// The Electrobun surfaces pop-out windows and window capture use beyond the declared types
// (@adea-ai/app-framework/electrobun-types): the display list and global shortcuts. Each is read
// from the module only when present and shaped as expected, so a shell without one degrades to
// "unknown displays" (remembered positions are not trusted) or "shortcut unavailable" (Settings
// says so) instead of failing to start.
import type { DisplayArea } from './app-windows'
import type { GlobalShortcuts } from './window-capture'

type Rect = { x?: unknown; y?: unknown; width?: unknown; height?: unknown }

function rect(value: unknown): DisplayArea | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const { x, y, width, height } = value as Rect
  if (![x, y, width, height].every((part) => typeof part === 'number' && Number.isFinite(part)))
    return undefined
  if ((width as number) <= 0 || (height as number) <= 0) return undefined
  return { x: x as number, y: y as number, width: width as number, height: height as number }
}

/** The connected displays' work areas, or undefined when this Electrobun cannot list them. */
export function electrobunDisplays(module: object): readonly DisplayArea[] | undefined {
  const screen = (module as { Screen?: { getAllDisplays?: unknown } }).Screen
  if (!screen || typeof screen.getAllDisplays !== 'function') return undefined
  try {
    const listed = (screen.getAllDisplays as () => unknown)()
    if (!Array.isArray(listed)) return undefined
    const displays: DisplayArea[] = []
    for (const entry of listed) {
      const display = entry as { workArea?: unknown; bounds?: unknown; isPrimary?: unknown }
      const area = rect(display.workArea) ?? rect(display.bounds)
      if (area) displays.push({ ...area, ...(display.isPrimary === true ? { primary: true } : {}) })
    }
    return displays.length > 0 ? displays : undefined
  } catch {
    return undefined
  }
}

/** Electrobun's global shortcuts, or undefined when this Electrobun has none. */
export function electrobunGlobalShortcuts(module: object): GlobalShortcuts | undefined {
  const api = (module as { GlobalShortcut?: { register?: unknown; unregister?: unknown } })
    .GlobalShortcut
  if (!api || typeof api.register !== 'function' || typeof api.unregister !== 'function')
    return undefined
  const register = api.register as (accelerator: string, callback: () => void) => unknown
  const unregister = api.unregister as (accelerator: string) => unknown
  return {
    // Electrobun answers false (or throws) when another app or the OS holds the accelerator.
    register: (accelerator, callback) => register.call(api, accelerator, callback) !== false,
    unregister: (accelerator) => {
      unregister.call(api, accelerator)
    },
  }
}

/** A `before-quit` event: a handler cancels the native quit with `response = { allow: false }`. */
export type ElectrobunBeforeQuitEvent = { response?: { allow: boolean } }

/**
 * Electrobun's application event emitter (`Electrobun.events`, on the default export), or
 * undefined when this Electrobun has none.
 */
export function electrobunBeforeQuitEvents(
  module: object
):
  | { on(name: 'before-quit', handler: (event: ElectrobunBeforeQuitEvent) => void): unknown }
  | undefined {
  const sdk = (module as { default?: { events?: { on?: unknown } } }).default
  const events = sdk?.events
  if (!events || typeof events.on !== 'function') return undefined
  const on = events.on as (
    name: string,
    handler: (event: ElectrobunBeforeQuitEvent) => void
  ) => unknown
  return { on: (name, handler) => on.call(events, name, handler) }
}
