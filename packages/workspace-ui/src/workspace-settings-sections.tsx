import type { ApplicationSettingsSection } from '@adea-ai/app-framework/app-settings'
import type { VoiceClient } from '@adea-ai/app-framework/voice'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { DotBadge } from '@adea-ai/ui/components/ui/badge'
import { settingsPageContributions, type SettingsPageContribution } from '@adea-ai/app-sdk/registry'
import { Show } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { Dynamic, type JSX } from '@solidjs/web'

import {
  orderSettingsPages,
  workspaceScopedSettingsSections,
  type WorkspaceScopedSettingsSection,
} from './settings-section'
import type { WorkspaceSettingsSection } from './workspace-settings-section'

const VoiceSettings = lazy(() => import('./workspace-voice-settings'))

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
export const startSurfaceSettingsSections = [
  'keyboard',
  'device-sync',
  'machine-permissions',
] as const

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
    .filter((section) => section !== 'machine-permissions' || options.hasPermissions)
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
  awaitedSettingsSection,
  currentSettingsHash,
  provideSettingsDeviceWorkspace,
  settingsSectionHash,
  type SettingsSection,
} from './settings-section'
