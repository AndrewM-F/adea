import type { ApplicationSettingsSection } from '@adea-ai/app-framework/app-settings'
import { VoiceSettingsPanel, type VoiceClient } from '@adea-ai/app-framework/voice'
import {
  ArchiveRestore,
  AudioLines,
  Bot,
  Boxes,
  Brain,
  Cable,
  Code2,
  EyeOff,
  GitBranch,
  Keyboard,
  MessagesSquare,
  Mic,
  RefreshCw,
  Server,
  Settings2,
  ShieldCheck,
  SquareTerminal,
  UserRound,
} from '@lucide/solid'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { onSettled, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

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
  agents: MessagesSquare,
  'source-control': GitBranch,
  'input-notifications': Mic,
  voice: AudioLines,
  terminal: SquareTerminal,
  code: Code2,
  keyboard: Keyboard,
  'privacy-data': EyeOff,
  'device-sync': RefreshCw,
  permissions: ShieldCheck,
  'archived-sessions': ArchiveRestore,
  workspaces: Boxes,
  'workspace-general': Settings2,
  'workspace-providers': Bot,
  'workspace-machines': Server,
  'workspace-connections': Cable,
  'workspace-memory': Brain,
} satisfies Record<SettingsSection, typeof UserRound>

const sectionDescriptions: Record<
  Exclude<SettingsSection, keyof typeof workspaceScopedSettingsSections>,
  string
> = {
  account: 'Session and installed product information.',
  agents: 'Sessions and agents on this device.',
  'source-control': 'Agent branches and worktrees.',
  'input-notifications': 'Composer, background music and notification preferences.',
  voice: 'Dictation, read aloud and speech models.',
  terminal: 'Theme, font, shell and toolbar for terminals.',
  code: 'Theme, font and editor options for code.',
  keyboard: 'Every chord ADEA binds, and where it works.',
  'privacy-data': 'What this device can read, and what never leaves it.',
  'device-sync': 'Reach your files from any device, even when this one is off.',
  permissions: 'macOS access granted to ADEA, and what this device can do.',
  'archived-sessions': 'Unarchive or delete archived sessions.',
  workspaces: 'Switch, add or customize workspaces.',
}

/**
 * What a workspace-scoped settings section says about itself above its panel.
 * General, Providers, Machines and Connections say nothing: the workspace box pinned at the top of
 * the panel and the rows below already do. Memory keeps its line because it
 * states the rule that nothing becomes memory until the person accepts it.
 */
export function workspaceSectionDescription(
  section: WorkspaceSettingsSection,
  workspaceName: string
): string | undefined {
  const name = workspaceName.trim() || 'this workspace'
  return section === 'memory'
    ? `Notes for agents working in ${name}. You approve every note.`
    : undefined
}

/**
 * The framework panel marks its switches with `data-voice-switch`, but the shared
 * `Switch` keeps arbitrary data attributes on its group wrapper. The hook means
 * the switch itself, so put it on the native `role="switch"` input that carries
 * the state; a consumer selecting the hook then finds a checkbox it can check.
 */
function VoiceSettings(props: { client: VoiceClient }) {
  let panel: HTMLDivElement | undefined
  onSettled(() => {
    const root = panel
    if (!root) return
    const moveSwitchHooks = () => {
      for (const control of root.querySelectorAll<HTMLElement>('[data-voice-switch]')) {
        const input = control.querySelector<HTMLInputElement>('input[role="switch"]')
        if (!input) continue
        const marker = control.getAttribute('data-voice-switch')
        control.removeAttribute('data-voice-switch')
        if (marker !== null) input.setAttribute('data-voice-switch', marker)
      }
    }
    moveSwitchHooks()
    const observer = new MutationObserver(moveSwitchHooks)
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-voice-switch'],
    })
    return () => observer.disconnect()
  })
  return (
    <div class="contents" ref={(element) => (panel = element)}>
      <VoiceSettingsPanel client={props.client} />
    </div>
  )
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
  /** The device's voice client; the Voice section renders the framework's panel over it. */
  voice?: () => VoiceClient | undefined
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
    if (section === 'voice')
      return {
        ...base,
        description: sectionDescriptions[section],
        render: () => (
          <Show when={options.voice?.()} fallback={options.render(section)}>
            {(client) => <VoiceSettings client={client()} />}
          </Show>
        ),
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

/** The device sections Settings can show before any workspace has opened. */
export const startSurfaceSettingsSections = ['keyboard', 'device-sync', 'permissions'] as const

export type StartSurfaceSettingsSection = (typeof startSurfaceSettingsSections)[number]

/**
 * Settings for the desktop start surface, when no workspace could open: only the sections that
 * belong to this device and need no workspace, named, grouped and described as the full dialog
 * names them. Permissions is left out when the host has no permissions service.
 */
export function startSurfaceSettings(options: {
  hasPermissions: boolean
  render(section: StartSurfaceSettingsSection): JSX.Element
}): ApplicationSettingsSection[] {
  return startSurfaceSettingsSections
    .filter((section) => section !== 'permissions' || options.hasPermissions)
    .map((section) => {
      const Icon = sectionIcons[section]
      return {
        id: section,
        label: settingsSectionLabels[section],
        group: settingsSectionGroups[section],
        icon: <Icon aria-hidden="true" />,
        description: sectionDescriptions[section],
        render: () => options.render(section),
      }
    })
}

export {
  appearanceSettingsPlacement,
  settingsSectionHash,
  type SettingsSection,
} from './settings-section'
