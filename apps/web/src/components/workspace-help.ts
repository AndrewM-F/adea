import {
  ariaKeyshortcuts,
  isShortcutChanged,
  shortcutRows,
  shortcutsForView,
} from '@adea-ai/dev-view/shortcuts'
import type { HelpLink, HelpShortcut } from '@adea-ai/app-framework/app-help'
import { platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import type { WorkspaceView } from '@adea-ai/workspace-ui/workspace-view-toggle'

/** Whether the framework lists Search itself: it knows only the default keys. */
export const frameworkListsSearch = () => !isShortcutChanged('app.search')

/**
 * The person's own keys for Settings, in the form the framework binds and lists them (empty while
 * the shortcut is off); undefined leaves it its default.
 */
export const movedSettingsKeys = (): string | undefined =>
  isShortcutChanged('app.settings') ? (ariaKeyshortcuts('app.settings') ?? '') : undefined

/**
 * Adea's Help Center content for the framework's shared `ApplicationHelp`
 * dialog: Adea's app-wide chords and the ones the open view binds itself. The framework appends the
 * chords it standardizes (settings, Escape, and search at its default keys). A chord is listed only
 * in the view that handles it and while it is on, so nothing the dialog shows is inert.
 */
export function workspaceHelpShortcuts(view: WorkspaceView): readonly HelpShortcut[] {
  const mod = platformModifierKey()
  const entries = shortcutsForView(view === 'dev' ? 'dev' : 'agent', true).filter(
    (entry) =>
      entry.chord !== null &&
      entry.id !== 'app.settings' &&
      !(entry.id === 'app.search' && frameworkListsSearch())
  )
  return shortcutRows(entries, mod).map((row) => ({
    label: row.label,
    keys: [...row.keys],
  }))
}

/** The project resources the Help Center links to. */
export const workspaceHelpLinks: readonly HelpLink[] = [
  {
    label: 'GitLab project',
    description: 'Source, releases, and issues.',
    url: 'https://gitlab.com/adea-ai/ade/adea',
  },
  {
    label: 'Documentation',
    description: 'Architecture decisions and product guides.',
    url: 'https://adea.dev/docs/',
  },
  {
    label: 'Release notes',
    description: 'What changed in every shipped version.',
    url: 'https://gitlab.com/adea-ai/ade/adea/-/releases',
  },
]
