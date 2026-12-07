import type { WorkspaceSettingsSection } from './workspace-settings-section'

/**
 * Adea's Settings sections. The shared framework dialog owns the layout,
 * navigation, `#settings/<section>` deep links and the Appearance section; these
 * are the app-owned destinations it lists. Terminal and Code sit beside Appearance and, like
 * it, open the Appearance panel on their tab. App-wide and account settings come
 * first; the Machines group configures one machine at a time (its execution mode, harnesses and
 * permissions); the Workspaces group holds the directory of the member's workspaces and
 * the selected workspace's own settings (identity, Providers, Machines, Connections, Memory).
 */
export const settingsSections = [
  'account',
  'terminal',
  'code',
  'machines',
  'machine-execution',
  'machine-agents',
  'machine-permissions',
  'workspaces',
  'workspace-general',
  'workspace-providers',
  'workspace-machines',
  'workspace-connections',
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
  'workspace-providers': 'providers',
  'workspace-machines': 'machines',
  'workspace-connections': 'connections',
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
  'machine-permissions': 'Machines',
  workspaces: 'Workspaces',
  'workspace-general': 'Workspaces',
  'workspace-providers': 'Workspaces',
  'workspace-machines': 'Workspaces',
  'workspace-connections': 'Workspaces',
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
  'workspace-providers': 'Providers',
  'workspace-machines': 'Machines',
  'workspace-connections': 'Connections',
  'workspace-memory': 'Memory',
}

/** The Settings section for a workspace-scoped workspace section. */
export function settingsSectionForWorkspaceSection(
  section: WorkspaceSettingsSection
): WorkspaceScopedSettingsSection {
  return `workspace-${section}`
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
