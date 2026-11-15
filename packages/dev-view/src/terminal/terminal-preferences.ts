// The terminal's device preferences and shell list, for Settings › Terminal:
// `@adea-ai/dev-view/terminal-preferences`.
export {
  AGENT_TOOLBAR_ITEMS,
  AGENT_TOOLBAR_LABELS,
  DEFAULT_APPEARANCE,
  TERMINAL_VIEWS,
  resolveDefaultShellProfileId,
  agentToolbarSide,
  isDefaultAgentToolbar,
  moveAgentToolbarItem,
  placeAgentToolbarItem,
  resetAgentToolbar,
  setAgentToolbarItem,
  setAgentToolbarSide,
  setDefaultShellProfile,
  setTerminalAppearance,
  setTerminalView,
  toolbarPreferences,
  updateToolbarPreferences,
  type AgentToolbarItem,
  type AgentToolbarSide,
  type BlockDensity,
  type TerminalAppearance,
  type TerminalCursorStyle,
  type TerminalToolbarPreferences,
  type TerminalView,
} from './toolbar-preferences'
export { listShellProfiles } from './shell-profiles'
// The Dev center's optional tabs, switched in Appearance.
export { devTabsEnabled, setDevTabsEnabled } from '../layout/tabs'
