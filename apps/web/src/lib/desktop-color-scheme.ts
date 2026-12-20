// The desktop's dark or light for the window's colour-scheme query, through the head script in
// desktop-color-scheme-script.ts. This module imports nothing, so the desktop entry's chunks never
// import the root route's chunk back.

export type DesktopColorScheme = 'light' | 'dark'

type SchemeWindow = Window & {
  adeaDesktopColorScheme?: (scheme: DesktopColorScheme | null) => void
}

/**
 * The desktop's dark or light for the window's colour-scheme query, or null for the window's own
 * answer. Changes reach every listener, the theme provider's among them.
 */
export function setDesktopColorScheme(
  scheme: DesktopColorScheme | null,
  target: SchemeWindow | undefined = typeof window === 'undefined' ? undefined : window
): void {
  target?.adeaDesktopColorScheme?.(scheme)
}
