import type { WorkspaceSummary } from '@adea-ai/types'
import { ariaKeyshortcuts, matchShortcut } from '@adea-ai/dev-view/shortcuts'
import { shortcutAria, shortcutTooltip } from '@adea-ai/dev-view/shortcut-tooltip'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Separator } from '@adea-ai/ui/components/ui/separator'
import { SideRailItem, SideRailSection } from '@adea-ai/ui/components/layout/side-rail'
import { DotBadge } from '@adea-ai/ui/components/ui/badge'
import { Home, LayoutGrid, Map, Plug } from '@lucide/solid'
import { createSignal, For, Show } from 'solid-js'
import { Dynamic, type JSX } from '@solidjs/web'

import { findWorkspaceApp, type WorkspaceAppId } from './workspace-apps'

/** Icons and labels come from each app's definition (built-in in `packages/apps`, or installed). */
const viewIcon = (view: string) => {
  const app = findWorkspaceApp(view)
  return (app?.railIcon ?? app?.icon) as typeof Home | undefined
}
const viewLabel = (view: string) => findWorkspaceApp(view)?.railLabel ?? view

/**
 * The rail reorder contract: pointer drag-and-drop plus Alt+Arrow keyboard
 * moves. Both handlers return the live-region announcement so the rail keeps
 * a single owner of rail preferences (the host) and only owns the a11y
 * surface. The host funnels both through the same preference record, so a
 * pointer reorder and a keyboard reorder produce byte-identical orders.
 */
export type RailReorderHandlers = {
  /** Pointer drop: place `id` directly before or after `targetId`. */
  onDrop(id: WorkspaceAppId, targetId: WorkspaceAppId, position: 'after' | 'before'): string
  /** Keyboard move (Alt+Arrow) of one view by one slot. */
  onMove(id: WorkspaceAppId, direction: 'down' | 'up'): string
}

/**
 * The keyboard reorder contract, documented to assistive technology through
 * the row's description.
 */
export const RAIL_REORDER_HINT = 'Press Alt with Arrow Up or Arrow Down to move this view.'

/** The reorder hint for the keys the person has (Settings › Keyboard shortcuts). */
function railReorderHint(): string | undefined {
  const up = ariaKeyshortcuts('focus.rail-move-up')
  const down = ariaKeyshortcuts('focus.rail-move-down')
  if (!up || !down) return undefined
  if (up === 'Alt+ArrowUp' && down === 'Alt+ArrowDown') return RAIL_REORDER_HINT
  return `Press ${up} or ${down} to move this view.`
}

/**
 * The Go to rail view chord for the row at `position` (1 is the first row, Home when the rail has
 * it), drawn in the row's hover tip. Nothing past the ninth row or while the chord is off.
 */
function railGoShortcut(position: number): { shortcut?: string; keyshortcuts?: string } {
  if (position < 1 || position > 9) return {}
  const keys = shortcutTooltip(`app.rail-${position}`)
  return keys
    ? { shortcut: keys.join(' '), keyshortcuts: shortcutAria(`app.rail-${position}`) }
    : {}
}

/** Alt+Arrow moves the focused rail view; every other chord keeps its default. */
function railReorderKeyDown(
  event: KeyboardEvent,
  rowId: string,
  move: (direction: 'down' | 'up') => void
): void {
  const direction = matchShortcut(event, 'focus.rail-move-up')
    ? 'up'
    : matchShortcut(event, 'focus.rail-move-down')
      ? 'down'
      : undefined
  if (!direction) return
  event.preventDefault()
  event.stopPropagation()
  move(direction)
  // A reorder re-renders the section; put focus back on the moved row.
  requestAnimationFrame(() => {
    document.querySelector<HTMLElement>(`[data-row-id="${rowId}"]`)?.focus()
  })
}

/**
 * Adea's sections of the framework shell's rail: the reorderable workspace views and the
 * App Library, plus the rail footer (Plugins and the account menu). The shell owns the rail
 * itself, its product mark and the search entry.
 */
export function globalWorkspaceRailSlots(props: {
  /**
   * The account menu at the foot of the rail: the framework's shared account menu
   * and the application dialogs it opens, composed by the host.
   */
  accountMenu: JSX.Element
  activeWorkspace?: WorkspaceSummary
  /** The visible view entries, already ordered and filtered by rail preferences. */
  views: readonly WorkspaceAppId[]
  /** Views added from the App Library and not opened since: their icons carry a dot. */
  newViews?: readonly string[]
  onOpenPlugins: () => void
  onOpenAppLibrary: () => void
  libraryActive?: boolean
  /** Present when the host offers Home: a fixed first rail item, above the reorderable views. */
  onOpenHome?: () => void
  homeActive?: boolean
  onViewChange: (view: WorkspaceAppId) => void
  /** Fires when the user hovers or focuses a view button — prefetch the target. */
  onViewIntent?: (view: WorkspaceAppId) => void
  /** Fires on hover/focus of a panel's entry point — prefetch its dialog chunk. */
  onPanelIntent?: (panel: 'plugins') => void
  /** Present when the host persists rail order changes: drag and Alt+Arrow reorder. */
  reorder?: RailReorderHandlers
  view: WorkspaceAppId
}) {
  // Drag state lives only for the drop indicator; the drop itself reports the
  // pointer side of the target row (upper half before, lower half after).
  const [draggingId, setDraggingId] = createSignal<WorkspaceAppId>()
  const [dropTargetId, setDropTargetId] = createSignal<WorkspaceAppId>()
  const [dropPosition, setDropPosition] = createSignal<'after' | 'before'>()
  const [announcement, setAnnouncement] = createSignal('')
  const reorderable = () => Boolean(props.reorder) && props.views.length > 1
  // Getters, so each slot is built where the shell reads it, inside its rail. Built here, in the
  // caller's component, the rows were created before the rail's provider existed: every
  // SideRailItem took itself for an expanded row and never opened its hover tip.
  return {
    get footer() {
      return (
        <>
          <div
            class="global-rail__intent"
            onPointerEnter={() => props.onPanelIntent?.('plugins')}
            onFocusIn={() => props.onPanelIntent?.('plugins')}
          >
            <SideRailItem
              as="button"
              type="button"
              disabled={!props.activeWorkspace}
              label={props.activeWorkspace ? 'Plugins' : 'Plugins (select a workspace first)'}
              aria-label="Plugins"
              aria-description={
                !props.activeWorkspace ? 'Select a workspace to browse plugins.' : undefined
              }
              onClick={props.onOpenPlugins}
            >
              <Plug aria-hidden="true" />
            </SideRailItem>
          </div>
          {props.accountMenu}
          {/* The reorder announcement sits here, outside the scrolling destinations: a modal keeps
            live regions and their containers reachable, and inside the list it left a scroller of
            inert controls in the accessibility tree while a dialog was open. */}
          <p class="sr-only" role="status" aria-live="polite">
            {announcement()}
          </p>
        </>
      )
    },
    get rail() {
      return (
        <>
          {/* The scroll region is a Tab stop of its own (the frame sets it), so the group and its
            name sit on it: a stop without a role read out every row as one string. */}
          <div
            class="global-rail__destinations"
            data-slot="global-rail-destinations"
            role="group"
            aria-label="Workspace views"
          >
            <SideRailSection
              label="Workspace views"
              data-reordering={draggingId() !== undefined ? 'true' : undefined}
            >
              <Show when={props.onOpenHome}>
                {(openHome) => (
                  <SideRailItem
                    as="button"
                    type="button"
                    active={props.homeActive}
                    aria-pressed={props.homeActive ? 'true' : undefined}
                    label="Home"
                    aria-label="Home"
                    shortcut={railGoShortcut(1).shortcut}
                    keyshortcuts={railGoShortcut(1).keyshortcuts}
                    onClick={() => openHome()()}
                  >
                    <Home aria-hidden="true" />
                  </SideRailItem>
                )}
              </Show>
              <For each={props.views}>
                {(view, index) => {
                  const railPosition = () => index() + 1 + (props.onOpenHome ? 1 : 0)
                  const active = () =>
                    !props.libraryActive && !props.homeActive && props.view === view
                  const onIntent = () => props.onViewIntent?.(view)
                  const rowId = `rail-view:${view}`
                  const isNew = () => props.newViews?.includes(view) === true
                  return (
                    <div
                      class="global-rail__intent global-rail__slot"
                      data-drop-position={dropTargetId() === view ? dropPosition() : undefined}
                      data-drop-target={dropTargetId() === view ? 'true' : undefined}
                      onPointerEnter={onIntent}
                      onFocusIn={onIntent}
                      onDragOver={(event) => {
                        if (draggingId() === undefined || draggingId() === view) return
                        event.preventDefault()
                        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
                        setDropTargetId(view)
                        const rect = event.currentTarget.getBoundingClientRect()
                        setDropPosition(
                          event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
                        )
                      }}
                      onDrop={(event) => {
                        const dragged = draggingId()
                        if (dragged === undefined || dragged === view || !props.reorder) return
                        event.preventDefault()
                        const rect = event.currentTarget.getBoundingClientRect()
                        const position =
                          event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
                        setAnnouncement(props.reorder.onDrop(dragged, view, position))
                        setDraggingId(undefined)
                        setDropTargetId(undefined)
                        setDropPosition(undefined)
                      }}
                    >
                      <SideRailItem
                        as="button"
                        type="button"
                        active={active()}
                        aria-pressed={active() ? 'true' : undefined}
                        label={viewLabel(view)}
                        aria-label={viewLabel(view)}
                        shortcut={railGoShortcut(railPosition()).shortcut}
                        keyshortcuts={railGoShortcut(railPosition()).keyshortcuts}
                        aria-description={
                          [isNew() ? 'New' : '', reorderable() ? railReorderHint() : '']
                            .filter(Boolean)
                            .join('. ') || undefined
                        }
                        badge={isNew() ? <DotBadge data-slot="rail-new-dot" /> : undefined}
                        data-new={isNew() ? 'true' : undefined}
                        data-row-id={rowId}
                        draggable={reorderable() ? 'true' : 'false'}
                        onClick={() => props.onViewChange(view)}
                        onKeyDown={(event) =>
                          props.reorder &&
                          railReorderKeyDown(event, rowId, (direction) =>
                            setAnnouncement(props.reorder!.onMove(view, direction))
                          )
                        }
                        onDragStart={(event) => {
                          setDraggingId(view)
                          setDropTargetId(undefined)
                          setDropPosition(undefined)
                          event.dataTransfer?.setData('text/plain', viewLabel(view))
                          if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
                        }}
                        onDragEnd={() => {
                          setDraggingId(undefined)
                          setDropTargetId(undefined)
                          setDropPosition(undefined)
                        }}
                      >
                        <Dynamic component={viewIcon(view) ?? Map} aria-hidden="true" />
                      </SideRailItem>
                    </div>
                  )
                }}
              </For>
            </SideRailSection>
          </div>
          {/* App Library is the gateway to installed apps, not a workspace view;
            the divider keeps the two groups apart like the search separator,
            and stays pinned below the scrolling destinations when the rail fills. */}
          <div class="global-rail__library">
            <Separator class="my-1" />
            <SideRailItem
              as="button"
              type="button"
              active={props.libraryActive}
              aria-pressed={props.libraryActive ? 'true' : undefined}
              label="App Library"
              aria-label="App Library"
              onClick={props.onOpenAppLibrary}
            >
              <LayoutGrid aria-hidden="true" />
            </SideRailItem>
          </div>
        </>
      )
    },
  }
}

/**
 * The product mark at the top of the rail, which opens Home when clicked. It stays out of the tab
 * order and the accessibility tree (the shell marks it decorative): the Home row just below is the
 * keyboard and screen-reader way to the same place. Its tip is the Home row's: the same glyph and
 * the person's chord for it. From @adea-ai/ui 0.173 an ActionButton in the collapsed rail draws
 * the rail's own tip, so the mark explains itself exactly as the rows under it do.
 */
export function RailHomeMark(props: { children: JSX.Element; onOpenHome?: () => void }) {
  return (
    <Show when={props.onOpenHome} fallback={props.children}>
      {(openHome) => (
        // The mark's hover fill spans the rows' column (the rail less its row inset), as wide as
        // every rail button's fill under it, not a square around the mark (Andrew, Dec 17).
        // w-14 is the collapsed rail (--rail-width, 3.5rem); px-2 is the rows' inset.
        <div class="flex w-14 justify-center px-2" data-slot="rail-home-mark-column">
          <ActionButton
            class="w-full"
            type="button"
            variant="ghost"
            tooltip="Home"
            tooltipIcon={<Home aria-hidden="true" />}
            tooltipShortcut={shortcutTooltip('app.rail-1')}
            aria-label="Home"
            tabindex={-1}
            aria-hidden="true"
            data-slot="rail-home-mark"
            size="icon-lg"
            onClick={() => openHome()()}
          >
            {props.children}
          </ActionButton>
        </div>
      )}
    </Show>
  )
}
