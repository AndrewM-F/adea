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

/**
 * The id of the stand-in Home workspace the app shows while no hosted workspace is reachable
 * (no sign-in yet, or offline). It names no hosted record, so nothing about it can be saved.
 */
export const deviceLocalWorkspaceId = 'device-local'

/** Whether a workspace is the stand-in with no hosted record behind it. */
export function isDeviceLocalWorkspace(workspace: Readonly<{ id: string }>): boolean {
  return workspace.id === deviceLocalWorkspaceId
}
