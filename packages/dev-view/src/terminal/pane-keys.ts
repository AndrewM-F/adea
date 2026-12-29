// Key routing for the terminal surface (issue #396): full-screen TUIs get
// every key unchanged, and the pane intercepts only its own explicit
// shortcuts.
//
// The pinned regression this fixes: an earlier pane intercepted plain
// Ctrl+F/Cmd+F on the surface, which corrupts readline and TUI programs
// (Ctrl+F is forward-char). The search shortcut now requires the Shift
// modifier on Ctrl (the platform convention) or the meta key on macOS, and
// copy mirrors it, so unmodified control keys always reach the PTY byte for
// byte. IME composition keydowns (isComposing / keyCode 229) are never
// intercepted, so composition confirm/cancel keys are untouched.
import { matchShortcut, shortcutPlatform } from '../shortcuts'
import type { EditorMode } from './editor'

/** The minimal key facts the routing decision needs (DOM-event shaped). */
export type PaneKeyEvent = Readonly<{
  key: string
  /** The physical key, read for Alt and Shift chords (see `chordKeyOf`). */
  code?: string
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  isComposing?: boolean
  /** Legacy composition marker (Safari/Chrome fire keyCode 229). */
  keyCode?: number
}>

export type PaneKeyAction = 'search' | 'copy-selection' | 'leave' | 'none'

/** True while an IME composition owns the keyboard. */
export function isImeComposing(event: PaneKeyEvent): boolean {
  return event.isComposing === true || event.keyCode === 229
}

/**
 * Search (`dev.terminal-search`): Cmd+F on macOS, Ctrl+Shift+F elsewhere by default. Never plain
 * Ctrl+F (readline's forward-char) unless the person chose it.
 */
const isSearchShortcut = (event: PaneKeyEvent) => matchShortcut(event, 'dev.terminal-search')

/** Copy selection (`dev.terminal-copy`): Cmd+C on macOS, Ctrl+Shift+C elsewhere by default. */
const isCopyShortcut = (event: PaneKeyEvent) =>
  matchShortcut(event, 'dev.terminal-copy') || isInsertCopy(event)

/**
 * Ctrl+Insert, the old universal copy, always copies too: Omarchy's Super+C sends it to every app,
 * so a person there copies from a terminal the way they copy everywhere else.
 */
const isInsertCopy = (event: PaneKeyEvent) =>
  event.key === 'Insert' && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey

/**
 * Plain Ctrl+V off a Mac lets the browser's paste event run instead of xterm encoding raw 0x16:
 * Omarchy's Super+V (and Linux/Windows Ctrl+V) sends it to non-terminal windows like Adea. On
 * macOS Cmd+V already fires paste, so Ctrl+V stays raw 0x16 for media paste, readline and Vim.
 */
export function isSurfacePasteKey(
  event: PaneKeyEvent,
  mode: EditorMode = 'compose',
  rawProgram = false
): boolean {
  if (mode === 'raw' || rawProgram) return false
  if (isImeComposing(event) || shortcutPlatform() === 'mac') return false
  return (
    event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === 'v'
  )
}

/**
 * Routes one surface keydown. `'none'` hands the key to the terminal
 * untouched; the pane actions execute in the pane and must never reach
 * the PTY. Both modes route identically — raw mode is pass-through by
 * construction, and the editor (compose mode) is a separate element that
 * rarely sees surface keys at all.
 */
export function routePaneKey(event: PaneKeyEvent, _mode: EditorMode): PaneKeyAction {
  if (isImeComposing(event)) return 'none'
  if (isSearchShortcut(event)) return 'search'
  if (isCopyShortcut(event)) return 'copy-selection'
  if (matchShortcut(event, 'dev.terminal-leave')) return 'leave'
  return 'none'
}
