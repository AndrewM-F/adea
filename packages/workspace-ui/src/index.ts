export { ConventionalWorkspaceShell } from './conventional-workspace-shell'
export { SidebarToggleButton } from './sidebar-toggle-button'
export {
  createProjectShare,
  ProjectShareHost,
  type ProjectShare,
  type ProjectShareContext,
} from './project-share'
export type { WorkspaceView } from './workspace-view-toggle'
export { VirtualRoomControls } from './virtual-room-controls'
export { VirtualUnavailable } from './virtual-unavailable'
export { globalWorkspaceRailSlots } from './global-workspace-rail'
export { PluginsDialog } from './plugins-dialog'
export {
  createRegistryPluginsProvider,
  appCategoryCounts,
  filterWorkspacePlugins,
  getPopularWorkspacePlugins,
  groupWorkspacePlugins,
  popularWorkspaceProductKeys,
  workspacePluginCategoryOrder,
} from './plugins'
export {
  defaultRailPreferences,
  normalizeRailPreferences,
  railItemsForViews,
  readRailPreferences,
  reorderRailItems,
  resolveRailItems,
  setRailItemHidden,
  writeRailPreferences,
  type RailItem,
  type RailPreferencesV1,
} from './rail-preferences'
export {
  canonicalDigest,
  canonicalJson,
  mapRegistryCatalog,
  MarketplaceCatalogError,
  parseCatalog,
  verifyRegistryArtifacts,
} from './marketplace-catalog'
export { WorkspaceSettingsPanel } from './workspace-settings'
export { workspaceSettingsSections } from './workspace-settings-sections'
export { CapabilityCard, CapabilityList } from './capability-card'
export {
  capabilitiesNeedingAttention,
  capabilitySnapshotAge,
  presentCapability,
  presentCapabilityState,
  type CapabilityPresentation,
  type CapabilityTone,
} from './capability-status'
export { mergeTranscription } from './transcription'
export { useRelayApprovals, useSpendAlert } from './relay-approvals'
export { MachinePicker, MachineStatusNotice, machineOptionLabel } from './machine-picker'
export { readMachineSessions } from './machine-relay'
export {
  chooseMachine,
  chosenMachine,
  lastSeenCopy,
  machineChoiceCopy,
  machineSelection,
  turnMachineName,
  type MachineSelection,
} from './machine-selection'
export { canonicalNotificationHref, notificationPreview } from './notifications'
export { createBrowserSettingsProvider, normalizeWorkspacePreferences } from './preferences'
export type {
  CapabilityProvider,
  CapabilitySnapshot,
  CapabilityState,
  CapabilityStatus,
  DeviceSyncService,
  DefaultEditorService,
  DefaultEditorState,
  DefaultTerminalService,
  DefaultTerminalState,
  LoginItemService,
  LoginItemStatus,
  DeviceSyncState,
  DeviceSyncStatus,
  NativeSessionInventoryDiagnosticResult,
  NativeSessionInventoryDiagnosticService,
  PrivateContentResolver,
  RelayApprovalRequest,
  RelayApprovalService,
  SelfRelaySessionService,
  SpendAlertNotice,
  SpendAlertService,
  TranscriptionProvider,
  TranscriptionSession,
  TranscriptionState,
  WorkspaceAppActivation,
  WorkspaceAppSurface,
  WorkspaceConnectionsService,
  WorkspaceConnectionsSnapshot,
  WorkspacePreferences,
  WorkspacePlatformServices,
  WorkspacePlugin,
  WorkspacePluginCategory,
  WorkspacePluginDefinition,
  WorkspacePluginsProvider,
  WorkspacePluginSurface,
  WorkspaceSettingsProvider,
  WorkspacePluginInstallationStatus,
  WorkspacePluginsProviderState,
} from './platform'
export { defaultWorkspacePreferences, workspaceAppActivation } from './platform'
