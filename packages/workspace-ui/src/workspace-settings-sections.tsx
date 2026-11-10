import type { ApplicationSettingsSection } from '@adea-ai/app-framework/app-settings'
import {
  Bot,
  Boxes,
  Brain,
  EyeOff,
  GitBranch,
  Keyboard,
  Link2,
  LockKeyhole,
  Mic,
  RefreshCw,
  Settings2,
  ShieldCheck,
  UserRound,
} from 'lucide-solid'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { Show, type JSX } from 'solid-js'

import {
  isWorkspaceScopedSection,
  settingsSectionGroups,
  settingsSectionLabels,
  settingsSections,
  workspaceScopedSettingsSections,
  type SettingsSection,
} from './settings-section'
import type { WorkspaceSettingsSection } from './workspace-settings-section'

const sectionIcons = {
  account: UserRound,
  agents: Bot,
  'source-control': GitBranch,
  'input-notifications': Mic,
  keyboard: Keyboard,
  'privacy-data': EyeOff,
  'device-sync': RefreshCw,
  integrations: Link2,
  permissions: ShieldCheck,
  workspaces: Boxes,
  'workspace-general': Settings2,
  'workspace-memory': Brain,
  'workspace-connections': LockKeyhole,
} satisfies Record<SettingsSection, typeof UserRound>

const sectionDescriptions: Record<
  Exclude<SettingsSection, keyof typeof workspaceScopedSettingsSections>,
  string
> = {
  account: 'Session and installed product information.',
  agents: 'How agent sessions open on this device, and your agents.',
  'source-control': 'GitButler branches for every agent, and when sessions get worktrees.',
  'input-notifications': 'Dictation, background music and notification preferences.',
  keyboard: 'Every chord Adea binds, and where it works.',
  'privacy-data': 'What this device can read, and what never leaves it.',
  'device-sync':
    'Keep your files reachable from your other devices, the web and your phone, even when this computer is off.',
  integrations: 'Agent profiles and the capabilities this device offers.',
  permissions: 'macOS capabilities this app is granted, with the system panes that control them.',
  workspaces: 'Pick the workspace you are working in, add another, or open one to customize it.',
}

/**
 * What a workspace-scoped settings section says about itself above its panel.
 * General and Connections say nothing: the workspace box pinned at the top of
 * the panel and the rows below already do. Memory keeps its line because it
 * states the rule that nothing becomes memory until the person accepts it.
 */
export function workspaceSectionDescription(
  section: WorkspaceSettingsSection,
  workspaceName: string
): string | undefined {
  const name = workspaceName.trim() || 'this workspace'
  return section === 'memory'
    ? `Notes for agents working in ${name}. Nothing becomes memory until you accept it.`
    : undefined
}

/**
 * Adea's sections for the shared settings dialog. The framework owns the dialog,
 * its navigation and the Appearance section; each section here only names
 * itself and renders its app-owned panel, which the host loads on demand.
 *
 * Build the list once per dialog and read changing workspace context through
 * `workspaceName`. The framework keys panels by section id and keeps the active
 * panel mounted when the list is rebuilt, so a replacement renderer for the
 * same id does not replace it. Workspace descriptions must remain reactive to
 * follow changes to the active workspace.
 */
export function workspaceSettingsSections(options: {
  workspaceName(): string
  render(section: SettingsSection): JSX.Element
}): ApplicationSettingsSection[] {
  const describe = (section: keyof typeof workspaceScopedSettingsSections) =>
    workspaceSectionDescription(workspaceScopedSettingsSections[section], options.workspaceName())
  return settingsSections.map((section) => {
    const Icon = sectionIcons[section]
    const base = {
      id: section,
      label: settingsSectionLabels[section],
      group: settingsSectionGroups[section],
      icon: <Icon aria-hidden="true" />,
    }
    if (!isWorkspaceScopedSection(section))
      return {
        ...base,
        description: sectionDescriptions[section],
        render: () => options.render(section),
      }
    return {
      ...base,
      render: () => (
        <>
          <Show when={describe(section)}>{(text) => <Text tone="muted">{text()}</Text>}</Show>
          {options.render(section)}
        </>
      ),
    }
  })
}

export {
  appearanceSettingsPlacement,
  settingsSectionHash,
  type SettingsSection,
} from './settings-section'
