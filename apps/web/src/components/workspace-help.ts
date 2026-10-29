import type { HelpLink, HelpShortcut } from '@adea-ai/app-framework/app-help'
import { platformModifierKey } from '@adea-ai/ui/components/ui/kbd'

/**
 * Adea's Help Center content for the framework's shared `ApplicationHelp`
 * dialog: the shortcuts the workspace shell binds itself. The framework
 * appends the chords it standardizes (search, settings, Escape).
 */
export function workspaceHelpShortcuts(): readonly HelpShortcut[] {
  const mod = platformModifierKey()
  return [
    { label: 'Search the conversation', keys: [mod, 'F'] },
    { label: 'Mark everything as read', keys: [mod, '⇧', 'A'] },
    { label: 'Mark the channel unread', keys: [mod, '⇧', 'U'] },
    { label: 'Focus the composer', keys: [mod, '⇧', 'M'] },
    { label: 'Move between channels', keys: ['Alt', '↑/↓'] },
  ]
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
