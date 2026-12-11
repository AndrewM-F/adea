import type { Locator, Page } from '@playwright/test'

import {
  settingsSections,
  type SettingsSection,
} from '../../../../../packages/workspace-ui/src/settings-section'

/**
 * Sections whose tab hands over to the Appearance panel instead of showing a Settings tab panel.
 * `appearance` belongs to the shared framework dialog; Terminal and Code open its tabs.
 */
export const appearanceHandoffSections = ['appearance', 'terminal', 'code'] as const
export type AppearanceHandoffSection = (typeof appearanceHandoffSections)[number]

/** Every Settings section the app lists, from the app's own table, in order. */
export const allSettingsSections: readonly SettingsSection[] = settingsSections

/**
 * The tab each Settings section shows. The apps contribute these pages with their labels; the specs
 * run outside the browser, where the pages (and their icons) cannot load, so they state the labels
 * they expect to read.
 */
const expectedSettingsLabels: Readonly<Record<SettingsSection, string>> = {
  account: 'Account & app',
  terminal: 'Terminal',
  code: 'Code',
  machines: 'Your machines',
  'machine-execution': 'Execution',
  'machine-agents': 'Harnesses',
  'machine-providers': 'Providers',
  'machine-octy': 'Octy',
  'machine-connections': 'Connections',
  'machine-permissions': 'Permissions & capabilities',
  workspaces: 'Your workspaces',
  'workspace-general': 'General',
  'workspace-machines': 'Machines',
  'workspace-overrides': 'Overrides',
  'workspace-memory': 'Memory',
  agents: 'Agents',
  'source-control': 'Source control',
  'input-notifications': 'Input & notifications',
  voice: 'Voice',
  prompts: 'Prompt templates',
  keyboard: 'Keyboard shortcuts',
  'privacy-data': 'Privacy & data',
  'device-sync': 'Device sync',
  permissions: 'Permissions',
  'archived-sessions': 'Archived sessions',
}

export function settingsLabel(section: SettingsSection): string {
  return expectedSettingsLabels[section]
}

/** The Settings dialog: a sectioned tab list on the left and the selected section's panel. */
export class Settings {
  readonly dialog: Locator

  constructor(private readonly page: Page) {
    this.dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  }

  get sections() {
    return this.dialog.getByRole('tablist', { name: 'Settings sections' })
  }
  get close() {
    return this.dialog.getByRole('button', { name: 'Close', exact: true })
  }

  tab(label: string): Locator {
    return this.sections.getByRole('tab', { name: label, exact: true })
  }

  panel(label: string): Locator {
    return this.dialog.getByRole('tabpanel', { name: label, exact: true })
  }

  /** The panel for a section, by the section id the app uses in `#settings/<id>`. */
  sectionPanel(section: SettingsSection): Locator {
    return this.panel(settingsLabel(section))
  }

  /** Opens Settings on a section through its deep link, the way a link in the app does. */
  async open(section: SettingsSection | 'appearance' = 'account'): Promise<Locator> {
    await this.page.evaluate((hash) => {
      window.location.hash = hash
    }, `settings/${section}`)
    await this.dialog
      .or(this.page.getByRole('dialog', { name: 'Appearance', exact: true }))
      .waitFor()
    return this.dialog
  }

  /** Selects a section by clicking its tab. */
  async select(label: string): Promise<Locator> {
    await this.tab(label).click()
    return this.panel(label)
  }
}
