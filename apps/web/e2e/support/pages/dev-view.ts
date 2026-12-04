import type { Locator, Page } from '@playwright/test'

/** The Dev view: projects and files on the left, the pane grid in the centre, utilities right. */
export class DevView {
  readonly sidebar: Locator
  readonly panes: Locator

  constructor(private readonly page: Page) {
    this.sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
    this.panes = page.getByRole('region', { name: 'Developer workspace panes' })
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
  /** The Files section's bar toggle: its head when open, the sidebar's foot when minimized. */
  get leftUtilityToggle() {
    return this.sidebar.getByRole('button', { name: /^(Collapse|Expand) files$/ })
  }
  pane(kind: string): Locator {
    return this.panes.getByRole('region', { name: `${kind} pane` })
  }
}
