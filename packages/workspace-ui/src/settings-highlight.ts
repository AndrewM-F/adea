// Brings a setting into view and marks it for a moment, after the palette opened its section.
// The section loads on demand, so the row may not exist yet: watch the page until it appears or
// a short time passes. The row is found by the label it renders (a row label or a section
// heading inside the Settings dialog); nothing is clicked or focused, so keyboard focus stays
// where the dialog put it.

/** How long the row stays marked. */
const FLASH_MS = 1600
/** How long to wait for a section that is still loading. */
const WAIT_MS = 3000

const normalize = (text: string | null) => (text ?? '').replaceAll(/\s+/g, ' ').trim().toLowerCase()

/** The row or section card whose label or heading reads `label`, on the page (those slots exist only in Settings). */
export function findSettingTarget(label: string, root: ParentNode = document): HTMLElement | null {
  const wanted = normalize(label)
  const names = root.querySelectorAll<HTMLElement>(
    '[data-slot="settings-row-label"], [data-slot="settings-section"] h2'
  )
  for (const name of names) {
    if (normalize(name.textContent) !== wanted) continue
    return name.closest<HTMLElement>('[data-slot="settings-row"], [data-slot="settings-section"]')
  }
  return null
}

function mark(target: HTMLElement): void {
  target.scrollIntoView({ block: 'center', behavior: 'auto' })
  target.dataset.settingHighlighted = 'true'
  target.animate?.(
    [
      { backgroundColor: 'color-mix(in oklab, var(--primary, currentColor) 18%, transparent)' },
      { backgroundColor: 'transparent' },
    ],
    { duration: FLASH_MS, easing: 'ease-out' }
  )
  window.setTimeout(() => {
    delete target.dataset.settingHighlighted
  }, FLASH_MS)
}

/**
 * Marks the setting named `label` once it is on the page. Returns a function that stops waiting.
 * When the label never appears (a renamed row), nothing happens: the section is still open.
 */
export function highlightSetting(label: string): () => void {
  const found = findSettingTarget(label)
  if (found) {
    mark(found)
    return () => undefined
  }
  const observer = new MutationObserver(() => {
    const target = findSettingTarget(label)
    if (!target) return
    stop()
    mark(target)
  })
  const timer = window.setTimeout(() => stop(), WAIT_MS)
  function stop() {
    observer.disconnect()
    window.clearTimeout(timer)
  }
  observer.observe(document.body, { childList: true, subtree: true })
  return stop
}
