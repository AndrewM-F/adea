import '@adea-ai/app-ui/workspace-nav.css'
import {
  ContextualSidebar,
  type ContextualSidebarProps,
} from '@adea-ai/ui/components/layout/contextual-sidebar'

import {
  createSidebarWidth,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_WIDTH_STEP,
} from './sidebar-width'

export type WorkspaceSidebarProps = Omit<
  ContextualSidebarProps,
  'width' | 'minimum' | 'maximum' | 'step' | 'onWidthChange' | 'onWidthCommit'
> & {
  /**
   * The layout root for a host with no workspace frame around it (a standalone
   * Dev workspace, a test harness); see `sidebarWidthRootFor`.
   */
  fallbackRootSelector?: string
}

/**
 * WorkspaceSidebar.
 *
 * The one contextual sidebar every view uses: Dev's projects, Agent and
 * Virtual's conversations, Source control's accounts. It owns everything
 * about the sidebar that is not the view's content: the stored width shared
 * by all views, the resize handle on its trailing edge (pointer and
 * keyboard), the bounds, and the narrow-window sheet. A view supplies only
 * its label, title and the header, content and footer slots, so a new view
 * cannot ship a sidebar that does not resize or whose handle sits off its
 * edge.
 */
export function WorkspaceSidebar(props: WorkspaceSidebarProps) {
  const sidebarWidth = createSidebarWidth({
    // Read once: the root selector names the host's own markup.
    // oxlint-disable-next-line solid/reactivity
    fallbackRootSelector: props.fallbackRootSelector,
  })
  return (
    <ContextualSidebar
      {...props}
      width={sidebarWidth.width()}
      minimum={SIDEBAR_MIN_WIDTH}
      maximum={SIDEBAR_MAX_WIDTH}
      step={SIDEBAR_WIDTH_STEP}
      resizeLabel={props.resizeLabel ?? 'Resize workspace navigation'}
      onSidebarElement={(element, mobile) => {
        sidebarWidth.onSidebarElement(element, mobile)
        props.onSidebarElement?.(element, mobile)
      }}
      onWidthChange={sidebarWidth.onWidthChange}
      onWidthCommit={sidebarWidth.onWidthCommit}
    />
  )
}
