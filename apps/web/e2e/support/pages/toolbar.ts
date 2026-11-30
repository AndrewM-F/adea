import type { Locator, Page } from '@playwright/test'

/** The top bar ("ADEA toolbar"): history, sidebars, workspace switcher and global surfaces. */
export class Toolbar {
  readonly root: Locator

  constructor(private readonly page: Page) {
    this.root = page.getByRole('banner', { name: 'ADEA toolbar' })
  }

  get back() {
    return this.root.getByRole('button', { name: 'Back', exact: true })
  }
  get forward() {
    return this.root.getByRole('button', { name: 'Forward', exact: true })
  }

  /** The leading sidebar toggle, whichever way it currently points. */
  get sidebarToggle() {
    return this.root.getByRole('button', { name: /^(Collapse|Expand) contextual sidebar$/ })
  }

  /** The trailing utilities toggle: Threads in the Agent view, the utility sidebar in Dev. */
  get utilitiesToggle() {
    return this.root.getByRole('button', {
      name: /^(Collapse|Expand) (threads|utility sidebar)$/,
    })
  }

  get workspaceSwitcher() {
    return this.root.getByRole('button', { name: /^Switch workspace, current:/ })
  }

  /** The workspace menu the switcher opens. */
  get workspaceMenu() {
    return this.page.getByRole('menu', { name: /^Switch workspace, current:/ })
  }

  get runtimeResources() {
    return this.root.getByRole('button', { name: 'Runtime resources', exact: true })
  }
  get appearance() {
    return this.root.getByRole('button', { name: 'Appearance settings', exact: true })
  }
  get notifications() {
    return this.root.getByRole('button', { name: 'Notifications', exact: true })
  }

  /** The switcher, once it names `workspace` as the current one. */
  switcherFor(workspace: string): Locator {
    const escaped = workspace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp - escaped test constant, anchored
    return this.root.getByRole('button', {
      name: new RegExp(`^Switch workspace, current: (?:.* )?${escaped}$`),
    })
  }

  async openWorkspaceMenu(): Promise<Locator> {
    await this.workspaceSwitcher.click()
    await this.workspaceMenu.waitFor()
    return this.workspaceMenu
  }

  /** Selects a workspace by its visible name from the switcher menu. */
  async switchWorkspace(name: string): Promise<void> {
    const menu = await this.openWorkspaceMenu()
    await menu.getByRole('menuitemradio', { name, exact: true }).click()
  }
}
