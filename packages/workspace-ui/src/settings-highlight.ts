// Brings a setting into view and marks it for a moment, after the palette opened its section.
// The section loads on demand, so the row may not exist yet: watch the page until it appears or
// a short time passes. The row is found by the label it renders (a row label or a section
// heading inside the Settings dialog). Nothing is clicked. From the palette keyboard focus stays
// where the opening dialog put it; a pick from the Settings search field moves it to the setting.

/** How long the row stays marked. */
const FLASH_MS = 1600
/** How long to wait for a section that is still loading, and to follow its row as it does. */
const WAIT_MS = 3000

const normalize = (text: string | null) => (text ?? '').replaceAll(/\s+/g, ' ').trim().toLowerCase()

/**
 * The row or section card whose label or heading reads `label`, on the page (a row label exists only
 * in Settings). Found by their parts: a section or row may carry a `data-slot` of its own.
 */
export function findSettingTarget(label: string, root: ParentNode = document): HTMLElement | null {
  const wanted = normalize(label)
  const names = root.querySelectorAll<HTMLElement>('[data-slot="settings-row-label"], section h2')
  for (const name of names) {
    if (normalize(name.textContent) !== wanted) continue
    const content = name.closest('[data-slot="settings-row-content"]')
    return content ? content.parentElement : name.closest('section')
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

/** Centres the row, or a section's heading: a section can be taller than the page. */
function bringIntoView(target: HTMLElement): void {
  const anchor = (target.matches('section') && target.querySelector('h2')) || target
  anchor.scrollIntoView({ block: 'center', behavior: 'auto' })
}

function mark(target: HTMLElement, focus: boolean): void {
  if (focus) focusSetting(target)
  bringIntoView(target)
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
 * Marks the setting named `label` once `section`'s own page shows it: the page being left can hold
 * a row of the same name. While the page is still loading, parts that arrive above the row push it
 * out of view or draw it anew, so it is brought back until the person acts or the wait ends.
 * Returns a function that stops. With `focus`, keyboard focus moves to the setting's control too.
 * When the label never appears (a renamed row), nothing happens: the section is still open.
 */
export function highlightSetting(
  label: string,
  section: string,
  options: Readonly<{ focus?: boolean }> = {}
): () => void {
  let marked: HTMLElement | undefined
  const show = () => {
    const page = document.querySelector(`[role="tabpanel"][id$="-content-${section}"]`)
    const target = page && findSettingTarget(label, page)
    if (!target) return
    if (target === marked) return bringIntoView(target)
    // A row drawn anew takes the focus its first drawing had, unless it has moved on.
    const focus = options.focus === true && (!marked || document.activeElement === document.body)
    marked = target
    mark(target, focus)
  }
  const observer = new MutationObserver(show)
  const timer = window.setTimeout(stop, WAIT_MS)
  const input = ['wheel', 'pointerdown', 'keydown'] as const
  function stop() {
    observer.disconnect()
    window.clearTimeout(timer)
    for (const kind of input) window.removeEventListener(kind, stop, true)
  }
  for (const kind of input) window.addEventListener(kind, stop, true)
  observer.observe(document.body, { childList: true, subtree: true })
  show()
  return stop
}
