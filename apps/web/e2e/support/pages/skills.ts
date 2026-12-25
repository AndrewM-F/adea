import { expect, type Locator, type Page } from '@playwright/test'

/**
 * Plugins › Skills: the Plugins / Skills switch, the Discover and Installed tabs, the scope
 * toggle, a skill's detail and the plan dialog. Built over the Plugins dialog that
 * `app.rail.openPlugins()` returns.
 */
export class Skills {
  constructor(
    private readonly page: Page,
    readonly plugins: Locator
  ) {}

  /** The Plugins dialog's Plugins / Skills switch. */
  get catalog() {
    return this.plugins.getByRole('group', { name: 'Catalog', exact: true })
  }
  /** The switch's Skills side. */
  get tab() {
    return this.catalog.getByRole('button', { name: 'Skills', exact: true })
  }
  get views() {
    return this.plugins.getByRole('tablist', { name: 'Skills view' })
  }
  get installed() {
    return this.views.getByRole('tab', { name: 'Installed', exact: true })
  }
  get discover() {
    return this.views.getByRole('tab', { name: 'Discover', exact: true })
  }
  get scope() {
    return this.plugins.getByRole('group', { name: 'Install for' })
  }
  /** The project folder field: the shared PathPicker, whose input is a combobox. */
  get projectFolder() {
    return this.plugins.getByRole('combobox', { name: 'Project folder' })
  }
  get rescan() {
    return this.plugins.getByRole('button', { name: 'Rescan installed skills', exact: true })
  }
  /** A group of the Installed list: "ADEA" or "External". */
  group(title: 'ADEA' | 'External'): Locator {
    return this.plugins.getByRole('region', { name: `${title} skills`, exact: true })
  }
  /** A skill's row in the Installed list, by name (the row's text starts with it). */
  row(name: string, group: 'ADEA' | 'External'): Locator {
    return this.group(group).locator(`[data-skill-entry="${name}"]`)
  }
  detail(name: string): Locator {
    return this.plugins.locator(`[data-skill-detail="${name}"]`)
  }
  get back() {
    return this.plugins.getByRole('button', { name: 'Back to skills', exact: true })
  }
  /** Discover's search box (skills.sh). */
  get search() {
    return this.plugins.getByRole('searchbox', { name: 'Search skills' })
  }
  /** Discover's search results. */
  get results() {
    return this.plugins.getByRole('list', { name: 'Results', exact: true })
  }
  /** Discover's source field (owner/repo, URL or folder): a PathPicker combobox too. */
  get source() {
    return this.plugins.getByRole('combobox', { name: 'Source' })
  }
  get preview() {
    return this.plugins.getByRole('button', { name: 'Preview', exact: true })
  }
  get harnesses() {
    return this.plugins.getByRole('group', { name: 'Harnesses' })
  }
  get reviewInstall() {
    return this.plugins.getByRole('button', { name: 'Review install', exact: true })
  }
  /** The plan dialog, by its title ("Install review", "Adopt theirs", "Remove review"). */
  planDialog(title: string): Locator {
    return this.page.getByRole('dialog', { name: title, exact: true })
  }

  /** Switches the dialog to Skills, which opens on Discover. */
  async show(): Promise<void> {
    // With no plugin to offer, the dialog opens on Skills and its switch leaves once that is known.
    await expect(async () => {
      if (!(await this.views.isVisible())) await this.tab.click({ timeout: 1000 })
      await expect(this.discover).toBeVisible({ timeout: 1000 })
    }).toPass({ timeout: 30_000 })
  }

  /** Switches the dialog to Skills and opens the Installed tab. */
  async open(): Promise<void> {
    await this.show()
    await this.installed.click()
  }
}
