import { useRouter } from '@tanstack/solid-router'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Separator } from '@adea-ai/ui/components/ui/separator'
import {
  WorkspaceSwitcher,
  type WorkspaceSwitcherItem,
} from '@adea-ai/ui/components/composites/workspace-switcher'
import { WorkspaceIdentityMark } from '@adea-ai/app-ui/components/workspace-identity-mark'
import type { WorkspaceSummary } from '@adea-ai/types'
import { ArrowLeft, ArrowRight, CircleHelp, Search, Settings } from '@lucide/solid'
import type { JSX } from '@solidjs/web'
import { createMemo, createSignal, For, Match, onCleanup, onSettled, Show, Switch } from 'solid-js'
import { topBarPreferences } from '@adea-ai/workspace-ui/top-bar-preferences'
import {
  WorkspaceBreadcrumbs,
  type WorkspaceBreadcrumb,
} from '@adea-ai/workspace-ui/workspace-breadcrumbs'
import { workspaceHistoryPosition } from '../lib/workspace-history'
import { WorkspaceAppearanceControl } from './workspace-appearance-control'

const HISTORY_KEY = 'adea:workspace-history-maximum:v1'

function revealFocusedViewAction(event: FocusEvent) {
  if (event.target instanceof HTMLElement) {
    event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
}

/**
 * Adea's controls in the framework shell's top bar: history and the workspace switcher in
 * the leading half, the active view's actions and title after the divider, and the
 * workspace-wide actions at the trailing edge. The shell owns the bar and the sidebar toggle.
 */
/**
 * The switcher's rows. Each mark is a function the switcher calls where it draws
 * it, under that placement's owner. A built mark (JSX in the object) was made on
 * every read of the list, including reads from event handlers with no owner,
 * and those marks were never disposed: about four per workspace switch, each
 * kept alive by the theme it follows.
 */
export function workspaceSwitcherItems(
  workspaces: readonly WorkspaceSummary[]
): WorkspaceSwitcherItem[] {
  return workspaces.map((workspace) => ({
    id: workspace.id,
    name: workspace.name,
    // The server pins the personal root first, so it never offers to move it.
    fixed: workspace.isPersonal,
    mark: () => (
      <WorkspaceIdentityMark
        accent={workspace.accent}
        logo={workspace.logo}
        name={workspace.name}
        size="xs"
      />
    ),
  }))
}

export function workspaceTopBarSlots(props: {
  /** The member's workspaces, in their own order, for the switcher beside the sidebar toggle. */
  workspaces: readonly WorkspaceSummary[]
  activeWorkspaceId?: string
  onSwitchWorkspace(workspace: WorkspaceSummary): void
  onCreateWorkspace(): void
  /** Saves the member's new order of all their workspaces; rejects when it could not be saved. */
  onReorderWorkspaces(ids: readonly string[]): Promise<void>
  /** Opens Settings on the active workspace's section. */
  onManageWorkspace(): void
  /**
   * The plain title, shown while the active surface supplies no breadcrumbs. Absent for
   * a view that has nothing to add to the workspace switcher beside it.
   */
  title?: string
  /**
   * Workspace › Project › Leaf in the title slot. It replaces the plain title
   * in place: same slot, same truncation, no extra row.
   */
  breadcrumbs?: readonly WorkspaceBreadcrumb[]
  actionsMount(element: HTMLDivElement): void
  /** Dev owns the actions mount: its session tabs ride there in place of a title. */
  showDevActions: boolean
  /** Buttons installed apps add (`topbar.end`), first among the trailing actions. */
  appButtons?: JSX.Element
  /** Workspace-wide actions rendered before the appearance control. */
  resources?: JSX.Element
  /** The notifications bell and its sheet, after the appearance control. */
  notifications?: JSX.Element
  /** Optional quick actions the user can add to the top bar from Settings › Appearance › Top bar. */
  onSearch?: () => void
  onOpenSettings?: () => void
  onOpenHelp?: () => void
  /**
   * Mount for the active view's title-slot control: the source-control view
   * portals its pull-request search here in place of the plain title. Rendered
   * only while `showTitleControls` is set, which also suppresses the plain title
   * and breadcrumbs for that view.
   */
  titleMount?(element: HTMLDivElement): void
  /** Whether the active view owns the title slot with its own control. */
  showTitleControls?: boolean
  /**
   * Mount for the active view's right-sidebar toggle: the bar's trailing icon,
   * separated from the workspace actions by a divider.
   */
  sidebarMount(element: HTMLDivElement): void
  /**
   * Whether the active view mounts a right-sidebar control into the trailing
   * slot. Views without one leave the slot out, divider included.
   */
  showSidebarDivider: boolean
}) {
  const router = useRouter()
  const switcherWorkspaces = createMemo(() => workspaceSwitcherItems(props.workspaces))
  const initialPosition = workspaceHistoryPosition(undefined, 'REPLACE', 0)
  const [position, setPosition] = createSignal(initialPosition)
  // The frontier the next record builds on. Kept beside the signal because a signal read
  // lags its write until the next flush, and two history events can land in one tick.
  let recorded = initialPosition
  let actionsElement: HTMLDivElement | undefined
  onCleanup(() => {
    actionsElement?.removeEventListener('focusin', revealFocusedViewAction)
  })

  onSettled(() => {
    let restored: number | undefined
    try {
      // Reload keeps this tab's branch. Fresh or external/BFCache arrivals
      // cannot prove it still exists, so they deliberately collapse it.
      const arrival = performance.getEntriesByType('navigation')[0] as
        | PerformanceNavigationTiming
        | undefined
      const raw = window.sessionStorage.getItem(HISTORY_KEY)
      const value = raw === null ? NaN : Number(raw)
      if (arrival?.type === 'reload' && Number.isSafeInteger(value) && value >= 0) restored = value
    } catch {
      // Storage and timing are optional; navigation itself remains available.
    }
    // Captures the component's recorded history position (also read in the
    // default parameter, which the scoping rule does not count).
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const record = (action: string, index: unknown, maximum = recorded.maximum) => {
      const next = workspaceHistoryPosition(maximum, action, index)
      recorded = next
      setPosition(next)
      try {
        if (next.maximum === undefined) window.sessionStorage.removeItem(HISTORY_KEY)
        else window.sessionStorage.setItem(HISTORY_KEY, String(next.maximum))
      } catch {
        // Keep the in-memory frontier when storage is denied.
      }
    }
    record('REPLACE', router.history.location.state.__TSR_index, restored)
    const unsubscribe = router.history.subscribe(({ action, location }) => {
      record(action.type, location.state.__TSR_index)
    })
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        const next = workspaceHistoryPosition(
          undefined,
          'REPLACE',
          router.history.location.state.__TSR_index
        )
        record('REPLACE', router.history.location.state.__TSR_index, next.maximum)
      }
    }
    window.addEventListener('pageshow', onPageShow)
    return () => {
      unsubscribe()
      window.removeEventListener('pageshow', onPageShow)
    }
  })

  const preferences = topBarPreferences
  const showsAppearanceButton = () => preferences().actions.includes('appearance')

  return {
    navigation: (
      <Show when={preferences().showNavigation}>
        <ActionButton
          variant="ghost"
          size="icon-sm"
          tooltip="Back"
          tooltipIcon={<ArrowLeft aria-hidden="true" />}
          aria-label="Back"
          disabled={!position().canGoBack}
          onClick={() => router.history.back()}
        >
          <ArrowLeft aria-hidden="true" />
        </ActionButton>
        <ActionButton
          variant="ghost"
          size="icon-sm"
          tooltip="Forward"
          tooltipIcon={<ArrowRight aria-hidden="true" />}
          aria-label="Forward"
          disabled={!position().canGoForward}
          onClick={() => router.history.forward()}
        >
          <ArrowRight aria-hidden="true" />
        </ActionButton>
      </Show>
    ),
    // Switching only changes what the window shows: it never restarts durable agents,
    // moves records or discards work (the host funnels it through the same helper
    // `?workspace=` links use).
    workspace: (
      <WorkspaceSwitcher
        value={props.activeWorkspaceId}
        workspaces={switcherWorkspaces()}
        onValueChange={(id) => {
          const workspace = props.workspaces.find((candidate) => candidate.id === id)
          if (workspace) props.onSwitchWorkspace(workspace)
        }}
        onCreate={props.onCreateWorkspace}
        onReorder={props.onReorderWorkspaces}
        onManage={props.onManageWorkspace}
        label="Workspaces"
      />
    ),
    // The view's own controls lead the content half: Dev portals its session tabs here,
    // then the title, breadcrumbs or the view's title-slot control.
    title: (
      <div
        class="workspace-topbar__content"
        data-dev-actions={props.showDevActions ? '' : undefined}
      >
        <div
          class="workspace-topbar__view-actions"
          // Portal events follow their logical owner for delegated handlers.
          // Listen natively at the physical mount so focused pane actions scroll too.
          ref={(element) => {
            actionsElement = element
            props.actionsMount(element)
            element.addEventListener('focusin', revealFocusedViewAction)
          }}
        />
        <div class="workspace-topbar__title" data-topbar-title="">
          <Show
            when={props.showTitleControls}
            fallback={
              <Show when={props.breadcrumbs?.length} fallback={props.title}>
                <WorkspaceBreadcrumbs crumbs={props.breadcrumbs ?? []} />
              </Show>
            }
          >
            <div class="workspace-topbar__title-mount" ref={props.titleMount} />
          </Show>
        </div>
      </div>
    ),
    actions: (
      <>
        {props.appButtons}
        <For each={preferences().actions}>
          {(action) => (
            <Switch>
              <Match when={action === 'resources'}>{props.resources}</Match>
              <Match when={action === 'appearance'}>
                <WorkspaceAppearanceControl />
              </Match>
              <Match when={action === 'notifications'}>{props.notifications}</Match>
              <Match when={action === 'search' && props.onSearch}>
                <ActionButton
                  variant="ghost"
                  size="icon-sm"
                  tooltip="Search workspace"
                  tooltipIcon={<Search aria-hidden="true" />}
                  aria-label="Search workspace"
                  onClick={() => props.onSearch?.()}
                >
                  <Search aria-hidden="true" />
                </ActionButton>
              </Match>
              <Match when={action === 'settings' && props.onOpenSettings}>
                <ActionButton
                  variant="ghost"
                  size="icon-sm"
                  tooltip="Open settings"
                  tooltipIcon={<Settings aria-hidden="true" />}
                  aria-label="Settings"
                  onClick={() => props.onOpenSettings?.()}
                >
                  <Settings aria-hidden="true" />
                </ActionButton>
              </Match>
              <Match when={action === 'help' && props.onOpenHelp}>
                <ActionButton
                  variant="ghost"
                  size="icon-sm"
                  tooltip="Open help"
                  tooltipIcon={<CircleHelp aria-hidden="true" />}
                  aria-label="Help"
                  onClick={() => props.onOpenHelp?.()}
                >
                  <CircleHelp aria-hidden="true" />
                </ActionButton>
              </Match>
            </Switch>
          )}
        </For>
        <Show when={!showsAppearanceButton()}>
          <WorkspaceAppearanceControl showButton={false} />
        </Show>
        {/* The trailing slot mirrors the leading one: divider first, then the active
            view's right-sidebar toggle (Dev portals its utility-pane control). Views
            without a right pane render no slot at all, so exactly one control speaks
            for each side on every view. */}
        <Show when={props.showSidebarDivider}>
          <div class="workspace-topbar__sidebar">
            <Separator orientation="vertical" data-topbar-sidebar-divider="" />
            <div class="workspace-topbar__sidebar-mount" ref={props.sidebarMount} />
          </div>
        </Show>
      </>
    ),
  }
}
