import type { ApplicationSettingsSection } from '@adea-ai/app-framework/app-settings'
import {
  VoiceSettingsPanel,
  type VoiceClient,
  type VoicePermission,
} from '@adea-ai/app-framework/voice'
import {
  ArchiveRestore,
  AudioLines,
  Blocks,
  Bot,
  Boxes,
  Brain,
  Cable,
  Code2,
  EyeOff,
  GitBranch,
  Keyboard,
  MessageSquareText,
  MessagesSquare,
  Mic,
  Network,
  Play,
  RefreshCw,
  Server,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  ShieldHalf,
  SquareTerminal,
  UserRound,
} from '@lucide/solid'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { DotBadge } from '@adea-ai/ui/components/ui/badge'
import { createSignal, onSettled, Show } from 'solid-js'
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
import {
  microphoneNote,
  microphoneSettingsOpener,
  observePermission,
} from './voice-microphone-note'

const sectionIcons = {
  account: UserRound,
  machines: Network,
  'machine-execution': Play,
  'machine-agents': Blocks,
  'machine-providers': Bot,
  'machine-connections': Cable,
  'machine-permissions': ShieldHalf,
  agents: MessagesSquare,
  'source-control': GitBranch,
  'input-notifications': Mic,
  voice: AudioLines,
  prompts: MessageSquareText,
  terminal: SquareTerminal,
  code: Code2,
  keyboard: Keyboard,
  'privacy-data': EyeOff,
  'device-sync': RefreshCw,
  permissions: ShieldCheck,
  'archived-sessions': ArchiveRestore,
  workspaces: Boxes,
  'workspace-general': Settings2,
  'workspace-machines': Server,
  'workspace-overrides': SlidersHorizontal,
  'workspace-memory': Brain,
} satisfies Record<SettingsSection, typeof UserRound>

const sectionDescriptions: Record<
  Exclude<SettingsSection, keyof typeof workspaceScopedSettingsSections>,
  string
> = {
  account: 'Session and installed product information.',
  machines: 'This computer and the machines it reaches.',
  'machine-execution': 'How new sessions run on this machine.',
  'machine-agents': 'Harnesses installed on this machine.',
  'machine-providers': 'Sign-ins, API keys and the models agents use.',
  'machine-connections': 'Command-line tools agents can use here.',
  'machine-permissions': 'What this machine allows and can do.',
  agents: 'Sessions and agents on this device.',
  'source-control': 'Agent branches and worktrees.',
  'input-notifications': 'Composer, background music and notification preferences.',
  voice: 'Dictation, read aloud and speech models.',
  prompts: 'Your own prompts for new conversations.',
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
 * General says nothing: the workspace box pinned at the top of the panel and the rows below
 * already do. Machines and Overrides say what a workspace changes, since the setup itself lives
 * under Machines. Memory keeps its line because it states the rule that nothing becomes memory
 * until the person accepts it.
 */
export function workspaceSectionDescription(
  section: WorkspaceSettingsSection,
  workspaceName: string
): string | undefined {
  const name = workspaceName.trim() || 'this workspace'
  if (section === 'memory') return `Notes for agents working in ${name}. You approve every note.`
  if (section === 'machines') return `The machines ${name} uses.`
  if (section === 'overrides') return `What ${name} uses instead of each machine's own setup.`
  return undefined
}

/**
 * The framework panel marks its switches with `data-voice-switch`, but the shared
 * `Switch` keeps arbitrary data attributes on its group wrapper. The hook means
 * the switch itself, so put it on the native `role="switch"` input that carries
 * the state; a consumer selecting the hook then finds a checkbox it can check.
 */
function VoiceSettings(props: { client: VoiceClient }) {
  let panel: HTMLDivElement | undefined
  // Why the microphone is not simply allowed, from the shell's reason on the permission report.
  const [permission, setPermission] = createSignal<VoicePermission>()
  const client = observePermission(props.client, setPermission)
  const openSettings = microphoneSettingsOpener(props.client)
  const note = () => microphoneNote(permission())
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
      <VoiceSettingsPanel client={client} />
      <Show when={note()}>
        {(current) => (
          <div class="flex min-w-0 items-center gap-2" data-voice-microphone-note>
            <span class="min-w-0 truncate">
              <Text variant="caption" tone="muted">
                {current().text}
              </Text>
            </span>
            <Show when={current().openSettings && openSettings !== undefined}>
              <ActionButton
                type="button"
                variant="outline"
                size="sm"
                tooltip="Open Privacy & Security › Microphone"
                onClick={() => void openSettings?.().catch(() => undefined)}
              >
                Open System Settings
              </ActionButton>
            </Show>
          </div>
        )}
      </Show>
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
  machineApprovalCount?: () => number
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
      icon:
        section === 'machines' && options.machineApprovalCount ? (
          <span class="inline-flex items-center gap-1">
            <Icon aria-hidden="true" />
            <Show when={options.machineApprovalCount?.()}>
              {(count) => (
                <span class="inline-flex items-center" data-slot="machine-approvals">
                  <DotBadge />
                  <span class="visually-hidden">
                    {count() === 1
                      ? '1 pending machine approval'
                      : `${count()} pending machine approvals`}
                  </span>
                </span>
              )}
            </Show>
          </span>
        ) : (
          <Icon aria-hidden="true" />
        ),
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
      render: () => {
        // The panel is made when the section renders, as for every other section; only the
        // description above it follows the workspace name.
        const panel = options.render(section)
        return (
          <>
            <Show when={describe(section)}>{(text) => <Text tone="muted">{text()}</Text>}</Show>
            {panel}
          </>
        )
      },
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
  currentSettingsHash,
  settingsSectionHash,
  type SettingsSection,
} from './settings-section'
