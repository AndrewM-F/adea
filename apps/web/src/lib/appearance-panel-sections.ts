import type { AppearancePanelTab } from '../components/workspace-appearance-control'

/**
 * The Settings sections that only forward to the Appearance panel, and the tab each opens.
 * `appearance` is the framework's own section id; `terminal` and `code` are the app's.
 */
const PANEL_TABS: Readonly<Record<string, AppearancePanelTab>> = {
  appearance: 'global',
  terminal: 'terminal',
  code: 'code',
}

export function appearancePanelTabForSection(section: string): AppearancePanelTab | undefined {
  return Object.hasOwn(PANEL_TABS, section) ? PANEL_TABS[section] : undefined
}

/** The tab for a Settings navigation trigger, whose id ends `-trigger-<section>`. */
function appearancePanelTabForTrigger(triggerId: string): AppearancePanelTab | undefined {
  const marker = '-trigger-'
  const at = triggerId.lastIndexOf(marker)
  return at < 0 ? undefined : appearancePanelTabForSection(triggerId.slice(at + marker.length))
}

/** The tab for an event on (or inside) a Settings navigation trigger. */
export function appearancePanelTabForEvent(event: Event): AppearancePanelTab | undefined {
  const trigger = event.target instanceof Element ? event.target.closest('[role="tab"]') : null
  return trigger ? appearancePanelTabForTrigger(trigger.id) : undefined
}

/**
 * The tab for a section picked from a narrow window's Settings dropdowns. Picking there is always a
 * choice; in the wide list the arrow keys select each section they pass, so a selection alone is not.
 */
export function appearancePanelTabForMenuChoice(
  section: string,
  root: ParentNode = document
): AppearancePanelTab | undefined {
  return root.querySelector('[role="dialog"] [data-navigation-layout="menus"]')
    ? appearancePanelTabForSection(section)
    : undefined
}

/** The tab for a `#settings/<section>` link. */
export function appearancePanelTabForHash(hash: string): AppearancePanelTab | undefined {
  const prefix = '#settings/'
  return hash.startsWith(prefix)
    ? appearancePanelTabForSection(hash.slice(prefix.length))
    : undefined
}
