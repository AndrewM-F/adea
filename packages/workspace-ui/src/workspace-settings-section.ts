// The workspace-scoped settings sections, kept apart from the app Settings
// section tables.

/** The workspace-scoped settings sections, listed under Settings' Workspaces group. */
export const workspaceSettingsSections = ['general', 'memory', 'connections'] as const

export type WorkspaceSettingsSection = (typeof workspaceSettingsSections)[number]

export const workspaceSettingsSectionLabels: Readonly<Record<WorkspaceSettingsSection, string>> = {
  general: 'General',
  memory: 'Memory',
  connections: 'Connections',
}
