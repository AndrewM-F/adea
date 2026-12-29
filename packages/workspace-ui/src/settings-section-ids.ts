// Apart from settings-section.ts, which reaches the apps and their icons: the browser specs read this
// list outside a browser, where those cannot load.

/**
 * Adea's Settings sections, in the dialog's order. The shared framework dialog owns the layout,
 * navigation, `#settings/<section>` deep links and the Appearance section (labelled Global inside
 * the Appearance group); these are the app-owned destinations it lists. App-wide and account
 * settings come first. The Machines group is where things are set up, one machine at a time: its
 * execution mode, harnesses, providers (sign-ins, API keys, agent models), connections and
 * permissions, plus the machines themselves, and Octy's own settings on this machine (its models,
 * who pays, and whether its Pi host runs). The Workspaces group holds the directory of the
 * member's workspaces and what one workspace changes on top of that: its identity, which machines
 * it uses, its overrides and its memory. Below Agents & input sits the Appearance group: Top bar
 * (customizing the top bar's actions), then Global (the framework's section), Terminal and Code,
 * each opening the Appearance panel on its tab.
 */
export const settingsSections = [
  'account',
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
  'top-bar',
  'terminal',
  'code',
  'privacy-data',
  'device-sync',
  'archived-sessions',
] as const

export type SettingsSection = (typeof settingsSections)[number]
