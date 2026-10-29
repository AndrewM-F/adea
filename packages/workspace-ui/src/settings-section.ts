import {
  workspaceSettingsSectionFromHash,
  type WorkspaceSettingsSection,
} from './workspace-settings-section'

/**
 * Adea's Settings sections. The shared framework dialog owns the layout,
 * navigation, `#settings/<section>` deep links and the Appearance section; these
 * are the app-owned destinations it lists. App-wide and account settings come
 * first; the Workspaces group holds the directory of the member's workspaces and
 * the selected workspace's own settings (identity, Memory, Connections).
 */
export const settingsSections = [
  'account',
  'workspaces',
  'workspace-general',
  'workspace-memory',
  'workspace-connections',
  'agents',
  'input-notifications',
  'privacy-data',
  'integrations',
  'permissions',
] as const

export type SettingsSection = (typeof settingsSections)[number]

/** Where the framework's Appearance section sits: after Account, in the Account group. */
export const appearanceSettingsPlacement = { position: 1, group: 'Account' } as const

/** The sections that configure the selected workspace, and the workspace section each opens. */
export const workspaceScopedSettingsSections = {
  'workspace-general': 'general',
  'workspace-memory': 'memory',
  'workspace-connections': 'connections',
} as const satisfies Readonly<Record<string, WorkspaceSettingsSection>>

export type WorkspaceScopedSettingsSection = keyof typeof workspaceScopedSettingsSections

export function isWorkspaceScopedSection(
  section: SettingsSection
): section is WorkspaceScopedSettingsSection {
  return Object.hasOwn(workspaceScopedSettingsSections, section)
}

export const settingsSectionGroups: Readonly<Record<SettingsSection, string>> = {
  account: 'Account',
  workspaces: 'Workspaces',
  'workspace-general': 'Workspaces',
  'workspace-memory': 'Workspaces',
  'workspace-connections': 'Workspaces',
  agents: 'Workflows',
  'input-notifications': 'Workflows',
  'privacy-data': 'Data & access',
  integrations: 'Data & access',
  permissions: 'Data & access',
}

export const settingsSectionLabels: Readonly<Record<SettingsSection, string>> = {
  account: 'Account & app',
  agents: 'Agents',
  'input-notifications': 'Input & notifications',
  integrations: 'Integrations & capabilities',
  'privacy-data': 'Privacy & data',
  permissions: 'Permissions',
  workspaces: 'Your workspaces',
  'workspace-general': 'General',
  'workspace-memory': 'Memory',
  'workspace-connections': 'Connections',
}

/** The Settings section for a workspace-scoped workspace section. */
export function settingsSectionForWorkspaceSection(
  section: WorkspaceSettingsSection
): WorkspaceScopedSettingsSection {
  return `workspace-${section}`
}

/**
 * The section a retired link addresses: `#workspace-settings/<section>` and the
 * older `#settings/workspace|memory|connections` land on the matching Workspaces
 * section. Every other hash is left to the framework's `#settings/<section>`.
 */
export function settingsSectionAlias(hash: string): WorkspaceScopedSettingsSection | undefined {
  const workspaceSection = workspaceSettingsSectionFromHash(hash)
  return workspaceSection ? settingsSectionForWorkspaceSection(workspaceSection) : undefined
}

/** The canonical deep link for a Settings section. */
export function settingsSectionHash(section: string): string {
  return `#settings/${section}`
}

export {
  workspaceSettingsSectionFromHash,
  workspaceSettingsSectionLabels,
  workspaceSettingsSections,
  type WorkspaceSettingsSection,
} from './workspace-settings-section'
