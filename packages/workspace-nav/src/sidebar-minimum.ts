import { createSignal, type Accessor } from 'solid-js'

/*
 * The sidebar's measured minimum: the narrowest width at which the top bar's workspace switcher
 * still shows "Home" in full. SIDEBAR_MIN_WIDTH (sidebar-width.ts) is that width at the default
 * text size on macOS; the text zoom chords (Cmd/Ctrl with + and -) step the UI font tier, which
 * widens the name, so the minimum is measured from the live top bar instead and follows every
 * zoom step, font, platform inset and control size without a table of numbers.
 *
 * The top bar's leading half is `rail + sidebar - start inset` wide (conventional-workspace.css)
 * and holds fixed controls (history arrows, the sidebar toggle, gaps, end padding) plus the
 * switcher's slot, which takes what is left. So the sidebar must be at least
 *
 *   (leading - slot)          the fixed controls, as laid out now
 * + slot padding and border
 * + the switcher showing "Home": its padding, border, mark, chevron, the gaps between them,
 *                                and the name "Home" in the switcher's own font, or just past
 *                                the slot's compact breakpoint (6rem) when that is wider
 * - (rail - start inset)
 */

/** The workspace name the minimum keeps whole: the personal workspace. */
const SIDEBAR_MINIMUM_REFERENCE_NAME = 'Home'

export type SidebarMinimumLayout = Readonly<{
  /** The leading half's border-box width. */
  leadingWidth: number
  /** The switcher slot's border-box width. */
  slotWidth: number
  /** The slot's inline padding and border, both edges together. */
  slotInlineChrome: number
  /** The switcher button's inline padding and border, both edges together. */
  buttonInlineChrome: number
  /** The button's flex column gap. */
  buttonGap: number
  /** The workspace mark's width. */
  markWidth: number
  /** The chevron's width. */
  chevronWidth: number
  /** "Home" laid out in the switcher's font. */
  nameWidth: number
  /** `var(--rail-width) - var(--shell-top-bar-inset)`, resolved (negative on macOS). */
  railLessInset: number
  /**
   * The slot width at or below which the switcher drops its name (the `topbar-workspace`
   * container query in conventional-workspace.css, 6rem), resolved.
   */
  compactWidth: number
}>

/** The narrowest sidebar that keeps the reference name whole, in whole pixels. */
export function sidebarMinimumFromLayout(layout: SidebarMinimumLayout): number {
  const fixed = layout.leadingWidth - layout.slotWidth
  // Mark, name and chevron are the button's three flex items: two gaps between them.
  const switcher =
    layout.buttonInlineChrome +
    layout.markWidth +
    layout.nameWidth +
    layout.chevronWidth +
    2 * layout.buttonGap
  // The slot must also stay past the compact breakpoint, which is in rem and so outgrows the
  // name when the root text size grows.
  const slot = layout.slotInlineChrome + Math.max(switcher, layout.compactWidth + 1)
  return Math.ceil(fixed + slot - layout.railLessInset)
}

const [measuredMinimum, setMeasuredMinimum] = createSignal<number>()

/** The last measured minimum, undefined until the top bar has been measured. */
export const measuredSidebarMinimum: Accessor<number | undefined> = measuredMinimum

/** Only for tests: forget the measured minimum. */
export function resetMeasuredSidebarMinimum(value?: number): void {
  setMeasuredMinimum(value)
}

const PROBE_ATTRIBUTE = 'data-sidebar-minimum-probe'
/** The leading half only takes its sidebar-aligned width from this breakpoint up. */
const ALIGNED_QUERY = '(min-width: 48rem)'

const px = (value: string) => {
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : 0
}

const inlineChrome = (style: CSSStyleDeclaration) =>
  px(style.paddingInlineStart) +
  px(style.paddingInlineEnd) +
  px(style.borderInlineStartWidth) +
  px(style.borderInlineEndWidth)

const width = (element: Element) => element.getBoundingClientRect().width

type Probe = Readonly<{
  button: HTMLElement
  root: HTMLElement
  name: HTMLElement
  rail: HTMLElement
  inset: HTMLElement
  compact: HTMLElement
}>

/**
 * A hidden probe inside the switcher button: "Home" in the button's own font (the zoom chords
 * resize it, which is what wakes the measurer), and boxes as wide as the rail, the start inset
 * and the compact breakpoint. It sits first so the chevron stays the button's last child, and a
 * zero-size clipping wrapper keeps it out of layout, hit testing, the accessibility tree and
 * scroll overflow.
 */
function createProbe(button: HTMLElement): Probe {
  const document = button.ownerDocument
  const root = document.createElement('span')
  root.setAttribute(PROBE_ATTRIBUTE, '')
  root.setAttribute('aria-hidden', 'true')
  root.style.cssText =
    'position:absolute;inset-inline-start:0;top:0;width:0;height:0;overflow:hidden;visibility:hidden;contain:strict'
  const name = document.createElement('span')
  name.textContent = SIDEBAR_MINIMUM_REFERENCE_NAME
  name.style.cssText = 'display:inline-block;width:max-content'
  // The rail and the inset apart: on macOS the inset is the wider one, and a negative width
  // would clamp to 0.
  const rail = document.createElement('span')
  rail.style.cssText = 'display:block;height:0;width:var(--rail-width, 3.5rem)'
  const inset = document.createElement('span')
  inset.style.cssText = 'display:block;height:0;width:var(--shell-top-bar-inset, 0.75rem)'
  // Keep in step with `@container topbar-workspace (max-width: 6rem)` in conventional-workspace.css.
  const compact = document.createElement('span')
  compact.style.cssText = 'display:block;height:0;width:6rem'
  root.append(name, rail, inset, compact)
  button.prepend(root)
  return { button, root, name, rail, inset, compact }
}

function measure(probe: Probe): number | undefined {
  const { button } = probe
  const slot = button.closest<HTMLElement>('[data-slot="shell-top-bar-workspace"]')
  const leading = slot?.closest<HTMLElement>('[data-slot="shell-top-bar-leading"]')
  const view = button.ownerDocument.defaultView
  if (!slot || !leading || !view) return undefined
  if (!view.matchMedia(ALIGNED_QUERY).matches) return undefined
  const mark = button.querySelector<HTMLElement>(':scope > [id$="-mark"]')
  const chevron = button.querySelector<SVGElement>(':scope > svg')
  if (!mark || !chevron) return undefined
  const buttonStyle = view.getComputedStyle(button)
  const leadingWidth = width(leading)
  // A collapsed or hidden top bar has nothing to measure.
  if (leadingWidth <= 0) return undefined
  return sidebarMinimumFromLayout({
    leadingWidth,
    slotWidth: width(slot),
    slotInlineChrome: inlineChrome(view.getComputedStyle(slot)),
    buttonInlineChrome: inlineChrome(buttonStyle),
    buttonGap: px(buttonStyle.columnGap),
    markWidth: width(mark),
    chevronWidth: width(chevron),
    nameWidth: width(probe.name),
    railLessInset: width(probe.rail) - width(probe.inset),
    compactWidth: width(probe.compact),
  })
}

/** The switcher in the workspace frame's top bar, when it is rendered. */
function findSwitcher(document: Document): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    '.workspace-frame [data-slot="shell-top-bar-leading"] [data-slot="shell-top-bar-workspace"] [data-slot="workspace-switcher"]'
  )
}

let users = 0
let probe: Probe | undefined
let resizeObserver: ResizeObserver | undefined
let mutationObserver: MutationObserver | undefined
let observedBar: Element | undefined

function remeasure(): void {
  if (!probe) return
  const next = measure(probe)
  if (next !== undefined) setMeasuredMinimum(next)
}

function detachProbe(): void {
  resizeObserver?.disconnect()
  resizeObserver = undefined
  probe?.root.remove()
  probe = undefined
}

/**
 * Find (again) the switcher and keep a probe in it. The top bar re-renders its switcher when the
 * view or the workspace changes, so this runs on every top bar mutation and sidebar attach; it is
 * a no-op while the probe's switcher is still in the document.
 */
export function refreshSidebarMinimum(): void {
  if (users === 0 || typeof document === 'undefined') return
  if (typeof ResizeObserver === 'undefined') return
  if (probe?.button.isConnected && probe.root.parentElement === probe.button) {
    // Measure in this frame's own layout, before it paints: a new observation always reports
    // once. Reading the widths here laid the whole page out again on every tab switch.
    resizeObserver?.unobserve(probe.name)
    resizeObserver?.observe(probe.name)
    return
  }
  detachProbe()
  const button = findSwitcher(document)
  if (!button) return
  probe = createProbe(button)
  const slot = button.closest('[data-slot="shell-top-bar-workspace"]')
  const leading = button.closest('[data-slot="shell-top-bar-leading"]')
  resizeObserver = new ResizeObserver(remeasure)
  // The name probe resizes on a zoom step; the leading half and the slot on a window, inset or
  // sidebar change; the mark and chevron if the controls scale with the text. Each reports once
  // when first observed, which is the first measurement.
  for (const element of [
    probe.name,
    probe.rail,
    probe.inset,
    probe.compact,
    slot,
    leading,
    button,
  ]) {
    if (element) resizeObserver.observe(element)
  }
  const bar = button.closest('[data-slot="shell-top-bar"]')
  if (bar && bar !== observedBar && typeof MutationObserver !== 'undefined') {
    mutationObserver?.disconnect()
    observedBar = bar
    mutationObserver = new MutationObserver(refreshSidebarMinimum)
    mutationObserver.observe(bar, { childList: true, subtree: true })
  }
}

/**
 * Start measuring for one sidebar; the returned function stops. Every view's sidebar shares the
 * one probe, which goes away with the last of them.
 */
export function observeSidebarMinimum(): () => void {
  users += 1
  // Not during the caller's render: the measurement writes a signal.
  queueMicrotask(refreshSidebarMinimum)
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    users -= 1
    if (users > 0) return
    detachProbe()
    mutationObserver?.disconnect()
    mutationObserver = undefined
    observedBar = undefined
  }
}
