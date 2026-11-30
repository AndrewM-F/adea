import type { Locator, Page } from '@playwright/test'

/** The workspace search palette (Ctrl/Cmd+K): a combobox over a listbox of results. */
export class SearchPalette {
  readonly dialog: Locator

  constructor(private readonly page: Page) {
    this.dialog = page.getByRole('dialog', { name: 'Search workspace', exact: true })
  }

  get input() {
    return this.dialog.getByRole('combobox', { name: 'Search workspace' })
  }
  get results() {
    return this.dialog.getByRole('listbox', { name: 'Search results' })
  }
  get close() {
    return this.dialog.getByRole('button', { name: 'Close', exact: true })
  }

  /** A result whose accessible name starts with the given title. */
  result(title: string): Locator {
    const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp - escaped test constant, anchored
    return this.results.getByRole('option', { name: new RegExp(`^${escaped}\\b`) })
  }

  async query(text: string): Promise<void> {
    await this.input.fill(text)
  }
}
