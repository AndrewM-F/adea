import { createEffect, createMemo, createSignal, onCleanup, untrack, type Accessor } from 'solid-js'

import {
  measuredSidebarMinimum,
  observeSidebarMinimum,
  refreshSidebarMinimum,
} from './sidebar-minimum'

/*
 * One stored width for every contextual workspace sidebar (Dev, Chat and
 * Virtual): one drag in any view resizes them all. The width lands on the
 * shared layout root as `--conventional-sidebar-width`, which the sidebar,
 * the toolbar and the Dev top bar's section alignment all read.
 */

export const SIDEBAR_WIDTH_STORAGE_KEY = 'adea:workspace-sidebar-width'
/**
 * The narrowest sidebar, and where it starts: exactly the width at which the top bar's workspace
 * switcher shows a short workspace name ("Home", the personal workspace) without truncating it.
 * The top bar's leading half is `rail + sidebar - start inset` wide (conventional-workspace.css),
 * so on macOS, where the inset clears the window controls, the sidebar must cover:
 *
 *   84  the macOS start inset (`--shell-top-bar-inset`), less
 *   56  the rail (`--rail-width`), plus
 *   64  Back and Forward (two 28px icon buttons and their 8px gap)
 *    8  the leading half's gap
 *   28  the sidebar toggle
 *    8  the leading half's gap
 *   99  the switcher showing "Home": 10px padding, the 20px mark, 6px gap, the 34px name
 *       (the system UI face at 12px), 6px gap, the 14px chevron, 8px end padding, rounded up
 *    8  the leading half's end padding before the divider
 *
 * = 243px. Everywhere else (web, Windows) the inset is smaller, so the name has more room. The
 * Dev sidebar's Files / Source control switch, the widest fixed row a view puts in the sidebar,
 * fits in 240px, so it fits here too. The stylesheets' fallback for an unset
 * `--conventional-sidebar-width` is this value in rem (15.1875rem).
 *
 * This is the floor. Larger text (the Cmd/Ctrl + zoom chord) widens "Home", so the live minimum
 * is measured from the top bar (sidebar-minimum.ts) and `sidebarMinimumWidth` raises the floor to
 * it; see `createSidebarWidth` for how the width follows it.
 */
export const SIDEBAR_MIN_WIDTH = 84 - 56 + 64 + 8 + 28 + 8 + 99 + 8
export const SIDEBAR_MAX_WIDTH = 448
export const SIDEBAR_DEFAULT_WIDTH = SIDEBAR_MIN_WIDTH
/** Room beside the sidebar past which the stylesheet never caps it: the rail, the main column's
 * 20rem and Tasks' 15rem at the largest text size. */
const UNCAPPED_ROOM = 1_000
/** The keyboard resize step, in pixels. */
export const SIDEBAR_WIDTH_STEP = 16

/**
 * The narrowest sidebar right now: the floor, or wider when the current text size needs more
 * room for "Home" in the workspace switcher.
 */
export function sidebarMinimumWidth(): number {
  const measured = measuredSidebarMinimum()
  return measured === undefined
    ? SIDEBAR_MIN_WIDTH
    : Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, measured))
}

export function clampSidebarWidth(width: number, minimum = SIDEBAR_MIN_WIDTH): number {
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(minimum, Math.round(width)))
}

/**
 * The element that carries the width variable: the workspace frame, else a
 * standalone contextual shell, else the host's own root (`fallbackSelector`).
 */
export function sidebarWidthRootFor(
  sidebar: HTMLElement | null | undefined,
  fallbackSelector?: string
): HTMLElement | null {
  if (!sidebar) return null
  return (
    sidebar.closest<HTMLElement>('.workspace-frame') ??
    sidebar.closest<HTMLElement>('.workspace-shell--contextual') ??
    (fallbackSelector ? sidebar.closest<HTMLElement>(fallbackSelector) : null) ??
    null
  )
}

export function applySidebarWidth(root: HTMLElement, width: number): void {
  const minimum = untrack(sidebarMinimumWidth)
  // The stylesheet may draw it narrower in a small window, never below this.
  root.style.setProperty('--conventional-sidebar-minimum', `${minimum}px`)
  root.style.setProperty('--conventional-sidebar-width', `${clampSidebarWidth(width, minimum)}px`)
}

/** The persisted width, clamped; undefined when nothing usable is stored. */
export function readStoredSidebarWidth(): number | undefined {
  let raw: string | null = null
  try {
    raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)
  } catch {
    return undefined
  }
  const stored = Number(raw)
  if (raw === null || !Number.isFinite(stored) || stored <= 0) return undefined
  return clampSidebarWidth(stored)
}

export function persistSidebarWidth(width: number): void {
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clampSidebarWidth(width)))
  } catch {
    // Storage can be unavailable (private mode, blocked site data); the width
    // still applies for this session.
  }
}

/**
 * The width the user chose (the last drag, else the stored width), before any raise to the
 * current minimum. Shared by every view's sidebar, like the width itself.
 */
let chosenWidth: number | undefined

function chosenSidebarWidth(): number {
  return chosenWidth ?? readStoredSidebarWidth() ?? SIDEBAR_DEFAULT_WIDTH
}

export type SidebarWidthController = Readonly<{
  /** The current width, for the resize handle's value. */
  width: Accessor<number>
  /** The narrowest width the handle may reach at the current text size. */
  minimum: Accessor<number>
  /** The layout root the width variable is written to, once connected. */
  root: Accessor<HTMLElement | null>
  /** `ContextualSidebar.onSidebarElement`: tracks the inline aside. */
  onSidebarElement: (element: HTMLElement | undefined, mobile: boolean) => void
  /** `ContextualSidebar.onWidthChange`: applies a live drag. */
  onWidthChange: (width: number) => void
  /** `ContextualSidebar.onWidthCommit`: persists the settled width. */
  onWidthCommit: (width: number) => void
}>

/** The workspace frame, when the document has one: the root every view's sidebar shares. */
function documentFrame(): HTMLElement | null {
  return typeof document === 'undefined'
    ? null
    : document.querySelector<HTMLElement>('.workspace-frame')
}

/**
 * The resizable sidebar's width state. The inline panel is unmounted below
 * 48rem, so the layout root only becomes observable once the desktop aside
 * mounts (or after a narrow-to-wide reparent); the first paint at a narrow
 * viewport mounts and immediately detaches the inline aside before the media
 * query resolves, so only a connected node names the root. The persisted
 * width is restored as soon as that root exists.
 *
 * The resize handle is drawn at `width`, while the sidebar's box follows the
 * variable on the root, so the two must never disagree. `width` therefore
 * starts from the stored value (not a default that waits for the root), the
 * workspace frame stands in for a root that has not been found yet, and the
 * inline aside's measured width corrects `width` whenever the layout gave the
 * sidebar a different one (another view applied the variable first, or the
 * frame capped it).
 *
 * The minimum follows the text size: a zoom step that needs more room for "Home" in the workspace
 * switcher widens a narrower sidebar to the new minimum, and a wider one keeps its width. The
 * user's own width (the stored one, or the last drag) is what is kept and persisted, never the
 * widened one, so zooming back out returns the sidebar to it.
 */
export function createSidebarWidth(
  options: Readonly<{ fallbackRootSelector?: string }> = {}
): SidebarWidthController {
  // The component's DOM ref clears synchronously during cleanup. Only this
  // ref signal accepts the write; observer and width behavior stay unchanged.
  const [sidebar, setSidebar] = createSignal<HTMLElement | undefined>(undefined, {
    ownedWrite: true,
  })
  let latest: HTMLElement | undefined
  let dragged = false
  const [width, setWidth] = createSignal(
    untrack(() => Math.max(chosenSidebarWidth(), sidebarMinimumWidth()))
  )
  const [rootTick, setRootTick] = createSignal(0)
  onCleanup(observeSidebarMinimum())
  const root = createMemo(() => {
    const element = sidebar()
    void rootTick()
    return element?.isConnected ? sidebarWidthRootFor(element, options.fallbackRootSelector) : null
  })

  /**
   * Applies a width and points the handle at the one drawn: a small window's cap
   * (conventional-workspace.css) can leave the box as it was, which no resize observer reports.
   */
  const show = (element: HTMLElement, applied: number) => {
    applySidebarWidth(element, applied)
    // A window with room to spare never caps it, so the measurement (a layout) is skipped there.
    if (window.innerWidth - applied >= UNCAPPED_ROOM) return void setWidth(applied)
    const drawn = Math.round(untrack(sidebar)?.getBoundingClientRect().width ?? 0)
    setWidth(drawn >= untrack(sidebarMinimumWidth) && drawn < applied ? drawn : applied)
  }

  // The frame is looked up when the effect applies, after the view's DOM is in the document.
  createEffect(root, (found) => {
    const element = found ?? documentFrame()
    if (!element) return
    const stored = readStoredSidebarWidth()
    if (stored === undefined) return
    chosenWidth = stored
    const applied = Math.max(stored, untrack(sidebarMinimumWidth))
    show(element, applied)
  })

  // A text zoom step moved the minimum: raise a narrower sidebar to it, or return a raised one
  // toward the user's own width; a sidebar already wider than both keeps its width.
  createEffect(
    () => sidebarMinimumWidth(),
    (minimum) =>
      untrack(() => {
        const element = root() ?? documentFrame()
        if (!element) return
        const applied = Math.max(chosenSidebarWidth(), minimum)
        if (applied === width()) {
          element.style.setProperty('--conventional-sidebar-minimum', `${minimum}px`)
          return
        }
        show(element, applied)
      })
  )

  // Keep the handle on the sidebar's real edge. A collapsed or detached aside
  // measures zero and is ignored; a live drag already writes the same width.
  createEffect(sidebar, (element) => {
    if (!element || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      const measured = Math.round(element.getBoundingClientRect().width)
      if (measured < sidebarMinimumWidth() || measured > SIDEBAR_MAX_WIDTH) return
      if (measured !== width()) setWidth(measured)
    })
    observer.observe(element)
    return () => observer.disconnect()
  })

  return {
    width,
    minimum: sidebarMinimumWidth,
    root,
    onSidebarElement: (element, mobile) => {
      if (mobile) return
      latest = element
      setSidebar(element)
      // The top bar may render after the sidebar; look for its switcher again.
      queueMicrotask(refreshSidebarMinimum)
      // Solid refs run before insertion; the root memo needs a nudge once the
      // aside is attached to observe its frame ancestor. A view that mounts
      // behind a Loading boundary attaches the aside frames later than the next
      // microtask, so keep nudging each frame until it is connected.
      if (element) {
        let frames = 0
        const nudge = () => {
          // `latest`, not `sidebar()`: a signal read lags its write until the flush.
          if (latest !== element) return
          setRootTick((tick) => tick + 1)
          if (!element.isConnected && ++frames < 120) requestAnimationFrame(nudge)
        }
        queueMicrotask(nudge)
      }
    },
    onWidthChange: (next) => {
      const element = root() ?? documentFrame()
      if (!element) return
      const clamped = clampSidebarWidth(next, sidebarMinimumWidth())
      const before = chosenSidebarWidth()
      dragged = true
      show(element, clamped)
      // Pulled wider than this window draws: a wider width kept for a larger window stays.
      chosenWidth = untrack(width) < clamped ? Math.max(before, clamped) : clamped
    },
    // A press on the edge that moved nothing reports the drawn width, which a small window may have
    // capped: only a real change replaces the stored one.
    onWidthCommit: (next) => {
      if (!dragged) return
      dragged = false
      const kept = Math.max(next, untrack(width) < next ? chosenSidebarWidth() : 0)
      persistSidebarWidth(clampSidebarWidth(kept, sidebarMinimumWidth()))
    },
  }
}
