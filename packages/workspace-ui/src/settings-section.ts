import type { WorkspaceSettingsSection } from './workspace-settings-section'

/**
 * Adea's Settings sections. The shared framework dialog owns the layout,
 * navigation, `#settings/<section>` deep links and the Appearance section; these
 * are the app-owned destinations it lists. Terminal and Code sit beside Appearance and, like
 * it, open the Appearance panel on their tab. App-wide and account settings come
 * first. The Machines group is where things are set up, one machine at a time: its execution
 * mode, harnesses, providers (sign-ins, API keys, agent models), connections and permissions,
 * plus the machines themselves. The Workspaces group holds the directory of the member's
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
  'permissions',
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
  'machine-connections',
  'machine-permissions',
] as const satisfies readonly SettingsSection[]

export type MachineScopedSettingsSection = (typeof machineScopedSettingsSections)[number]

export function isMachineScopedSection(
  section: SettingsSection
): section is MachineScopedSettingsSection {
  return (machineScopedSettingsSections as readonly string[]).includes(section)
}

export const settingsSectionGroups: Readonly<Record<SettingsSection, string>> = {
  account: 'Account',
  machines: 'Machines',
  'machine-execution': 'Machines',
  'machine-agents': 'Machines',
  'machine-providers': 'Machines',
  'machine-connections': 'Machines',
  'machine-permissions': 'Machines',
  workspaces: 'Workspaces',
  'workspace-general': 'Workspaces',
  'workspace-machines': 'Workspaces',
  'workspace-overrides': 'Workspaces',
  'workspace-memory': 'Workspaces',
  agents: 'Workflows',
  'source-control': 'Workflows',
  'input-notifications': 'Workflows',
  voice: 'Workflows',
  prompts: 'Workflows',
  terminal: 'Account',
  code: 'Account',
  keyboard: 'Workflows',
  'privacy-data': 'Data & access',
  'device-sync': 'Data & access',
  permissions: 'Data & access',
  'archived-sessions': 'Data & access',
}

export const settingsSectionLabels: Readonly<Record<SettingsSection, string>> = {
  account: 'Account & app',
  machines: 'Your machines',
  'machine-execution': 'Execution',
  'machine-agents': 'Harnesses',
  'machine-providers': 'Providers',
  'machine-connections': 'Connections',
  'machine-permissions': 'Permissions & capabilities',
  agents: 'Agents',
  'source-control': 'Source control',
  'input-notifications': 'Input & notifications',
  voice: 'Voice',
  prompts: 'Prompt templates',
  terminal: 'Terminal',
  code: 'Code',
  keyboard: 'Keyboard shortcuts',
  'privacy-data': 'Privacy & data',
  'device-sync': 'Device sync',
  permissions: 'Permissions',
  'archived-sessions': 'Archived sessions',
  workspaces: 'Your workspaces',
  'workspace-general': 'General',
  'workspace-machines': 'Machines',
  'workspace-overrides': 'Overrides',
  'workspace-memory': 'Memory',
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

/** The section a `#settings/<id>` link means today, with a retired link rewritten. */
export function currentSettingsHash(hash: string): string {
  const prefix = '#settings/'
  if (!hash.startsWith(prefix)) return hash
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
