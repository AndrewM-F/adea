import type { ApplicationSettingsSection } from '@adea-ai/app-framework/app-settings'
import {
  VoiceSettingsPanel,
  type VoiceClient,
  type VoicePermission,
} from '@adea-ai/app-framework/voice'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { DotBadge } from '@adea-ai/ui/components/ui/badge'
import { settingsPageContributions, type SettingsPageContribution } from '@adea-ai/app-sdk/registry'
import { createSignal, onSettled, Show } from 'solid-js'
import { Dynamic, type JSX } from '@solidjs/web'

import {
  orderSettingsPages,
  workspaceScopedSettingsSections,
  type WorkspaceScopedSettingsSection,
} from './settings-section'
import type { WorkspaceSettingsSection } from './workspace-settings-section'
import {
  microphoneNote,
  microphoneSettingsOpener,
  observePermission,
} from './voice-microphone-note'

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
 * The Settings dialog's sections: every app's Settings pages (Adea's own come from the built-in
 * Settings app), in `orderSettingsPages` order. The framework owns the dialog, its navigation and
 * the Appearance section; each section names itself from its page and renders the page's panel,
 * which the host loads on demand under the page's app.
 *
 * Build the list once per page list and read changing workspace context through
 * `workspaceName`. The framework keys panels by section id and keeps the active
 * panel mounted when the list is rebuilt, so a replacement renderer for the
 * same id does not replace it. Workspace descriptions must remain reactive to
 * follow changes to the active workspace.
 */
export function workspaceSettingsSections(options: {
  workspaceName(): string
  machineApprovalCount?: () => number
  /** A page's panel: its body, under its app's host. */
  render(page: SettingsPageContribution): JSX.Element
  /** The device's voice client; the Voice section renders the framework's panel over it. */
  voice?: () => VoiceClient | undefined
  /** The pages to list; every registered app's by default. */
  pages?: readonly SettingsPageContribution[]
}): ApplicationSettingsSection[] {
  const describe = (section: WorkspaceScopedSettingsSection) =>
    workspaceSectionDescription(workspaceScopedSettingsSections[section], options.workspaceName())
  return orderSettingsPages(options.pages ?? settingsPageContributions()).map((page) => {
    const base = {
      id: page.key,
      label: page.label,
      group: page.group,
      icon:
        page.key === 'machines' && options.machineApprovalCount ? (
          <span class="inline-flex items-center gap-1">
            <Dynamic component={page.icon} aria-hidden="true" />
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
          <Dynamic component={page.icon} aria-hidden="true" />
        ),
    }
    if (page.key === 'voice')
      return {
        ...base,
        description: page.description,
        render: () => (
          <Show when={options.voice?.()} fallback={options.render(page)}>
            {(client) => <VoiceSettings client={client()} />}
          </Show>
        ),
      }
    if (!Object.hasOwn(workspaceScopedSettingsSections, page.key))
      return {
        ...base,
        description: page.description,
        render: () => options.render(page),
      }
    const section = page.key as WorkspaceScopedSettingsSection
    return {
      ...base,
      render: () => {
        // The panel is made when the section renders, as for every other section; only the
        // description above it follows the workspace name.
        const panel = options.render(page)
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
  const pages = settingsPageContributions()
  return startSurfaceSettingsSections
    .filter((section) => section !== 'permissions' || options.hasPermissions)
    .flatMap((section) => {
      const page = pages.find((candidate) => candidate.key === section)
      return page
        ? [
            {
              id: section,
              label: page.label,
              group: page.group,
              icon: <Dynamic component={page.icon} aria-hidden="true" />,
              description: page.description,
              render: () => options.render(section),
            },
          ]
        : []
    })
}

export {
  appearanceSettingsPlacement,
  currentSettingsHash,
  settingsSectionHash,
  type SettingsSection,
} from './settings-section'
