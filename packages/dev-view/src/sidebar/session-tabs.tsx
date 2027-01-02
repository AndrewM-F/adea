// The horizontal layout's session tabs: the selected project's sessions over the panes, each with
// its status and a close button (a session with activity is archived, one without is deleted),
// and New session at the end. Each session keeps
// its own split panes. A tab is renamed like any tab: double-click it, or Rename in its menu. A
// session with a CLI agent running in one of its terminals shows that agent's mark on its tab.
// A tab shows up to three tiles for its terminal panes, the focused pane's in front, and is named
// for that pane unless the person named the session. A session that needs the person puts a dot
// over the tiles; one at work shows three dots where the close button sits, and the close button
// shows only while the pointer is on the tab. Hovering a tab lists its panes.
// New session is a split button (adea#325): the + starts at once in the inherited execution mode
// and the folder used last; the chevron beside it starts one in another mode, lists "Start in" for a
// project with more than one folder, and opens Execution settings. Each tab leads with its session's
// execution mode, then its harness tiles, then its title: [mode][harness][title].
// Closing a Worktree session's tab ends the session and keeps its worktree: the tab stays, muted,
// and a click starts a new session there. Its close button becomes a trash can, shown at all
// times, that deletes the worktree, and its menu gets Delete worktree. Right-clicking a tab opens its menu and keeps the
// hover card shut until the pointer leaves the tab.
// A sleeping session (adea#394) shows a moon; its menu offers Wake, an idle one's offers Sleep.
// Where the host can make windows (desktop, adea#404), a session's menu offers Open in new window:
// in this layout the tabs are the only place a single session is listed.
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { shortcutAria, shortcutTooltip } from '../shortcut-tooltip'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@adea-ai/ui/components/ui/context-menu'
import {
  EntityIconStack,
  type EntityIconStackItem,
} from '@adea-ai/ui/components/ui/entity-icon-stack'
import { EntityIcon } from '@adea-ai/ui/components/ui/entity-icon'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@adea-ai/ui/components/ui/hover-card'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Tabs, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import type { NavMenuChoice, NavMenuItem, NavMenuItemId } from '@adea-ai/workspace-nav/adapters'
import type { LeafStatus } from '@adea-ai/workspace-nav/model'
import { LeafStatusIcon } from '@adea-ai/workspace-nav/nav-icons'
import { NavMenuItems } from '@adea-ai/workspace-nav/nav-row-menu'
import { AppWindow, Moon, Pencil, Plus, Sun, Trash2, X } from '@lucide/solid'
import { For, Show, createEffect, createSignal, onCleanup } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { ExecutionModeMark, type ExecutionModeDescription } from '../execution-mode'
import { HarnessTile } from '../harness-mark'
import { NewSessionMenu, type NewSessionModeMenu } from './new-session-menu'
import type { CliAgent } from '../terminal/agents'

export type DevSessionTab = Readonly<{
  /** The sidebar leaf the tab stands for. */
  id: string
  label: string
  status: LeafStatus
  /** The person has seen the session's wait (focused one of its panes): no dot over its tiles. */
  needsYouSeen?: boolean
  /** What a session that needs the person waits for, shown on hover over its status. */
  detail?: string
  /** The CLI agent running in one of the session's terminals, when one is. */
  agent?: CliAgent
  /** How the session runs, fixed when it was created; renaming never changes it. */
  execution?: ExecutionModeDescription
  /**
   * The session's terminal panes, the focused one first, as it last showed them. Empty for a
   * session not shown since the app started: its tab then shows its agent's mark, or a terminal.
   */
  panes?: readonly DevSessionTabPane[]
  /**
   * The session was closed and its worktree kept: the tab is muted, a click starts a new session
   * in the worktree, and its trash can deletes the worktree.
   */
  closed?: boolean
  /**
   * The session can be put to sleep now (adea#394): its agent finished in a terminal and can
   * reopen its conversation. Its menu offers Sleep.
   */
  sleepable?: boolean
  /** The agent could sleep but is in a turn: its menu shows Sleep disabled until the turn ends. */
  sleepBusy?: boolean
}>

export type DevSessionTabPane = Readonly<{
  /** The layout leaf. */
  id: string
  /** The pane's name: the one the person gave it, else its agent's, else its shell's. */
  name: string
  agent?: CliAgent
  /** What its app shows, from the app's window title: the file open in Neovim, an agent's task. */
  detail?: string
  /** Where its shell is, as a person reads a path. */
  folder?: string
  /** The machine (and sandbox) the pane runs on, when that is not the folder's own host. */
  where?: string
  /** What it is doing, in words: Running, Idle, Needs you. */
  status: string
}>

export type DevSessionTabsProps = Readonly<{
  /** The selected project; absent before one is picked. */
  projectName?: string
  tabs: readonly DevSessionTab[]
  /** The selected session's tab, when it is one of these. */
  activeId: string | undefined
  onSelect(id: string): void
  /** A hover or focus on a tab: the host may get its session ready to show. */
  onIntent?: (id: string) => void
  /** The tab's menu opened: what its items depend on can be read again while it shows. */
  onMenuOpen?: (id: string) => void
  /**
   * Closes the session: one with activity moves to Settings › Archived sessions, one without is
   * deleted.
   */
  onClose(id: string): void
  /** Deletes a closed tab's worktree (its trash can, Delete worktree in its menu). */
  onDeleteWorktree?: (id: string) => void
  /** Opens the rename dialog for the session; absent where sessions cannot be renamed. */
  onRename?: (id: string) => void
  /** Puts a sleepable session to sleep (its menu's Sleep); absent where sessions cannot sleep. */
  onSleep?: (id: string) => void
  /** Wakes a sleeping session (its menu's Wake). */
  onWake?: (id: string) => void
  /** The group items its session's row offers; none for a tab with no one session. */
  groupItems?: (id: string) => readonly NavMenuItem[]
  /** One of those picked, with its choice's value. */
  onGroupItem?: (id: string, item: NavMenuItemId, choice: string | undefined) => void
  /** Shows the session in a native window of its own; absent where the host cannot (adea#404). */
  onOpenInNewWindow?: (id: string) => void
  /** Absent while no session can start (no runtime, or the project has no repository). */
  onNew?: () => void
  /** The project's folders, the one New session starts in checked; two or more show the picker. */
  startFolders?: readonly NavMenuChoice[]
  /** Starts a session in the folder picked (by its value) and remembers it. */
  onNewIn?: (folderId: string) => void
  /** The execution modes the chevron beside New session offers. */
  modeMenu?: NewSessionModeMenu
}>

/** How long a picked tab shows selected without the host following it. */
const PICK_HOLD_MS = 1500
/** How long the pointer rests on a tab before its hover card (what runs in it) opens. */
const TAB_HOVER_CARD_DELAY_MS = 500

/** The placeholder tab's value: no session is open, the center shows its picker. */
export const DEV_SESSION_PLACEHOLDER_TAB = 'dev-session-placeholder'

export function DevSessionTabs(props: DevSessionTabsProps): JSX.Element {
  // A pick shows on its tab at once: the tab the person chose is drawn selected in this frame, and
  // the switch itself (the panes, the selection record) runs after the browser has painted it, so
  // a session whose panes take a moment to build never makes the click itself feel slow.
  const [picked, setPicked] = createSignal<string>()
  let pickFrame: number | undefined
  let pickTimer: ReturnType<typeof setTimeout> | undefined
  let pickSent = false
  const cancelPick = () => {
    if (pickFrame !== undefined) cancelAnimationFrame(pickFrame)
    if (pickTimer !== undefined) clearTimeout(pickTimer)
    pickFrame = undefined
    pickTimer = undefined
  }
  onCleanup(cancelPick)
  const pick = (id: string) => {
    cancelPick()
    pickSent = false
    setPicked(id)
    pickFrame = requestAnimationFrame(() => {
      pickFrame = undefined
      pickTimer = setTimeout(() => {
        pickTimer = undefined
        pickSent = true
        props.onSelect(id)
        // The host answers with its own selection (below); one that never comes (the pick was
        // refused) gives the tab back to the host's selection after a moment.
        pickTimer = setTimeout(() => {
          pickTimer = undefined
          setPicked(undefined)
        }, PICK_HOLD_MS)
      })
    })
  }
  createEffect(
    () => props.activeId,
    () => {
      // The host's selection moved after the pick reached it: the host's is the one to show now.
      // A pick still waiting for its frame stands, and reaches the host next.
      if (pickFrame !== undefined || (pickTimer !== undefined && !pickSent)) return
      cancelPick()
      setPicked(undefined)
    },
    { defer: true }
  )
  const activeId = () => picked() ?? props.activeId
  // With no session open the strip still shows a tab: the center's placeholder (pick a project or
  // start a terminal), first and selected, so the layout never reads as empty.
  const placeholder = () =>
    activeId() === undefined || !props.tabs.some((tab) => tab.id === activeId())
  const placeholderLabel = () => (props.projectName ? 'New session' : 'Select a project')
  // With more tabs than the strip has room for, the selected one can sit past its edge (a session
  // picked in the sidebar, or restored on load): scroll it into view.
  let strip: HTMLDivElement | undefined
  createEffect(
    () => (placeholder() ? undefined : activeId()),
    (id) => {
      if (id === undefined) return
      const frame = requestAnimationFrame(() =>
        strip
          ?.querySelector('[role="tab"][aria-selected="true"]')
          ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
      )
      return () => cancelAnimationFrame(frame)
    }
  )
  // Closing a session or deleting its worktree takes the control that had focus out of the page
  // (the tab, its X, or the trash can that replaces the X), which left a keyboard at the top of the
  // document. The compute reads where focus is before the strip redraws; if focus fell to the body
  // it goes back to the same tab, else to the one that took its place, else to New session.
  createEffect(
    () => {
      void props.tabs
      const active = strip?.ownerDocument.activeElement
      const wrap =
        active && strip?.contains(active)
          ? active.closest('[data-dev-session-tab-wrap]')
          : undefined
      const wraps = [...(strip?.querySelectorAll('[data-dev-session-tab-wrap]') ?? [])]
      return { index: wrap ? wraps.indexOf(wrap) : -1, tab: wrap }
    },
    ({ index, tab }) => {
      if (index < 0) return
      requestAnimationFrame(() => {
        const active = strip?.ownerDocument.activeElement
        if (!strip?.isConnected || (active && active !== strip.ownerDocument.body)) return
        const triggers = [...strip.querySelectorAll<HTMLElement>('[data-dev-session-tab]')]
        const target =
          triggers.find((trigger) => tab?.contains(trigger)) ??
          triggers[Math.min(index, triggers.length - 1)] ??
          strip.querySelector<HTMLElement>('[data-dev-session-tab-new]')
        target?.focus()
      })
    },
    { defer: true }
  )
  return (
    <div
      class="dev-session-tabs"
      data-dev-session-tabs=""
      ref={(element: HTMLDivElement) => (strip = element)}
    >
      <Tabs
        // The arrow keys only move between tabs; Enter or Space opens one. Opening a tab is not free:
        // it starts a session in a kept worktree and wakes a sleeping agent, so passing over it on
        // the way to another tab must not do it.
        activationMode="manual"
        value={placeholder() ? DEV_SESSION_PLACEHOLDER_TAB : activeId()}
        onChange={(value) => {
          if (value !== DEV_SESSION_PLACEHOLDER_TAB && value !== activeId()) pick(value)
        }}
      >
        <TabsList
          appearance="segmented"
          aria-label={props.projectName ? `${props.projectName} sessions` : 'Sessions'}
        >
          <Show when={placeholder()}>
            <TabsTrigger
              appearance="segmented"
              value={DEV_SESSION_PLACEHOLDER_TAB}
              data-dev-session-tab-placeholder=""
            >
              <span data-dev-session-tab-label="">{placeholderLabel()}</span>
            </TabsTrigger>
          </Show>
          {/* Keyed by id: the host builds new tab objects on every session update, and keying by
              object remounted every tab (closing its open menu, flashing the strip) each time. */}
          <For each={props.tabs} keyed={(tab) => tab.id}>
            {(tab) => {
              // A right-click opens the tab's menu and shuts its hover card, which stays shut while
              // the menu is open and until the pointer leaves the tab: the two never show at once.
              const [hoverOpen, setHoverOpen] = createSignal(false)
              const [menuOpen, setMenuOpen] = createSignal(false)
              const [hushed, setHushed] = createSignal(false)
              let leftDuringMenu = false
              const hush = () => {
                setHushed(true)
                setHoverOpen(false)
              }
              // Two sessions of the same agent share a label: their buttons also say which tab.
              const actionName = () => {
                const { id, label } = tab()
                return props.tabs.some((other) => other.id !== id && other.label === label)
                  ? `${label}, tab ${props.tabs.findIndex((other) => other.id === id) + 1}`
                  : label
              }
              const deleteWorktree = () => props.onDeleteWorktree?.(tab().id)
              // The pointer on the tab's close or delete button: that button's own tooltip says
              // what it does, and the tab's hover card stays shut, never laid over it (Andrew,
              // Dec 13). Back on the tab itself, the card opens after the usual rest.
              const [onAction, setOnAction] = createSignal(false)
              let reopen: ReturnType<typeof setTimeout> | undefined
              onCleanup(() => clearTimeout(reopen))
              const enterAction = () => {
                clearTimeout(reopen)
                setOnAction(true)
                setHoverOpen(false)
              }
              const leaveAction = (event: PointerEvent) => {
                setOnAction(false)
                const wrap = (event.currentTarget as Element).closest('[data-dev-session-tab-wrap]')
                const to = event.relatedTarget
                if (!wrap || !(to instanceof Node) || !wrap.contains(to)) return
                clearTimeout(reopen)
                reopen = setTimeout(() => {
                  if (!hushed() && !menuOpen()) setHoverOpen(true)
                }, TAB_HOVER_CARD_DELAY_MS)
              }
              return (
                // The close button sits inside the tab's own highlight and focus ring, the way a
                // browser tab holds its X: the trigger keeps room at its end and the button is laid
                // over that room (dev-view.css), since a button cannot nest inside the trigger.
                <HoverCard
                  openDelay={TAB_HOVER_CARD_DELAY_MS}
                  open={hoverOpen() && !hushed() && !menuOpen() && !onAction()}
                  onOpenChange={(open) =>
                    setHoverOpen(open && !hushed() && !menuOpen() && !onAction())
                  }
                >
                  <HoverCardTrigger
                    as="span"
                    tabindex={-1}
                    data-dev-session-tab-wrap=""
                    data-working={tab().status === 'running' && !tab().closed ? '' : undefined}
                    data-dev-session-tab-closed={tab().closed ? '' : undefined}
                    onContextMenu={hush}
                    onPointerLeave={() => {
                      clearTimeout(reopen)
                      if (menuOpen()) leftDuringMenu = true
                      else setHushed(false)
                    }}
                  >
                    <ContextMenu
                      onOpenChange={(open) => {
                        setMenuOpen(open)
                        if (open) {
                          leftDuringMenu = false
                          hush()
                          props.onMenuOpen?.(tab().id)
                        } else if (leftDuringMenu) setHushed(false)
                      }}
                    >
                      <ContextMenuTrigger class="contents">
                        <TabsTrigger
                          appearance="segmented"
                          value={tab().id}
                          data-dev-session-tab={tab().id}
                          onDblClick={() => props.onRename?.(tab().id)}
                          onPointerEnter={() => props.onIntent?.(tab().id)}
                          onFocus={() => props.onIntent?.(tab().id)}
                        >
                          <Show when={tab().execution}>
                            {(execution) => (
                              <ExecutionModeMark {...execution()} open={activeId() === tab().id} />
                            )}
                          </Show>
                          <EntityIconStack
                            items={tiles(tab())}
                            dot={
                              tab().status === 'needs_you' && !tab().needsYouSeen && !tab().closed
                            }
                            data-dev-session-tab-agent={tab().agent?.id}
                          />
                          <Show when={tab().status === 'in_review' && !tab().closed}>
                            <LeafStatusIcon status="in_review" class="size-3.5" />
                          </Show>
                          <Show when={tab().status === 'sleeping' && !tab().closed}>
                            <LeafStatusIcon status="sleeping" class="size-3.5" />
                          </Show>
                          <span data-dev-session-tab-label="">{tab().label}</span>
                          <Show when={tab().closed}>
                            <span class="sr-only">Worktree kept</span>
                          </Show>
                          <Show when={tab().status === 'running' && !tab().closed}>
                            <span class="sr-only">Running</span>
                          </Show>
                          <Show when={tab().status === 'needs_you' && !tab().closed}>
                            <span class="sr-only">
                              {tab().detail ? `Needs you: ${tab().detail}` : 'Needs you'}
                            </span>
                          </Show>
                        </TabsTrigger>
                      </ContextMenuTrigger>
                      {/* Drawn under the body, not inside the tab: a menu panel laid out in the tab's
                          own box (a webview without the top layer, or a frame before it is shown)
                          stretched the tab to the panel's width while the hover card was closing. */}
                      <ContextMenuContent container={document.body}>
                        <Show when={props.onRename}>
                          {(rename) => (
                            <ContextMenuItem onSelect={() => rename()(tab().id)}>
                              <Pencil aria-hidden="true" />
                              Rename
                            </ContextMenuItem>
                          )}
                        </Show>
                        <Show when={tab().sleepable && !tab().closed && props.onSleep}>
                          {(sleep) => (
                            <ContextMenuItem
                              data-dev-session-tab-sleep-item=""
                              onSelect={() => sleep()(tab().id)}
                            >
                              <Moon aria-hidden="true" />
                              Sleep
                            </ContextMenuItem>
                          )}
                        </Show>
                        <Show when={tab().sleepBusy && !tab().closed && props.onSleep}>
                          <ContextMenuItem
                            data-dev-session-tab-sleep-item=""
                            disabled
                            title="Agent is busy"
                          >
                            <Moon aria-hidden="true" />
                            Sleep
                          </ContextMenuItem>
                        </Show>
                        <Show when={tab().status === 'sleeping' && !tab().closed && props.onWake}>
                          {(wake) => (
                            <ContextMenuItem
                              data-dev-session-tab-wake-item=""
                              onSelect={() => wake()(tab().id)}
                            >
                              <Sun aria-hidden="true" />
                              Wake
                            </ContextMenuItem>
                          )}
                        </Show>
                        <NavMenuItems
                          items={props.groupItems?.(tab().id) ?? []}
                          onSelect={(item, choice) => props.onGroupItem?.(tab().id, item, choice)}
                          Item={ContextMenuItem}
                          Separator={ContextMenuSeparator}
                          Sub={ContextMenuSub}
                          SubTrigger={ContextMenuSubTrigger}
                          SubContent={ContextMenuSubContent}
                        />
                        <Show when={!tab().closed && props.onOpenInNewWindow}>
                          {(open) => (
                            <ContextMenuItem
                              data-dev-session-tab-new-window-item=""
                              onSelect={() => open()(tab().id)}
                            >
                              <AppWindow aria-hidden="true" />
                              Open in new window
                            </ContextMenuItem>
                          )}
                        </Show>
                        <Show
                          when={tab().closed && props.onDeleteWorktree}
                          fallback={
                            <ContextMenuItem onSelect={() => props.onClose(tab().id)}>
                              <X aria-hidden="true" />
                              Close
                            </ContextMenuItem>
                          }
                        >
                          <ContextMenuItem
                            variant="destructive"
                            data-dev-session-tab-delete-worktree-item=""
                            onSelect={deleteWorktree}
                          >
                            <Trash2 aria-hidden="true" />
                            Delete worktree
                          </ContextMenuItem>
                        </Show>
                      </ContextMenuContent>
                    </ContextMenu>
                    <Show when={tab().status === 'running' && !tab().closed}>
                      <span data-dev-session-tab-working="">
                        <Spinner variant="dots" size="inline" label={false} />
                      </span>
                    </Show>
                    <Show
                      when={tab().closed && props.onDeleteWorktree}
                      fallback={
                        <ActionButton
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          tooltip="Close session"
                          tooltipShortcut={shortcutTooltip('dev.close-session')}
                          aria-label={`Close ${actionName()}`}
                          data-dev-session-tab-close={tab().id}
                          onPointerEnter={enterAction}
                          onPointerLeave={leaveAction}
                          onClick={() => props.onClose(tab().id)}
                        >
                          <X aria-hidden="true" />
                        </ActionButton>
                      }
                    >
                      <ActionButton
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        tooltip="Delete worktree"
                        aria-label={`Delete ${actionName()}`}
                        data-dev-session-tab-close={tab().id}
                        data-dev-session-tab-delete-worktree={tab().id}
                        onPointerEnter={enterAction}
                        onPointerLeave={leaveAction}
                        onClick={deleteWorktree}
                      >
                        <Trash2 aria-hidden="true" />
                      </ActionButton>
                    </Show>
                  </HoverCardTrigger>
                  <HoverCardContent placement="bottom-start" class="w-72">
                    <SessionTabPanes tab={tab()} />
                  </HoverCardContent>
                </HoverCard>
              )
            }}
          </For>
        </TabsList>
      </Tabs>
      <Show when={props.onNew}>
        {(onNew) => (
          <span class="inline-flex shrink-0 items-center" data-dev-session-tab-new-group="">
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-sm"
              tooltip="New tab"
              tooltipShortcut={shortcutTooltip('dev.new-terminal')}
              aria-keyshortcuts={shortcutAria('dev.new-terminal')}
              aria-label={props.projectName ? `New session in ${props.projectName}` : 'New session'}
              data-dev-session-tab-new=""
              onClick={() => onNew()()}
            >
              <Plus aria-hidden="true" />
            </ActionButton>
            <Show when={props.modeMenu || (props.onNewIn && (props.startFolders?.length ?? 0) > 1)}>
              <NewSessionMenu
                narrow
                modes={props.modeMenu}
                folders={props.onNewIn ? props.startFolders : undefined}
                onPickFolder={props.onNewIn}
              />
            </Show>
          </span>
        )}
      </Show>
    </div>
  )
}

/** The tab's hover card: its name, then each pane with its folder and what it is doing. */
function SessionTabPanes(props: { tab: DevSessionTab }): JSX.Element {
  return (
    <div class="flex flex-col gap-2" data-dev-session-tab-panes="">
      <p class="truncate text-sm font-medium">{props.tab.label}</p>
      <Show
        when={(props.tab.panes?.length ?? 0) > 0}
        fallback={<p class="text-xs text-muted-foreground">{leafStatusText(props.tab)}</p>}
      >
        <ul class="flex flex-col gap-2">
          <For each={props.tab.panes ?? []} keyed={(pane) => pane.id}>
            {(pane) => (
              <li class="flex min-w-0 items-start gap-2" data-dev-session-tab-pane={pane().id}>
                <EntityIcon name={pane().name} size="xs" icon={paneTile(pane().agent)} />
                <span class="flex min-w-0 flex-1 flex-col">
                  <span class="truncate text-sm">{pane().name}</span>
                  <Show when={pane().detail}>
                    {(detail) => (
                      <span class="truncate text-xs" data-dev-session-tab-pane-detail="">
                        {detail()}
                      </span>
                    )}
                  </Show>
                  <Show when={pane().folder}>
                    {(folder) => (
                      <span class="truncate text-xs text-muted-foreground">{folder()}</span>
                    )}
                  </Show>
                  <Show when={pane().where}>
                    {(where) => (
                      <span class="truncate text-xs text-muted-foreground">{where()}</span>
                    )}
                  </Show>
                </span>
                <span class="shrink-0 text-xs text-muted-foreground">{pane().status}</span>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  )
}

function leafStatusText(tab: DevSessionTab): string {
  if (tab.closed) return 'Worktree kept. Click to start a session.'
  if (tab.status === 'needs_you') return tab.detail ? `Needs you: ${tab.detail}` : 'Needs you'
  if (tab.status === 'running') return 'Running'
  if (tab.status === 'in_review') return 'In review'
  if (tab.status === 'sleeping') return 'Sleeping. Open it to wake its agent.'
  return 'Idle'
}

/** A pane's full-colour tile on its tab: its agent's app icon, else a terminal's. */
function paneTile(agent: CliAgent | undefined): JSX.Element {
  return <HarnessTile {...(agent ? { harnessId: agent.id, name: agent.name } : {})} />
}

/** The tab's tiles: one per pane, front first; a session not shown yet gets one for its agent. */
function tiles(tab: DevSessionTab): EntityIconStackItem[] {
  const panes = tab.panes ?? []
  if (panes.length > 0)
    return panes.map((pane) => ({
      id: pane.id,
      name: pane.name,
      icon: paneTile(pane.agent),
    }))
  return [
    {
      id: 'session',
      name: tab.agent?.name ?? 'Terminal',
      icon: paneTile(tab.agent),
    },
  ]
}
