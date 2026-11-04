import { shortcutRows, shortcutsForView } from '@adea-ai/dev-view/shortcuts'
import type { HelpLink, HelpShortcut } from '@adea-ai/app-framework/app-help'
import { platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import type { WorkspaceView } from '@adea-ai/workspace-ui/workspace-view-toggle'

/**
 * Adea's Help Center content for the framework's shared `ApplicationHelp`
 * dialog: the shortcuts the open view binds itself. The framework appends the
 * chords it standardizes (search, settings, Escape). A chord is listed only in
 * the view that handles it, so nothing the dialog shows is inert.
 */
export function workspaceHelpShortcuts(view: WorkspaceView): readonly HelpShortcut[] {
  const mod = platformModifierKey()
  return shortcutRows(shortcutsForView(view === 'dev' ? 'dev' : 'agent'), mod).map((row) => ({
    label: row.label,
    keys: [...row.keys],
  }))
}

/** The project resources the Help Center links to. */
export const workspaceHelpLinks: readonly HelpLink[] = [
  {
    label: 'GitHub project',
    description: 'Source, releases, and issues.',
    url: 'https://github.com/adea-ai/adea',
  },
  {
    label: 'Documentation',
    description: 'Architecture decisions and product guides.',
    url: 'https://github.com/adea-ai/adea/tree/main/docs',
  },
  {
    label: 'Release notes',
    description: 'What changed in every shipped version.',
    url: 'https://github.com/adea-ai/adea/releases',
  },
]
