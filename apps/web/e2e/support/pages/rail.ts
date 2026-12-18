import type { Locator, Page } from '@playwright/test'

/** The names the rail gives the built-in destinations. */
export type RailView = 'Home' | 'Agent view' | 'Dev view' | 'App Library' | (string & {})

/** The left rail ("ADEA navigation"): search, views, plugins and the user menu. */
export class Rail {
  readonly root: Locator

  constructor(private readonly page: Page) {
    this.root = page.getByRole('navigation', { name: 'ADEA navigation' })
  }

  get search() {
    return this.root.getByRole('button', { name: 'Search workspace', exact: true })
  }
  get views() {
    return this.root.getByRole('group', { name: 'Workspace views' })
  }
  get plugins() {
    return this.root.getByRole('button', { name: 'Plugins', exact: true })
  }
  get userSettings() {
    return this.root.getByRole('button', { name: 'User settings', exact: true })
  }
  get userMenu() {
    return this.page.getByRole('menu', { name: 'User settings' })
  }
  get pluginsDialog() {
    return this.page.getByRole('dialog', { name: 'Plugins', exact: true })
  }

  /** The App Library button, which sits below the view group, outside it. */
  get library() {
    return this.root.getByRole('button', { name: 'App Library', exact: true })
  }

  /** A destination button: one in the rail's view group, or App Library below it. */
  view(name: RailView): Locator {
    if (name === 'App Library') return this.library
    return this.views.getByRole('button', { name, exact: true })
  }

  /** The visible destination names, in rail order. */
  async viewNames(): Promise<string[]> {
    return this.views
      .getByRole('button')
      .evaluateAll((buttons) =>
        buttons.map((b) => b.getAttribute('aria-label') ?? b.textContent?.trim() ?? '')
      )
  }

  async openUserMenu(): Promise<Locator> {
    await this.userSettings.click()
    await this.userMenu.waitFor()
    return this.userMenu
  }

  async openPlugins(): Promise<Locator> {
    await this.plugins.click()
    await this.pluginsDialog.waitFor()
    return this.pluginsDialog
  }
}
