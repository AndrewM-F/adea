import type { ApplicationSettingsSection } from '@adea-ai/app-framework/app-settings'
import {
  Bot,
  Boxes,
  Brain,
  EyeOff,
  Link2,
  LockKeyhole,
  Mic,
  RefreshCw,
  Settings2,
  ShieldCheck,
  UserRound,
} from 'lucide-solid'
import { Text } from '@adea-ai/ui/components/ui/typography'
import type { JSX } from 'solid-js'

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
  'input-notifications': Mic,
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
  agents: 'Durable identity and explicit profile references.',
  'input-notifications': 'Desktop dictation and bounded notification preferences.',
  'privacy-data':
    'Understand what this device can access without exposing cryptographic internals.',
  'device-sync':
    'Keep your files reachable from your other devices, the web and your phone, even when this computer is off.',
  integrations: 'Control Plane-owned descriptors, not a second plugin system.',
  permissions: 'macOS capabilities this app is granted, with the system panes that control them.',
  workspaces: 'Pick the workspace you are working in, add another, or open one to customize it.',
}

/** What each workspace-scoped settings section says about itself. */
export function workspaceSectionDescription(
  section: WorkspaceSettingsSection,
  workspaceName: string
): string {
  return {
    general: 'How this workspace looks and where it opens.',
    memory: `Notes for agents working in ${workspaceName}. Nothing becomes memory until you accept it.`,
    connections: 'Where agents run and how they sign in.',
  }[section]
}

/**
 * Adea's sections for the shared settings dialog. The framework owns the dialog,
 * its navigation and the Appearance section; each section here only names
 * itself and renders its app-owned panel, which the host loads on demand.
 *
 * Build the list once per dialog and keep it: the framework mounts one panel per
 * section object, so a rebuilt list remounts the open panel and drops its state
 * (an open confirmation, a draft). The workspace is therefore read through
 * `workspaceName`, and the workspace sections render their own description,
 * which names the workspace and must follow it when the active workspace changes.
 */
export function workspaceSettingsSections(options: {
  workspaceName(): string
  render(section: SettingsSection): JSX.Element
}): ApplicationSettingsSection[] {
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
          <Text tone="muted">
            {workspaceSectionDescription(
              workspaceScopedSettingsSections[section],
              options.workspaceName()
            )}
          </Text>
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
