import { settingsPageContributions } from '@adea-ai/app-sdk/registry'

import { createSignal } from 'solid-js'

import { takeRoamPlaceHash } from './roam/place-link'
import { settingsSections, type SettingsSection } from './settings-section-ids'
import type { WorkspaceSettingsSection } from './workspace-settings-section'

export { settingsSections, type SettingsSection }

/**
 * Where the framework's Appearance section sits: in the Appearance group, below Top bar and ahead
 * of Terminal and Code, labelled Global because the group already says Appearance.
 */
export const appearanceSettingsPlacement = {
  position: settingsSections.indexOf('terminal'),
  group: 'Appearance',
  label: 'Global',
} as const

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
 * from a workspace to the machine. The short links named a tab of the workspace's own dialog, from
 * before it became Settings pages. A retired link opens the page that replaced it.
 */
export const retiredSettingsSections: Readonly<Record<string, SettingsSection>> = {
  'workspace-providers': 'machine-providers',
  'workspace-connections': 'machine-connections',
  workspace: 'workspace-general',
  memory: 'workspace-memory',
  connections: 'machine-connections',
  skills: 'workspace-overrides',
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
  const section = hash.slice(prefix.length)
  const replacement = Object.hasOwn(retiredSettingsSections, section)
    ? retiredSettingsSections[section]
    : undefined
  return replacement ? `${prefix}${replacement}` : hash
}

/**
 * The page a link names that is not there yet: an installed app adds its Settings pages only once it
 * has loaded, after a reload has already opened Settings on the first page.
 */
export function awaitedSettingsSection(
  hash: string,
  sections: readonly Readonly<{ id: string }>[]
): string | undefined {
  const id = hash.startsWith('#settings/') ? hash.slice('#settings/'.length) : ''
  return id && !sections.some((section) => section.id === id) ? id : undefined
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
