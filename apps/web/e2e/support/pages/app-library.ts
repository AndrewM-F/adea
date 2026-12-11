import type { Locator, Page } from '@playwright/test'

/** The App Library page: enable, open and order the workspace's apps. */
export class AppLibrary {
  readonly root: Locator

  constructor(private readonly page: Page) {
    this.root = page.getByRole('main', { name: 'App Library' })
  }

  get heading() {
    return this.root.getByRole('heading', { name: 'App Library', level: 1 })
  }
  get search() {
    return this.root.getByRole('searchbox', { name: 'Search apps' })
  }
  get enabledOnly() {
    return this.root.getByRole('button', { name: 'Show enabled only' })
  }
  get resetNavigation() {
    return this.root.getByRole('button', { name: 'Reset Navigation', exact: true })
  }

  enable(name: string): Locator {
    return this.root.getByRole('button', { name: `Enable ${name}`, exact: true })
  }
  disable(name: string): Locator {
    return this.root.getByRole('button', { name: `Disable ${name}`, exact: true })
  }
  open(name: string): Locator {
    return this.root.getByRole('button', { name: `Open ${name}`, exact: true })
  }
  moveLeft(name: string): Locator {
    return this.root.getByRole('button', { name: `Move ${name} left`, exact: true })
  }
  moveRight(name: string): Locator {
    return this.root.getByRole('button', { name: `Move ${name} right`, exact: true })
  }
  dragHandle(name: string): Locator {
    return this.root.getByRole('button', { name: `Drag ${name} to reorder`, exact: true })
  }

  /**
   * Moves an app one place. The move buttons show only while the pointer is over the app's card,
   * as they do for a person, so the pointer goes to the card first.
   */
  async move(name: string, direction: 'left' | 'right'): Promise<void> {
    await this.enable(name).or(this.disable(name)).hover()
    await (direction === 'left' ? this.moveLeft(name) : this.moveRight(name)).click()
  }

  /** The app names in the order the library shows them, once it shows any. */
  async order(): Promise<string[]> {
    const handle = this.root.getByRole('button', { name: /^Drag .+ to reorder$/ })
    await handle.first().waitFor()
    const handles = await handle.all()
    return Promise.all(
      handles.map(async (h) =>
        ((await h.getAttribute('aria-label')) ?? '').replace(/^Drag (.+) to reorder$/, '$1')
      )
    )
  }

  /** Enables an app if it is off; a no-op when it is already in the sidebar. */
  async ensureEnabled(name: string): Promise<void> {
    // Wait for the row to show one of its two states first: `isVisible` answers at once, so on a
    // library still rendering it read "not shown", skipped the click and waited for Disable forever.
    await this.enable(name).or(this.disable(name)).waitFor()
    if (await this.enable(name).isVisible()) await this.enable(name).click()
    await this.disable(name).waitFor()
  }

  /** Reads the running app's catalog without loading its renderer into Playwright's Node process. */
  async appIds(): Promise<string[]> {
    return this.root
      .locator('.workspace-app-library__grid > [data-app-id]')
      .evaluateAll((tiles) => tiles.map((tile) => tile.getAttribute('data-app-id') ?? ''))
  }
}
