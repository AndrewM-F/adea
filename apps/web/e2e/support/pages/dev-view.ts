import type { Locator, Page } from '@playwright/test'

/** The Dev view: projects and files on the left, the pane grid in the centre, utilities right. */
export class DevView {
  readonly sidebar: Locator
  readonly panes: Locator

  constructor(private readonly page: Page) {
    this.sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
    this.panes = page.getByRole('region', { name: 'Developer workspace panes' })
  }

  get actions() {
    return this.page.getByRole('toolbar', { name: 'Developer workspace actions' })
  }
  get projects() {
    return this.sidebar.getByRole('region', { name: 'Projects' })
  }
  get addProject() {
    return this.projects.getByRole('button', { name: 'Add project', exact: true })
  }
  get groupBy() {
    return this.projects.getByRole('button', { name: /^Group by, currently / })
  }
  get files() {
    return this.sidebar.getByRole('region', { name: 'Files' })
  }
  get filesAndSourceControl() {
    return this.sidebar.getByRole('group', { name: 'Files and Source Control' })
  }
  get closeAllPanes() {
    return this.actions.getByRole('button', { name: 'Close all panes', exact: true })
  }
  get reopenClosedPane() {
    return this.actions.getByRole('button', { name: 'Reopen closed pane', exact: true })
  }
  get leftUtilityToggle() {
    return this.actions.getByRole('button', { name: /^(Collapse|Expand) left utility sidebar$/ })
  }
  pane(kind: string): Locator {
    return this.panes.getByRole('region', { name: `${kind} pane` })
  }
}
