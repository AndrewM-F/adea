// Brings a setting into view and marks it for a moment, after the palette opened its section.
// The section loads on demand, so the row may not exist yet: watch the page until it appears or
// a short time passes. The row is found by the label it renders (a row label or a section
// heading inside the Settings dialog). Nothing is clicked. From the palette keyboard focus stays
// where the opening dialog put it; a pick from the Settings search field moves it to the setting.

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

/** Focuses the setting's own control (not its help button), else the row itself. */
function focusSetting(target: HTMLElement): void {
  const control = target.querySelector<HTMLElement>(
    ['button', 'input', 'select', 'textarea', '[tabindex="0"]']
      .map((kind) => `${kind}:not(:disabled, [tabindex="-1"], [data-slot$="-help"])`)
      .join(', ')
  )
  if (!control) target.tabIndex = -1
  ;(control ?? target).focus({ preventScroll: true })
}

function mark(target: HTMLElement, focus: boolean): void {
  if (focus) focusSetting(target)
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
 * With `focus`, keyboard focus moves to the setting's control too.
 * When the label never appears (a renamed row), nothing happens: the section is still open.
 */
export function highlightSetting(
  label: string,
  options: Readonly<{ focus?: boolean }> = {}
): () => void {
  const focus = options.focus === true
  const found = findSettingTarget(label)
  if (found) {
    mark(found, focus)
    return () => undefined
  }
  const observer = new MutationObserver(() => {
    const target = findSettingTarget(label)
    if (!target) return
    stop()
    mark(target, focus)
  })
  const timer = window.setTimeout(() => stop(), WAIT_MS)
  function stop() {
    observer.disconnect()
    window.clearTimeout(timer)
  }
  observer.observe(document.body, { childList: true, subtree: true })
  return stop
}
