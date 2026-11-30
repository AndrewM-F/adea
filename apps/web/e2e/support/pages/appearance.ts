import type { Locator, Page } from '@playwright/test'

export type AppearanceTab = 'Global' | 'Terminal' | 'Code'

/** The Appearance panel: live preview of themes, fonts and layout, kept only on Save. */
export class Appearance {
  readonly dialog: Locator

  constructor(private readonly page: Page) {
    this.dialog = page.getByRole('dialog', { name: 'Appearance', exact: true })
  }

  get tabs() {
    return this.dialog.getByRole('tablist', { name: 'Appearance section' })
  }
  tab(name: AppearanceTab): Locator {
    return this.tabs.getByRole('tab', { name, exact: true })
  }
  panel(name: AppearanceTab): Locator {
    return this.dialog.getByRole('tabpanel', { name, exact: true })
  }
  get save() {
    return this.dialog.getByRole('button', { name: 'Save', exact: true })
  }
  get cancel() {
    return this.dialog.getByRole('button', { name: 'Cancel', exact: true })
  }
  get reset() {
    return this.dialog.getByRole('button', { name: 'Reset', exact: true })
  }
  get close() {
    return this.dialog.getByRole('button', { name: 'Close appearance settings', exact: true })
  }
  get manageThemes() {
    return this.dialog.getByRole('button', { name: 'Manage themes', exact: true })
  }
  get themeLibrary() {
    return this.page.getByRole('dialog', { name: 'Manage themes', exact: true })
  }
  get uiFontSize() {
    return this.dialog.getByRole('spinbutton', { name: 'UI font size in pixels' })
  }
  get contentFontSize() {
    return this.dialog.getByRole('spinbutton', { name: 'Content font size in pixels' })
  }

  /** The `<html>` font size the preview applies, in pixels. */
  async rootFontSize(): Promise<number> {
    return this.page.evaluate(() =>
      Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
    )
  }
}
