import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@adea-ai/ui/components/ui/resizable'
import { Show, type JSX } from 'solid-js'

/** Where the Projects / Files split is kept, as the top half's share of the sidebar. */
export const SIDEBAR_SPLIT_STORAGE_KEY = 'adea.dev-sidebar.split.v1'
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
      {(bottom) => (
        <div class="dev-sidebar-split" data-split="">
          <ResizablePanelGroup
            orientation="vertical"
            initialSizes={[initial, 1 - initial]}
            onSizesChange={(sizes) => {
              const top = sizes[0]
              if (top !== undefined) writeSidebarSplit(clampSidebarSplit(top))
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
        </div>
      )}
    </Show>
  )
}
