import type { Locator, Page } from '@playwright/test'

import {
  settingsSectionLabels,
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

export function settingsLabel(section: SettingsSection): string {
  return settingsSectionLabels[section]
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
