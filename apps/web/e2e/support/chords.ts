/**
 * Adea's default keys differ by platform (Settings › Keyboard shortcuts): a Mac uses ⌘, while
 * Windows and Linux follow their terminals and desktops. The browser under test runs on the
 * machine running the suite, so a spec presses that platform's keys.
 */
export const onMac = process.platform === 'darwin'

/** The keys for one shortcut: the Mac's, or the ones Windows and Linux share. */
export const chord = (mac: string, other: string): string => (onMac ? mac : other)

export const FOCUS_MODE = chord('Meta+Shift+f', 'Control+Shift+z')
export const MARK_UNREAD = chord('Meta+Shift+u', 'Alt+Shift+u')
export const paneMove = (direction: 'Left' | 'Right' | 'Up' | 'Down'): string =>
  chord(`Meta+Alt+Arrow${direction}`, `Alt+Shift+Arrow${direction}`)
