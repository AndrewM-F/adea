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
 * a share the person chose on the divider (the fitted share it used by default was never written),
 * so it carries over unchanged now that the default is an even split.
 */
export const SIDEBAR_SPLIT_STORAGE_KEY = 'adea.dev-sidebar.split.v3'
/** The share Projects takes until the person moves the divider: half the sidebar. */
export const SIDEBAR_SPLIT_DEFAULT = 0.5
const MIN_SHARE = 0.15
const MAX_SHARE = 0.85

export function clampSidebarSplit(share: number): number {
  if (!Number.isFinite(share)) return SIDEBAR_SPLIT_DEFAULT
  return Math.min(MAX_SHARE, Math.max(MIN_SHARE, share))
}

type SplitStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function storage(): SplitStorage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

/** The share the person chose by moving the divider, or undefined while they have not. */
export function readSidebarSplit(
  from: Pick<SplitStorage, 'getItem'> | undefined = storage()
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
    if (share === undefined) storage()?.removeItem(SIDEBAR_SPLIT_STORAGE_KEY)
    else storage()?.setItem(SIDEBAR_SPLIT_STORAGE_KEY, String(Math.round(share * 1000) / 1000))
  } catch {
    // Blocked or full storage: the split holds for this page load.
  }
}

const sameSizes = (left: readonly number[], right: readonly number[]) =>
  left.length === right.length && left.every((size, index) => size === right[index])

/**
 * The Dev sidebar's two stacked sections: Projects on top, Files / Source control below, sharing
 * the sidebar evenly and each scrolling on its own. A drag or an arrow key on the divider is kept
 * per device instead, and a double click on it goes back to the even split. Without a bottom
 * section the top fills the sidebar.
 */
export function SidebarSplit(props: {
  top: JSX.Element
  bottom?: JSX.Element
  /** The id of the bottom section. */
  bottomId?: string
}) {
  const [chosenShare, setChosenShare] = createSignal(readSidebarSplit())
  // The group lays out once the sidebar has a height: mounted while hidden or before its styles
  // load, it measured nothing and squeezed Projects to the smallest share, then kept that.
  const [measured, setMeasured] = createSignal(false)
  // Observed, and it has no height (hidden, or on a page without the app's styles). The split
  // cannot lay out yet, but the sidebar must not sit empty: Projects shows unsplit meanwhile.
  const [unsized, setUnsized] = createSignal(false)
  const sizes = createMemo(
    () => {
      const top = chosenShare() ?? SIDEBAR_SPLIT_DEFAULT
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
  // Returns what lets go of the frame. Solid 2 refuses cleanup registered inside a ref callback,
  // so the branch that renders the frame registers it.
  const observe = (element: HTMLDivElement): (() => void) => {
    element.addEventListener('pointerdown', choose)
    element.addEventListener('keydown', choose)
    element.addEventListener('dblclick', reset)
    const unlisten = () => {
      element.removeEventListener('pointerdown', choose)
      element.removeEventListener('keydown', choose)
      element.removeEventListener('dblclick', reset)
    }
    if (typeof ResizeObserver === 'undefined') {
      setMeasured(true)
      return unlisten
    }
    const observer = new ResizeObserver(() => {
      if (element.clientHeight > 0) {
        setMeasured(true)
        observer.disconnect()
      } else setUnsized(true)
    })
    observer.observe(element)
    return () => {
      unlisten()
      observer.disconnect()
    }
  }
  return (
    <Show
      when={props.bottom}
      fallback={
        <div class="dev-sidebar-split">
          <div class="dev-sidebar-split__section" data-sidebar-section="projects">
            {props.top}
          </div>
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
                <ResizablePanel minSize={MIN_SHARE}>
                  <div class="dev-sidebar-split__section" data-sidebar-section="projects">
                    {props.top}
                  </div>
                </ResizablePanel>
                <ResizableHandle withHandle="rung" label="Resize Projects and Files" />
                <ResizablePanel minSize={1 - MAX_SHARE}>
                  <div
                    class="dev-sidebar-split__section"
                    data-sidebar-section="files"
                    id={props.bottomId}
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
