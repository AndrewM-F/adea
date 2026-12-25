import type { AppCommand, AppDefinition } from '@adea-ai/app-sdk/define'

type Shortcuts = Pick<
  typeof import('@adea-ai/dev-view/shortcuts'),
  'effectiveShortcuts' | 'eventMatchesChord' | 'parseChord'
>

/** Copy, cut, paste, select all, undo and redo: an app cannot take them from the rest of ADEA. */
const EDITING_KEYS = new Set(['a', 'c', 'v', 'x', 'y', 'z'])

/** The command of the open `app` whose `shortcut` a key press is, unless ADEA uses those keys. */
export function commandForKeys(
  app: AppDefinition | undefined,
  event: KeyboardEvent,
  shortcuts: Shortcuts
): (AppCommand & Readonly<{ app: AppDefinition }>) | undefined {
  if (!app?.commands?.some((command) => command.shortcut)) return undefined
  const command = app.commands.find((candidate) => {
    if (!candidate.shortcut) return false
    try {
      const chord = shortcuts.parseChord(candidate.shortcut)
      const main = chord.ctrl || chord.meta
      if (!main && !chord.alt && !/^f\d{1,2}$/.test(chord.key)) return false
      if (main && !chord.alt && EDITING_KEYS.has(chord.key)) return false
      return shortcuts.eventMatchesChord(event, chord)
    } catch {
      // Keys ADEA cannot read run nothing.
      return false
    }
  })
  if (!command) return undefined
  if (
    shortcuts.effectiveShortcuts().some((entry) => shortcuts.eventMatchesChord(event, entry.chord))
  )
    return undefined
  return { ...command, app }
}
