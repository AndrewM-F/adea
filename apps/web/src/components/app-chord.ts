/*
 * The keys the framework shell draws for one of its app-wide chords (Search, the sidebar toggle),
 * read from the person's own shortcuts (Settings › Keyboard shortcuts). The registry is Dev's
 * module, loaded past the Dev boundary; until it arrives the framework's defaults stand.
 */
import type { ariaKeyshortcuts, chordCaps } from '@adea-ai/dev-view/shortcuts'

export type AppChordRegistry = {
  chordCaps: typeof chordCaps
  ariaKeyshortcuts: typeof ariaKeyshortcuts
}

export type AppChord = {
  /** Cap labels for the tooltip; empty while the shortcut is off. */
  keys: readonly string[]
  /** The chord for `aria-keyshortcuts`; undefined keeps the framework's default. */
  keyshortcuts: string | undefined
}

/** The sidebar toggle's chord: the person's keys once the registry loads, else ⌘B / Ctrl+B. */
export function sidebarToggleChord(
  registry: AppChordRegistry | undefined,
  modifier: string
): AppChord {
  if (!registry) return { keys: [modifier, 'B'], keyshortcuts: undefined }
  const keys = registry.chordCaps('app.sidebar', modifier)
  return {
    keys,
    keyshortcuts: keys.length > 0 ? registry.ariaKeyshortcuts('app.sidebar') : undefined,
  }
}
