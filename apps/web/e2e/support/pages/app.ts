// The page object for the whole Adea shell. Specs start here:
//
//   await app.open({ view: 'dev' })
//   await app.rail.view('Agent view').click()
//   const settings = await app.settings.open('keyboard')
//
// Page objects locate by role and accessible name, the way a person (and a screen reader) finds
// a control. They expose locators and intent-level actions; assertions stay in the spec, so a
// failure points at the behaviour, not at a helper.
import type { Page } from '@playwright/test'

import type { Backend } from '../backend'
import { AppLibrary } from './app-library'
import { Appearance } from './appearance'
import { Conversations } from './conversations'
import { DevView } from './dev-view'
import { Rail } from './rail'
import { SearchPalette } from './search-palette'
import { Settings } from './settings'
import { Toolbar } from './toolbar'

export type OpenOptions = Readonly<{
  /** The workspace view: `agent` (default), `dev` or `virtual`. */
  view?: 'agent' | 'dev' | 'virtual'
  /** A full-width app or the App Library, by its `app` query value. */
  app?: string
  /** A workspace to select, by id (a `?workspace=` deep link). */
  workspace?: string
  /** A hash route such as `settings/keyboard`, without the `#`. */
  hash?: string
}>

/** The URL a person would open for these options. */
export function appUrl(options: OpenOptions = {}): string {
  const query = new URLSearchParams()
  if (options.workspace) query.set('workspace', options.workspace)
  if (options.view) query.set('view', options.view)
  if (options.app) query.set('app', options.app)
  const search = query.toString()
  return `/${search ? `?${search}` : ''}${options.hash ? `#${options.hash}` : ''}`
}

export class AdeaApp {
  readonly toolbar: Toolbar
  readonly rail: Rail
  readonly settings: Settings
  readonly appearance: Appearance
  readonly library: AppLibrary
  readonly search: SearchPalette
  readonly conversations: Conversations
  readonly dev: DevView

  constructor(
    readonly page: Page,
    readonly backend: Backend
  ) {
    this.toolbar = new Toolbar(page)
    this.rail = new Rail(page)
    this.settings = new Settings(page)
    this.appearance = new Appearance(page)
    this.library = new AppLibrary(page)
    this.search = new SearchPalette(page)
    this.conversations = new Conversations(page)
    this.dev = new DevView(page)
  }

  /** The main landmark of the current view. */
  get main() {
    return this.page.getByRole('main')
  }

  /** The skip link every page starts with. */
  get skipLink() {
    return this.page.getByRole('link', { name: 'Skip to content' })
  }

  /**
   * Opens the app and waits until the shell is interactive: the toolbar and the rail are
   * rendered and the workspace switcher names the active workspace.
   */
  async open(options: OpenOptions = {}): Promise<void> {
    await this.page.goto(appUrl(options))
    await this.ready()
  }

  /**
   * Waits for the shell after a navigation the test caused another way (reload, link). The shell
   * only has to be rendered: a modal the URL opens (Settings) hides it from the accessibility tree.
   */
  async ready(): Promise<void> {
    // Role queries skip content a modal hides, so readiness reads the shell's own slots.
    await this.page.locator('[data-slot="shell-rail"]').waitFor({ state: 'attached' })
    await this.page.locator('[data-slot="workspace-switcher"]').waitFor({ state: 'attached' })
  }

  async reload(): Promise<void> {
    await this.page.reload()
    await this.ready()
  }
}
