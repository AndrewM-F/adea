import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@adea-ai/ui/components/ui/resizable'
import { Show, createSignal, onCleanup } from 'solid-js'
import { type JSX } from '@solidjs/web'

/** Where the Projects / Files split is kept, as the top half's share of the sidebar. */
/** v2: v1 could hold the smallest share the group settled on while it had no height. */
export const SIDEBAR_SPLIT_STORAGE_KEY = 'adea.dev-sidebar.split.v2'
export const SIDEBAR_SPLIT_DEFAULT = 0.5
const MIN_SHARE = 0.15
const MAX_SHARE = 0.85

export function clampSidebarSplit(share: number): number {
  if (!Number.isFinite(share)) return SIDEBAR_SPLIT_DEFAULT
  return Math.min(MAX_SHARE, Math.max(MIN_SHARE, share))
}

type SplitStorage = Pick<Storage, 'getItem' | 'setItem'>

function storage(): SplitStorage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

export function readSidebarSplit(from: SplitStorage | undefined = storage()): number {
  try {
    const saved = from?.getItem(SIDEBAR_SPLIT_STORAGE_KEY)
    return saved ? clampSidebarSplit(Number(saved)) : SIDEBAR_SPLIT_DEFAULT
  } catch {
    return SIDEBAR_SPLIT_DEFAULT
  }
}

function writeSidebarSplit(share: number): void {
  try {
    storage()?.setItem(SIDEBAR_SPLIT_STORAGE_KEY, String(Math.round(share * 1000) / 1000))
  } catch {
    // Blocked or full storage: the split holds for this page load.
  }
}

/**
 * The Dev sidebar's two stacked sections: Projects on top, Files / Source control below. The
 * divider drags (or takes the arrow keys) and the split is kept per device. Each section scrolls
 * on its own. Without a bottom section the top fills the sidebar.
 */
export function SidebarSplit(props: {
  top: JSX.Element
  bottom?: JSX.Element
  /** The id of the bottom section. */
  bottomId?: string
}) {
  const initial = readSidebarSplit()
  // The group lays out once the sidebar has a height: mounted while hidden or before its styles
  // load, it measured nothing and squeezed Projects to the smallest share, then kept that.
  const [measured, setMeasured] = createSignal(false)
  // Observed, and it has no height (hidden, or on a page without the app's styles). The split
  // cannot lay out yet, but the sidebar must not sit empty: Projects shows unsplit meanwhile.
  const [unsized, setUnsized] = createSignal(false)
  // Only a drag or an arrow key on the divider is the person's choice; a size the group settles
  // on by itself (a window resize, a section mounting) is never written over it.
  let chosen = false
  const choose = (event: Event) => {
    if ((event.target as Element | null)?.closest('[data-slot="resizable-handle"]')) chosen = true
  }
  // Returns what lets go of the frame. Solid 2 refuses cleanup registered inside a ref callback,
  // so the branch that renders the frame registers it.
  const observe = (element: HTMLDivElement): (() => void) => {
    element.addEventListener('pointerdown', choose)
    element.addEventListener('keydown', choose)
    const unlisten = () => {
      element.removeEventListener('pointerdown', choose)
      element.removeEventListener('keydown', choose)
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
                initialSizes={[initial, 1 - initial]}
                onSizesChange={(sizes) => {
                  const top = sizes[0]
                  if (chosen && top !== undefined) writeSidebarSplit(clampSidebarSplit(top))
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
