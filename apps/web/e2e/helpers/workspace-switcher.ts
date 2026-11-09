import type { Locator, Page } from '@playwright/test'

/** Select the shared control by purpose and visible choice, not decorative mark naming. */
export function workspaceSwitcher(page: Page, current?: string): Locator {
  const trigger = page
    .getByRole('button', { name: /^Switch workspace, current:/ })
    .and(page.locator('[data-slot="workspace-switcher"]'))
  return current ? trigger.filter({ has: page.getByText(current, { exact: true }) }) : trigger
}

/** The shared label includes the complete choice and may also name a textual mark. */
export function workspaceSwitcherName(current: string): RegExp {
  const escaped = current.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp - pattern built from a repo constant or escaped value, anchored; not attacker input
  return new RegExp(`^Switch workspace, current: (?:.* )?${escaped}$`)
}
