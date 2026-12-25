import { settingsPageContributions } from '@adea-ai/app-sdk/registry'

import { createSignal } from 'solid-js'

import { takeRoamPlaceHash } from './roam/place-link'
import type { WorkspaceSettingsSection } from './workspace-settings-section'

/**
 * Adea's Settings sections, in the dialog's order. The shared framework dialog owns the layout,
 * navigation, `#settings/<section>` deep links and the Appearance section; these
 * are the app-owned destinations it lists. Terminal and Code sit beside Appearance and, like
 * it, open the Appearance panel on their tab. App-wide and account settings come
 * first. The Machines group is where things are set up, one machine at a time: its execution
 * mode, harnesses, providers (sign-ins, API keys, agent models), connections and permissions,
 * plus the machines themselves, and Octy's own settings on this machine (its models, who pays, and
 * whether its Pi host runs). The Workspaces group holds the directory of the member's
 * workspaces and what one workspace changes on top of that: its identity, which machines it
 * uses, its overrides and its memory.
 */
export const settingsSections = [
  'account',
  'terminal',
  'code',
  'machines',
  'machine-execution',
  'machine-agents',
  'machine-providers',
  'machine-octy',
  'machine-connections',
  'machine-permissions',
  'workspaces',
  'workspace-general',
  'workspace-machines',
  'workspace-overrides',
  'workspace-memory',
  'agents',
  'source-control',
  'input-notifications',
  'voice',
  'prompts',
  'keyboard',
  'privacy-data',
  'device-sync',
  'archived-sessions',
] as const

export type SettingsSection = (typeof settingsSections)[number]

/** Where the framework's Appearance section sits: after Account, in the Account group. */
export const appearanceSettingsPlacement = { position: 1, group: 'Account' } as const

/** The sections that configure the selected workspace, and the workspace section each opens. */
export const workspaceScopedSettingsSections = {
  'workspace-general': 'general',
  'workspace-machines': 'machines',
  'workspace-overrides': 'overrides',
  'workspace-memory': 'memory',
} as const satisfies Readonly<Record<string, WorkspaceSettingsSection>>

export type WorkspaceScopedSettingsSection = keyof typeof workspaceScopedSettingsSections

export function isWorkspaceScopedSection(
  section: SettingsSection
): section is WorkspaceScopedSettingsSection {
  return Object.hasOwn(workspaceScopedSettingsSections, section)
}

/**
 * The Machines group (adea#337): sections about one machine, the one the sticky machine target
 * names. Choosing a target never changes the active workspace, project or controlling client.
 */
export const machineScopedSettingsSections = [
  'machines',
  'machine-execution',
  'machine-agents',
  'machine-providers',
  'machine-octy',
  'machine-connections',
  'machine-permissions',
] as const satisfies readonly SettingsSection[]

export type MachineScopedSettingsSection = (typeof machineScopedSettingsSections)[number]

export function isMachineScopedSection(
  section: SettingsSection
): section is MachineScopedSettingsSection {
  return (machineScopedSettingsSections as readonly string[]).includes(section)
}

/**
 * Settings pages in the dialog's order: Adea's own in `settingsSections` order, then every other
 * page (an app's own page, or its `settings` fields) in the order the apps registered. The pages
 * themselves (label, group, icon, description) are the apps' `settingsPages`.
 */
export function orderSettingsPages<Page extends Readonly<{ key: string }>>(
  pages: readonly Page[]
): Page[] {
  const rank = (page: Page) => {
    const index = (settingsSections as readonly string[]).indexOf(page.key)
    return index < 0 ? settingsSections.length : index
  }
  return pages.toSorted((left, right) => rank(left) - rank(right))
}

/** The label of a page by its key, from the apps' Settings pages. */
export function settingsPageLabel(key: string): string | undefined {
  return settingsPageContributions().find((page) => page.key === key)?.label
}

const [deviceWorkspace, setDeviceWorkspace] = createSignal<boolean | undefined>()

/**
 * Whether the workspace Settings shows lives only on this device: its General page then has other
 * rows (Home backup instead of guest links). The host that opens Settings says; unknown until then.
 */
export const settingsDeviceWorkspace = deviceWorkspace
export function provideSettingsDeviceWorkspace(onDevice: boolean): void {
  setDeviceWorkspace(() => onDevice)
}

/** The Settings section for a workspace-scoped workspace section. */
export function settingsSectionForWorkspaceSection(
  section: WorkspaceSettingsSection
): WorkspaceScopedSettingsSection {
  return `workspace-${section}`
}

/**
 * Links from before Machines became the place things are set up: Providers and Connections moved
 * from a workspace to the machine. A retired link opens the page that replaced it.
 */
export const retiredSettingsSections: Readonly<Record<string, SettingsSection>> = {
  'workspace-providers': 'machine-providers',
  'workspace-connections': 'machine-connections',
}

/**
 * The section a `#settings/<id>` link means today, with a retired link rewritten. A link to one
 * Roam place opens Overrides on that place.
 */
export function currentSettingsHash(hash: string): string {
  const prefix = '#settings/'
  if (!hash.startsWith(prefix)) return hash
  const roamPlace = takeRoamPlaceHash(hash)
  if (roamPlace) return roamPlace
  const replacement = retiredSettingsSections[hash.slice(prefix.length)]
  return replacement ? `${prefix}${replacement}` : hash
}

/** The canonical deep link for a Settings section. */
export function settingsSectionHash(section: string): string {
  return `#settings/${section}`
}

export {
  workspaceSettingsSectionLabels,
  workspaceSettingsSections,
  type WorkspaceSettingsSection,
} from './workspace-settings-section'
