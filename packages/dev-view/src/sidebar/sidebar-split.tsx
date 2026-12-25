import { browserStorage } from '@adea-ai/state/persisted-storage'
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@adea-ai/ui/components/ui/resizable'
import { Show, createMemo, createSignal, onCleanup } from 'solid-js'
import { type JSX } from '@solidjs/web'

/** Where the Projects / Files split is kept, as the top half's share of the sidebar. */
/**
 * v2: v1 could hold the smallest share the group settled on while it had no height. v3 holds only
 * a share the person chose on the divider (the fitted share used by default is never written).
 */
export const SIDEBAR_SPLIT_STORAGE_KEY = 'adea.dev-sidebar.split.v3'
/**
 * The most Projects takes, by default or on the divider: Files never gets less than half the
 * sidebar. It is also the share used until the projects are measured.
 */
export const SIDEBAR_SPLIT_DEFAULT = 0.5
const MIN_SHARE = 0.15
const MAX_SHARE = SIDEBAR_SPLIT_DEFAULT

export function clampSidebarSplit(share: number): number {
  if (!Number.isFinite(share)) return SIDEBAR_SPLIT_DEFAULT
  return Math.min(MAX_SHARE, Math.max(MIN_SHARE, share))
}

/**
 * The share Projects takes while the person has not moved the divider: the height its rows need
 * with the section's own padding (`neededPx`, rounded up, plus a pixel of slack so sub-pixel
 * layout never shows a scrollbar), out of the height the two sections share (`availablePx`, the
 * group without its divider). It is capped at half the sidebar, past which Projects scrolls, and
 * before anything is measured it is that half.
 */
export function fittedSidebarSplit(neededPx: number, availablePx: number): number {
  if (!(availablePx > 0) || !(neededPx > 0)) return SIDEBAR_SPLIT_DEFAULT
  return clampSidebarSplit((Math.ceil(neededPx) + 1) / availablePx)
}

type SplitStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/** The share the person chose by moving the divider, or undefined while they have not. */
export function readSidebarSplit(
  from: Pick<SplitStorage, 'getItem'> | undefined = browserStorage()
): number | undefined {
  try {
    const saved = from?.getItem(SIDEBAR_SPLIT_STORAGE_KEY)
    if (!saved) return undefined
    const share = Number(saved)
    return Number.isFinite(share) ? clampSidebarSplit(share) : undefined
  } catch {
    return undefined
  }
}

function writeSidebarSplit(share: number | undefined): void {
  try {
    if (share === undefined) browserStorage()?.removeItem(SIDEBAR_SPLIT_STORAGE_KEY)
    else
      browserStorage()?.setItem(SIDEBAR_SPLIT_STORAGE_KEY, String(Math.round(share * 1000) / 1000))
  } catch {
    // Blocked or full storage: the split holds for this page load.
  }
}

const sameSizes = (left: readonly number[], right: readonly number[]) =>
  left.length === right.length && left.every((size, index) => size === right[index])

// The divider takes any press near it that starts inside the group, and an open row menu is inside:
// drawn over the page, it stays under its row in the document. The group leaves a press that is
// already handled alone, so the item under the pointer keeps its click.
const keepMenuPress = (event: Event) => {
  if ((event.target as Element | null)?.closest('[role="menu"]')) event.preventDefault()
}

/**
 * The Dev sidebar's two stacked sections: Projects on top, Files / Source control below. Projects
 * takes the height its rows need (with its padding below the last one) up to half the sidebar,
 * and Files fills the rest, so Files never has less than half. Only past that half does Projects
 * scroll. A drag or an arrow key on the divider is kept per device instead (still within that
 * half), and a double click or Enter on it goes back to fitting the projects. Without a bottom
 * section the top fills the sidebar.
 */
export function SidebarSplit(props: {
  top: JSX.Element
  bottom?: JSX.Element
  /** The id of the bottom section. */
  bottomId?: string
  /** Shown under the projects while there is no bottom section (the minimized Files bar). */
  collapsed?: JSX.Element
}) {
  const [chosenShare, setChosenShare] = createSignal(readSidebarSplit())
  // The group lays out once the sidebar has a height: mounted while hidden or before its styles
  // load, it measured nothing and squeezed Projects to the smallest share, then kept that.
  const [measured, setMeasured] = createSignal(false)
  // Observed, and it has no height (hidden, or on a page without the app's styles). The split
  // cannot lay out yet, but the sidebar must not sit empty: Projects shows unsplit meanwhile.
  const [unsized, setUnsized] = createSignal(false)
  // What the projects need (their rows and the section's padding) and what the two sections
  // share, in pixels, read from the laid-out sections so the divider's own height is left out.
  const [neededPx, setNeededPx] = createSignal(0)
  const [availablePx, setAvailablePx] = createSignal(0)
  const sizes = createMemo(
    () => {
      const top = chosenShare() ?? fittedSidebarSplit(neededPx(), availablePx())
      return [top, 1 - top]
    },
    { equals: sameSizes }
  )
  // Only a drag or an arrow key on the divider is the person's choice; a size the group settles
  // on by itself (a window resize, a section mounting) is never written over it.
  let choosing = false
  const choose = (event: Event) => {
    if ((event.target as Element | null)?.closest('[data-slot="resizable-handle"]')) choosing = true
  }
  const reset = (event: Event) => {
    if (!(event.target as Element | null)?.closest('[data-slot="resizable-handle"]')) return
    choosing = false
    writeSidebarSplit(undefined)
    setChosenShare(undefined)
  }
  const onKeyDown = (event: KeyboardEvent) => (event.key === 'Enter' ? reset : choose)(event)
  let observer: ResizeObserver | undefined
  let content: HTMLDivElement | undefined
  let projectsSection: HTMLDivElement | undefined
  let filesSection: HTMLDivElement | undefined
  const measureSections = () => {
    if (!content || !projectsSection || !filesSection) return
    const style = getComputedStyle(projectsSection)
    const padding =
      (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0)
    setNeededPx(content.offsetHeight + padding)
    setAvailablePx(projectsSection.offsetHeight + filesSection.offsetHeight)
  }
  // Returns what lets go of the frame. Solid 2 refuses cleanup registered inside a ref callback,
  // so the branch that renders the frame registers it.
  const observe = (element: HTMLDivElement): (() => void) => {
    element.addEventListener('pointerdown', choose)
    element.addEventListener('pointerdown', keepMenuPress)
    element.addEventListener('keydown', onKeyDown)
    element.addEventListener('dblclick', reset)
    const unlisten = () => {
      element.removeEventListener('pointerdown', choose)
      element.removeEventListener('pointerdown', keepMenuPress)
      element.removeEventListener('keydown', onKeyDown)
      element.removeEventListener('dblclick', reset)
    }
    if (typeof ResizeObserver === 'undefined') {
      setMeasured(true)
      return unlisten
    }
    observer = new ResizeObserver(() => {
      if (element.clientHeight > 0) setMeasured(true)
      else if (!measured()) setUnsized(true)
      measureSections()
    })
    observer.observe(element)
    return () => {
      unlisten()
      observer?.disconnect()
      observer = undefined
    }
  }
  const watchContent = (element: HTMLDivElement) => {
    content = element
    // A project added or removed changes what Projects needs.
    observer?.observe(element)
    queueMicrotask(measureSections)
  }
  return (
    <Show
      when={props.bottom}
      fallback={
        <div class="dev-sidebar-split">
          <div class="dev-sidebar-split__section" data-sidebar-section="projects">
            {props.top}
          </div>
          {props.collapsed}
        </div>
      }
    >
      {(bottom) => {
        let release: (() => void) | undefined
        onCleanup(() => release?.())
        return (
          <div
            class="dev-sidebar-split"
            data-split=""
            ref={(element) => {
              release = observe(element)
            }}
          >
            <Show
              when={measured()}
              fallback={
                <Show when={unsized()}>
                  <div class="dev-sidebar-split__section" data-sidebar-section="projects">
                    {props.top}
                  </div>
                </Show>
              }
            >
              <ResizablePanelGroup
                orientation="vertical"
                sizes={sizes()}
                onSizesChange={(next) => {
                  const top = next[0]
                  if (!choosing || top === undefined) return
                  const share = clampSidebarSplit(top)
                  writeSidebarSplit(share)
                  setChosenShare(share)
                }}
              >
                <ResizablePanel minSize={MIN_SHARE} maxSize={MAX_SHARE}>
                  <div
                    class="dev-sidebar-split__section"
                    data-sidebar-section="projects"
                    ref={(element) => {
                      projectsSection = element
                    }}
                  >
                    {/* The projects at their own height, never the panel's, so the split can
                        measure what they need. */}
                    <div class="dev-sidebar-split__content" ref={watchContent}>
                      {props.top}
                    </div>
                  </div>
                </ResizablePanel>
                <ResizableHandle withHandle="rung" label="Resize Projects and Files" />
                <ResizablePanel minSize={1 - MAX_SHARE}>
                  <div
                    class="dev-sidebar-split__section"
                    data-sidebar-section="files"
                    id={props.bottomId}
                    ref={(element) => {
                      filesSection = element
                    }}
                  >
                    {bottom()}
                  </div>
                </ResizablePanel>
              </ResizablePanelGroup>
            </Show>
          </div>
        )
      }}
    </Show>
  )
}
