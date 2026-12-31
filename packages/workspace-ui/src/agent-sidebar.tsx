import { OCTY_FACE_SRC } from '@adea-ai/app-ui/lib/octy'
import type {
  AgentSummary,
  ChannelReadStateSummary,
  ChannelSummary,
  WorkspaceSummary,
} from '@adea-ai/types'
import type { RoamSessionRow } from '@adea-ai/types/roam/sessions'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { DotBadge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@adea-ai/ui/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { Kbd, KbdGroup } from '@adea-ai/ui/components/ui/kbd'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { toast } from '@adea-ai/ui/components/ui/toast'
import {
  SidebarNavButton,
  SidebarNavItem,
  SidebarNavLabel,
  SidebarNavRow,
  SidebarNavSection,
} from '@adea-ai/ui/components/layout/sidebar-nav'
import {
  Bot,
  Check,
  ChevronDown,
  Ellipsis,
  FolderSync,
  MessageCircle,
  Plus,
  Users,
  X,
} from '@lucide/solid'
import {
  createEffect,
  createMemo,
  createProjection,
  createRenderEffect,
  createSignal,
  For,
  Loading,
  onCleanup,
  onSettled,
  Show,
  children as resolveChildren,
  type Accessor,
  untrack,
} from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { type JSX } from '@solidjs/web'
import { MenuSearch } from '@adea-ai/ui/components/ui/menu-search'
import { createMediaQuery } from '@adea-ai/app-framework/app-utilities'
import { type ContextualSidebarRenderContext } from '@adea-ai/ui/components/layout/contextual-sidebar'
import { useWorkspaceState, wideViewportAtLoad } from '@adea-ai/state'
import { WorkspaceSidebar } from '@adea-ai/workspace-nav/workspace-sidebar'

import type { NavMenuItem, NavMenuItemId } from '@adea-ai/workspace-nav/adapters'
import { NavMenuItems } from '@adea-ai/workspace-nav/nav-row-menu'
import { createRowActions, RowActionPlaceholder } from '@adea-ai/workspace-nav/row-actions'
import { AgentAvatarMark, agentAvatarSrc } from './agent-avatars'
import { reconcileSidebarReadState } from './agent-sidebar-model'
import { keyedRows } from './keyed-rows'
import { newConversationAgents } from './new-conversation-model'
import { canonicalNotificationHref } from './notifications'
import { staticIcon } from './static-icon'
import { keepFocus } from './roam/keep-place'
import type { RoamHost, RoamOpened } from './roam/session-host'
import {
  createRoamRows,
  roamRowStatus,
  roamSessionMenu,
  type RoamRowAction,
} from './roam/session-rows'
import { shortcutAria, shortcutTooltip } from '@adea-ai/dev-view/shortcut-tooltip'
import { SidebarToggleButton } from './sidebar-toggle-button'
import { useViewActive } from './view-active'
import type { WorkspaceBreadcrumb } from './workspace-breadcrumbs'
import {
  agentViewConversations,
  conversationDisplayLabel,
  DEFAULT_DIRECT_TITLE,
  listedConversations,
  projectReadState,
  type ListedConversation,
  type ReadStateProjection,
  type WorkspaceNavigation,
} from './workspace-model'

const optionsIcon = staticIcon(Ellipsis)
const deleteIcon = staticIcon(X)
const groupIcon = staticIcon(Users)

const RoamRowActionRunner = lazy(() =>
  import('./roam/session-row-menu').then((module) => ({ default: module.RoamRowActionRunner }))
)
const RoamArchiveAction = lazy(() =>
  import('./roam/archive-action').then((module) => ({ default: module.RoamArchiveAction }))
)

type RoamConversations = Readonly<{
  host: RoamHost
  onOpen: (opened: RoamOpened) => void
  /** When the default creates a workspace conversation, keep the option to start one locally. */
  offerLocalStart: boolean
}>

// The dialogs stay in their own dynamically imported module. A static import
// here pulled `create-workspace-dialogs` (and the dialog primitives it shares)
// into the workspace shell chunk, which silently defeated the lazy imports in
// `conventional-workspace-shell.tsx`: Rolldown reported the ineffective
// dynamic-import boundary in every build (see docs/decisions/0008).
const RenameConversationDialog = lazy(
  () =>
    import('./create-workspace-dialogs').then((module) => ({
      default: module.RenameConversationDialog,
    })),
  { dismiss: (props) => props.onClose() }
)

/**
 * What the integrated frame hands the sidebar. The sidebar lists only the
 * selected workspace; the frame's top bar owns switching between workspaces.
 */
export type WorkspaceNavHost = Readonly<{
  /**
   * Hand the top bar this sidebar's path (the open conversation) while it is
   * mounted. Returns the unregister call; a later registration wins, so a
   * view swap never clears the crumbs the incoming view just published.
   */
  registerBreadcrumbs?: (crumbs: Accessor<readonly WorkspaceBreadcrumb[]>) => () => void
  /**
   * The web origin a copied conversation link opens on, where this window's own address opens
   * nowhere else (the desktop app).
   */
  linkOrigin?: () => string
}>

/**
 * A conversation's options, in its ⋯ menu and its right-click menu alike, laid out like a Dev view
 * row's menu: each item leads with its icon, and Delete comes last.
 */
const CONVERSATION_MENU: readonly NavMenuItem[] = [
  { id: 'rename', label: 'Rename' },
  { id: 'copy-link', label: 'Copy link' },
  { id: 'mark-unread', label: 'Mark unread' },
  { id: 'delete', label: 'Delete', destructive: true, separatorBefore: true },
]

type ConversationActions = Readonly<{
  onArchive: (channel: ChannelSummary) => void
  onCopyLink: (channel: ChannelSummary) => void
  onMarkUnread: (channel: ChannelSummary) => void
  onRename: (channel: ChannelSummary) => void
}>

/** What a row offers, in its ⋯ menu, its right-click menu and its × button alike. */
type RowMenu = Readonly<{
  items: readonly NavMenuItem[]
  run: (id: NavMenuItemId) => void
}>

/** Runs a conversation menu item on `channel`. */
function runConversationAction(
  id: NavMenuItemId,
  channel: ChannelSummary,
  actions: ConversationActions
): void {
  if (id === 'rename') actions.onRename(channel)
  else if (id === 'copy-link') actions.onCopyLink(channel)
  else if (id === 'mark-unread') actions.onMarkUnread(channel)
  else if (id === 'delete') actions.onArchive(channel)
}

/** The delete button's tooltip: the conversation's title there read as deleting the agent. */
const DELETE_TOOLTIP = 'Delete conversation'

/** A conversation row's real menu and delete button, mounted on first use of the row. */
function ConversationRowControls(props: {
  menu: Accessor<RowMenu>
  deleteLabel: string
  /** A press on the menu's placeholder mounted these controls: open the menu. */
  openMenu: boolean
  /** The menu's open state, shared with the row's right-click in the mobile sheet. */
  menuOpen: boolean
  onMenuOpenChange: (open: boolean) => void
  optionsLabel: string
  portalMount?: HTMLElement
  tooltips: boolean
  touchTarget?: 'comfortable'
}) {
  // Read once: the menu opens as it mounts, never again from this flag.
  onSettled(() => {
    if (untrack(() => props.openMenu)) props.onMenuOpenChange(true)
  })
  return (
    <>
      <DropdownMenu
        open={props.menuOpen}
        onOpenChange={props.onMenuOpenChange}
        // Opens under its button, running right over the conversation: bottom-end ran it left
        // across the row it belongs to.
        placement="bottom-start"
        gutter={4}
      >
        <DropdownMenuTrigger
          as={ActionButton}
          variant="ghost"
          size="icon-xs"
          touchTarget={props.touchTarget}
          tooltip={props.tooltips ? props.optionsLabel : undefined}
          aria-label={props.optionsLabel}
          data-row-action="options"
        >
          <Ellipsis aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          hideArrow
          portalMount={props.portalMount}
          class="max-h-(--available-height) overflow-x-hidden overflow-y-auto"
        >
          <NavMenuItems
            items={props.menu().items}
            onSelect={(id) => props.menu().run(id)}
            Item={DropdownMenuItem}
            Separator={DropdownMenuSeparator}
          />
        </DropdownMenuContent>
      </DropdownMenu>
      <ActionButton
        type="button"
        variant="ghost"
        size="icon-xs"
        touchTarget={props.touchTarget}
        tooltip={props.tooltips ? DELETE_TOOLTIP : undefined}
        aria-label={props.deleteLabel}
        data-row-action="delete"
        onClick={() => props.menu().run('delete')}
      >
        <X aria-hidden="true" />
      </ActionButton>
    </>
  )
}

/** One conversation, whoever it is with: its agent's icon, its name, its mark and its options. */
function ConversationRow(props: {
  /** Nothing to do with it, as for someone who may only follow it: no buttons. */
  menu: Accessor<RowMenu>
  icon: Accessor<JSX.Element>
  /** Who it is with, said to a screen reader where only the icon shows it. */
  agent?: Accessor<string | undefined>
  /** The name on the row. */
  label: Accessor<string>
  /** The name that its buttons say, when that is more than the row's. */
  fullLabel?: Accessor<string>
  onIntent?: () => void
  onSelect: () => void
  /**
   * A right-click on the row: names the row for the list's context menu, or (in the mobile
   * sheet, where that menu would portal outside the focus trap) calls `openRowMenu`.
   */
  onContextMenu?: (event: MouseEvent, openRowMenu: () => void) => void
  selected: Accessor<boolean>
  /** At the row's end while its buttons are away: the unread dot, or what its agent is doing. */
  mark: Accessor<JSX.Element>
  /** Row menus mount inside the mobile sheet so they stay in its a11y tree. */
  portalMount?: HTMLElement
  /**
   * The modal sheet omits row tooltips: a focus tooltip inside the sheet
   * registers a top-most dismissable layer that swallows the next Escape and
   * leaves the navigation stuck open. Accessible names carry the actions.
   */
  tooltips?: boolean
  /** The compact sheet drops the comfortable rung so row labels keep room. */
  touchTarget?: 'comfortable'
}) {
  const fullLabel = () => props.fullLabel?.() ?? props.label()
  const optionsLabel = () => `Conversation options for ${fullLabel()}`
  // The tooltip says what the button does; the accessible name also says which conversation,
  // since a title like "Octy" alone reads as deleting the agent.
  const deleteLabel = () => `Delete conversation ${fullLabel()}`
  const tooltips = () => props.tooltips !== false
  // The menu, tooltips and their poppers mount when the row is first used;
  // until then each action is a look-alike placeholder (see row-actions).
  const actions = createRowActions()
  const [menuOpen, setMenuOpen] = createSignal(false)
  // Made once and handed over as a value: SidebarNavRow reads `actions` twice
  // (to test it and to insert it), and a JSX prop is a getter that would build
  // every control again on each read.
  const controls = (
    <Show
      when={actions.mounted()}
      fallback={
        <>
          <RowActionPlaceholder
            actions={actions}
            action="options"
            menu
            tooltip={tooltips()}
            touchTarget={props.touchTarget}
            aria-label={optionsLabel()}
          >
            {optionsIcon()}
          </RowActionPlaceholder>
          <RowActionPlaceholder
            actions={actions}
            action="delete"
            tooltip={tooltips()}
            touchTarget={props.touchTarget}
            aria-label={deleteLabel()}
            onActivate={() => props.menu().run('delete')}
          >
            {deleteIcon()}
          </RowActionPlaceholder>
        </>
      }
    >
      <ConversationRowControls
        menu={props.menu}
        deleteLabel={deleteLabel()}
        openMenu={actions.takePress('options')}
        menuOpen={menuOpen()}
        onMenuOpenChange={setMenuOpen}
        optionsLabel={optionsLabel()}
        portalMount={props.portalMount}
        tooltips={tooltips()}
        touchTarget={props.touchTarget}
      />
    </Show>
  )
  return (
    <div
      class="conventional-conversation-row"
      onPointerOver={actions.onPointerOver}
      onFocusIn={actions.onFocusIn}
      onContextMenu={(event) =>
        props.onContextMenu?.(event, () => {
          actions.mount()
          setMenuOpen(true)
        })
      }
    >
      <SidebarNavRow actions={props.menu().items.length > 0 ? controls : undefined}>
        <SidebarNavItem
          as="button"
          type="button"
          active={props.selected()}
          trailing={props.mark()}
          data-conventional-nav-item=""
          onClick={() => props.onSelect()}
          onPointerEnter={() => props.onIntent?.()}
          onFocus={() => props.onIntent?.()}
        >
          {props.icon()}
          <SidebarNavLabel>
            <Show when={props.agent?.()}>
              {(agent) => <span class="visually-hidden">{`${agent()} · `}</span>}
            </Show>
            {props.label()}
          </SidebarNavLabel>
        </SidebarNavItem>
      </SidebarNavRow>
    </div>
  )
}

/** Whether two session snapshots show the same row: only the fields its row reads matter. */
function sameRoamSessionRow(previous: RoamSessionRow, next: RoamSessionRow): boolean {
  return (
    previous === next ||
    (previous.id === next.id &&
      previous.name === next.name &&
      previous.status === next.status &&
      previous.role === next.role)
  )
}

/**
 * The sidebar's global quick actions (ADR 0011): Agents, Synced (Agent view) and Mark all read.
 * They sit above the Conversations in Agent and Virtual view.
 */
function GlobalQuickActions(props: {
  /** The page the main pane shows, so its row reads as current like a conversation's does. */
  current?: 'agents' | 'synced'
  hasUnread: boolean
  onMarkAllRead: () => void
  onOpenAgents: () => void
  onOpenSynced?: () => void
}) {
  // Mark all read turns itself off as it is pressed, which would drop the focus it holds.
  let region: HTMLElement | undefined
  createEffect(
    () => props.hasUnread,
    (hasUnread) => {
      const active = document.activeElement
      if (!hasUnread && active?.matches(':disabled') && region?.contains(active))
        region.querySelector('button')?.focus()
    }
  )
  return (
    <div
      ref={(element) => {
        region = element
      }}
      class="conventional-sidebar__quick-actions"
    >
      <SidebarNavItem
        as="button"
        type="button"
        class="w-full"
        active={props.current === 'agents'}
        onClick={() => props.onOpenAgents()}
      >
        <Bot aria-hidden="true" />
        <SidebarNavLabel>Agents</SidebarNavLabel>
      </SidebarNavItem>
      <Show when={props.onOpenSynced}>
        {(openSynced) => (
          <SidebarNavItem
            as="button"
            type="button"
            class="w-full"
            active={props.current === 'synced'}
            onClick={() => openSynced()()}
          >
            <FolderSync aria-hidden="true" />
            <SidebarNavLabel>Synced</SidebarNavLabel>
          </SidebarNavItem>
        )}
      </Show>
      <SidebarNavButton
        type="button"
        aria-keyshortcuts={shortcutAria('agent.mark-all-read')}
        disabled={!props.hasUnread}
        onClick={() => props.onMarkAllRead()}
      >
        <MessageCircle aria-hidden="true" />
        <span class="min-w-0 truncate">Mark all read</span>
        {/* The keys follow Settings › Keyboard shortcuts and go away while the shortcut is off.
    The caps are for the eye: the chord is in `aria-keyshortcuts`. */}
        <Show when={shortcutTooltip('agent.mark-all-read')}>
          {(keys) => (
            <KbdGroup size="compact" class="ml-auto" aria-hidden="true">
              <For each={keys()}>{(key) => <Kbd size="compact">{key}</Kbd>}</For>
            </KbdGroup>
          )}
        </Show>
      </SidebarNavButton>
    </div>
  )
}

/** The title the server gives an Agent's default direct lane (db createDirectAgentChannel). */
/**
 * The chevron beside New conversation: starts one with a chosen Agent, the default (the workspace
 * lead) marked, as New session's chevron starts a session in a chosen execution mode.
 */
function NewConversationMenu(props: {
  agents: readonly AgentSummary[]
  disabled?: boolean
  onStart: (agentId: string) => void
  onStartLocal?: () => void
  portalMount?: HTMLElement
  tooltips?: boolean
  touchTarget?: 'comfortable'
}) {
  return (
    <DropdownMenu placement="bottom-end" gutter={4}>
      <DropdownMenuTrigger
        as={ActionButton}
        type="button"
        variant="ghost"
        size="icon-xs"
        class="w-4"
        touchTarget={props.touchTarget}
        tooltip={
          props.tooltips === false
            ? undefined
            : props.onStartLocal
              ? 'Conversation choices'
              : 'Start with another Agent'
        }
        aria-label={props.onStartLocal ? 'Conversation choices' : 'Start with another Agent'}
        disabled={props.disabled}
        data-new-conversation-menu=""
      >
        <ChevronDown aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent hideArrow portalMount={props.portalMount}>
        <MenuSearch items={props.agents} text={(agent) => agent.name}>
          {(shown) => (
            <DropdownMenuGroup>
              <DropdownMenuLabel>Start with</DropdownMenuLabel>
              <For each={shown()} keyed={(agent) => agent.id}>
                {(agent) => (
                  <DropdownMenuItem
                    data-new-conversation-agent={agent().id}
                    onSelect={() => props.onStart(agent().id)}
                  >
                    <AgentAvatarMark src={agentAvatarSrc(agent())} class="size-4 shrink-0" />
                    <span class="max-w-64 truncate" title={agent().name}>
                      {agent().name}
                    </span>
                    <Show when={agent().id === props.agents[0]?.id}>
                      <span class="shrink-0 ps-2 text-xs text-muted-foreground">Default</span>
                      <Check class="ms-auto size-4 shrink-0" aria-hidden="true" />
                    </Show>
                  </DropdownMenuItem>
                )}
              </For>
            </DropdownMenuGroup>
          )}
        </MenuSearch>
        <Show when={props.onStartLocal}>
          <DropdownMenuGroup>
            <DropdownMenuItem onSelect={() => props.onStartLocal?.()}>
              <AgentAvatarMark src={OCTY_FACE_SRC} class="size-4 shrink-0" />
              Octy on this device
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </Show>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// Made once per row; only its words follow the read state. No numbered badges: the accent dot
// marks unread and the count is announced as words.
function unreadMark(words: Accessor<string | undefined>) {
  return (
    <Show when={words()}>
      {(text) => (
        <span class="conventional-unread-badge">
          <DotBadge />
          <span class="visually-hidden">{text()}</span>
        </span>
      )}
    </Show>
  )
}

/**
 * One Conversations section for workspace and machine-local chats. The plus starts with the
 * workspace lead; its chevron offers other agents and, when different from the default, Octy on
 * this device. The host owns the data and actions.
 */
function ConversationsSection(props: {
  agents: readonly AgentSummary[]
  createDisabled?: boolean
  directChannels: readonly ChannelSummary[]
  groupChannels: readonly ChannelSummary[]
  roamConversations?: RoamConversations
  /** An empty New conversation is open: it is listed first, as the current row, until it is sent. */
  newConversationActive?: boolean
  readState: readonly ChannelReadStateSummary[]
  readStateProjection: ReadStateProjection
  selectedChannelId: string | null
  onArchive: (channel: ChannelSummary) => void
  onCopyLink: (channel: ChannelSummary) => void
  onMarkUnread: (channel: ChannelSummary) => void
  /** Opens a New conversation, with `agentId` chosen, or the default Agent (the lead) without it. */
  onCreateConversation: (agentId?: string) => void
  /** The open New conversation's own row was pressed. */
  onShowNewConversation: () => void
  onIntent?: (channelId: string) => void
  onRename: (channel: ChannelSummary) => void
  onSelect: (channelId: string) => void
  portalMount?: HTMLElement
  tooltips?: boolean
  touchTarget?: 'comfortable'
}) {
  const agentById = createMemo(() => new Map(props.agents.map((agent) => [agent.id, agent])))
  // Who a conversation can start with, the default (the lead) first.
  const startChoices = createMemo(() => newConversationAgents(props.agents))
  // Read once: the parent builds the value where it is read, and a menu's work starts where Solid
  // allows no new computation.
  const roam = createMemo(() => props.roamConversations)
  const localStart = () => roam()?.offerLocalStart === true
  // Octy, the workspace's durable lead, comes first; the other conversations follow by last
  // activity, newest first, and keep the server order where activity ties or is unknown.
  // Virtual view's map reads the same order.
  const ordered = createMemo(() =>
    agentViewConversations(
      { directAgentChannels: props.directChannels, groupChannels: props.groupChannels },
      props.agents,
      props.readState,
      props.readStateProjection.byChannel
    )
  )
  const local = createRoamRows(
    () => roam()?.host,
    (opened) => roam()?.onOpen(opened)
  )
  const [localAction, setLocalAction] = createSignal<RoamRowAction>()
  const rows = keyedRows(
    () =>
      listedConversations(
        ordered(),
        local.rows(),
        props.agents,
        props.readState,
        props.readStateProjection.byChannel
      ),
    (listed) => `${listed.kind}:${listed.id}`,
    (previous, next) =>
      previous.kind === 'channel' && next.kind === 'channel'
        ? previous.channel.version === next.channel.version &&
          previous.channel.updatedAt === next.channel.updatedAt
        : previous.kind === 'local' &&
          next.kind === 'local' &&
          sameRoamSessionRow(previous.session, next.session)
  )
  // What a row's unread mark announces, or nothing. One projection key per channel, so a
  // read-state refresh notifies only the rows whose words changed, not every channel row.
  const unreadLabels = new Map<string, string>()
  const unreadWords = createProjection<Record<string, string>>((draft) => {
    const byChannel = props.readStateProjection.byChannel
    for (const [channelId, state] of byChannel) {
      const count = (state.topLevelUnreadCount ?? 0) + (state.threadUnreadCount ?? 0)
      const word = count ? `${count} unread` : state.manuallyUnread ? 'Marked unread' : undefined
      if (unreadLabels.get(channelId) === word) continue
      if (word) draft[channelId] = word
      else delete draft[channelId]
      if (word) unreadLabels.set(channelId, word)
      else unreadLabels.delete(channelId)
    }
    for (const channelId of unreadLabels.keys()) {
      if (byChannel.has(channelId)) continue
      delete draft[channelId]
      unreadLabels.delete(channelId)
    }
  }, {})
  const unreadLabel = (channelId: string) => unreadWords[channelId] || undefined
  // One entry per selected id, so a selection change re-runs only the two rows it touches.
  const selection = createProjection<Record<string, true>>((draft) => {
    const id = props.selectedChannelId
    for (const key of Object.keys(draft)) if (key !== id) delete draft[key]
    if (id) draft[id] = true
  }, {})
  const isSelected = (channelId: string) => selection[channelId] === true
  /*
   * A right-click opens the conversation's options at the pointer, as a Dev view row does. The
   * row names itself while the event bubbles; the list's one context menu then opens for it.
   * Inside the mobile sheet (`portalMount`) the row's own ⋯ menu opens instead, since the context
   * menu portals to the body, outside the sheet's focus trap.
   */
  let pendingMenu: RowMenu | undefined
  const [shownMenu, setShownMenu] = createSignal<RowMenu>()
  const rowContextMenu = (menu: RowMenu, event: MouseEvent, openRowMenu: () => void) => {
    if (menu.items.length === 0) return
    if (props.portalMount) {
      event.preventDefault()
      openRowMenu()
      return
    }
    pendingMenu = menu
  }
  const channelRow = (channel: Accessor<ChannelSummary>) => {
    // The icon follows the kind, not every refreshed copy of the channel.
    const kind = createMemo(() => channel().kind)
    const agent = () => agentById().get(channel().agentId ?? '')
    // The default lane reads as its Agent. A named topic is called by its title: the icon says
    // whose it is, and so do the words for a screen reader.
    const named = () => kind() === 'direct_agent' && channel().title !== DEFAULT_DIRECT_TITLE
    const fullLabel = () => conversationDisplayLabel(channel(), agentById())
    const unread = createMemo(() => unreadLabel(channel().id))
    const mark = unreadMark(unread)
    const menu = (): RowMenu => {
      const current = channel()
      return {
        items: CONVERSATION_MENU,
        run: (id) => runConversationAction(id, current, props),
      }
    }
    return (
      <ConversationRow
        menu={menu}
        icon={() =>
          kind() === 'direct_agent' ? (
            <AgentAvatarMark src={agentAvatarSrc(agent())} class="size-4 shrink-0" />
          ) : (
            groupIcon()
          )
        }
        agent={() => (named() ? (agent()?.name ?? 'Agent') : undefined)}
        label={() => (named() ? channel().title : fullLabel())}
        fullLabel={fullLabel}
        onIntent={() => props.onIntent?.(channel().id)}
        onSelect={() => props.onSelect(channel().id)}
        onContextMenu={(event, openRowMenu) => rowContextMenu(menu(), event, openRowMenu)}
        selected={() => isSelected(channel().id)}
        mark={() => mark}
        portalMount={props.portalMount}
        tooltips={props.tooltips}
        touchTarget={props.touchTarget}
      />
    )
  }
  const localRow = (session: Accessor<RoamSessionRow>) => {
    const { host } = untrack(() => roam()!)
    const status = createMemo(() =>
      roamRowStatus(session().status, host.needsYou().has(session().id))
    )
    const unread = unreadMark(() =>
      !status() && session().status === 'unread' ? 'Unread' : undefined
    )
    const mark = (
      <Show when={status()} fallback={unread}>
        {(shown) => (
          <span class="conventional-unread-badge">
            <StatusChip compact tone={shown().tone} label={shown().label} />
          </span>
        )}
      </Show>
    )
    const menu = (): RowMenu => {
      const current = session()
      return {
        items: host.roam() ? roamSessionMenu(current.role) : [],
        run: (id) => setLocalAction({ id, session: current }),
      }
    }
    return (
      <ConversationRow
        menu={menu}
        icon={() => <AgentAvatarMark src={OCTY_FACE_SRC} class="size-4 shrink-0" />}
        label={() => session().name}
        onSelect={() => roam()?.onOpen({ kind: 'session', session: session().id })}
        onContextMenu={(event, openRowMenu) => rowContextMenu(menu(), event, openRowMenu)}
        selected={() => local.openId() === session().id}
        mark={() => mark}
        portalMount={props.portalMount}
        tooltips={props.tooltips}
        touchTarget={props.touchTarget}
      />
    )
  }
  const renderRow = (listed: Accessor<ListedConversation>) =>
    untrack(() => listed().kind) === 'local'
      ? localRow(() => (listed() as Extract<ListedConversation, { kind: 'local' }>).session)
      : channelRow(() => (listed() as Extract<ListedConversation, { kind: 'channel' }>).channel)
  return (
    <SidebarNavSection
      label="Conversations"
      headingAs="h2"
      role="region"
      aria-label="Conversations"
      actionVisibility="always"
      action={
        <span class="flex items-center">
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-xs"
            touchTarget={props.touchTarget}
            tooltip={
              props.tooltips === false
                ? undefined
                : `New conversation with ${startChoices()[0]?.name ?? 'the lead Agent'}`
            }
            aria-label="New conversation"
            disabled={props.createDisabled}
            onClick={() => props.onCreateConversation()}
          >
            <Plus aria-hidden="true" />
          </ActionButton>
          <Show when={startChoices().length > 1 || localStart()}>
            <NewConversationMenu
              agents={startChoices()}
              disabled={props.createDisabled}
              portalMount={props.portalMount}
              tooltips={props.tooltips}
              touchTarget={props.touchTarget}
              onStart={(agentId) => props.onCreateConversation(agentId)}
              onStartLocal={localStart() ? () => roam()?.onOpen({ kind: 'new' }) : undefined}
            />
          </Show>
          <Show when={roam()}>
            {(shown) => (
              <Loading fallback={null}>
                <RoamArchiveAction
                  host={shown().host}
                  tooltips={props.tooltips}
                  touchTarget={props.touchTarget}
                />
              </Loading>
            )}
          </Show>
        </span>
      }
    >
      <ContextMenu>
        <ContextMenuTrigger
          class="contents"
          data-conversation-menu=""
          onContextMenu={(event: MouseEvent) => {
            const menu = pendingMenu
            pendingMenu = undefined
            // Outside a conversation there is nothing to offer: no menu, and no browser menu.
            if (!menu) event.preventDefault()
            else setShownMenu(menu)
          }}
        >
          <div ref={keepFocus} class="conventional-sidebar__nav-nested">
            <Show when={roam()?.host.sessions.ended()}>
              <SidebarNavItem
                as="button"
                type="button"
                onClick={() => roam()?.host.sessions.retry()}
              >
                <SidebarNavLabel>Not connected. Try again</SidebarNavLabel>
              </SidebarNavItem>
            </Show>
            <Show when={props.newConversationActive}>
              <SidebarNavRow>
                <SidebarNavItem
                  as="button"
                  type="button"
                  active
                  aria-current="page"
                  data-conventional-nav-item=""
                  data-new-conversation-row=""
                  // Already open: starting again would address it to the default Agent.
                  onClick={() => props.onShowNewConversation()}
                >
                  <Show
                    when={roam()?.host.opened()?.kind === 'new'}
                    fallback={<MessageCircle aria-hidden="true" />}
                  >
                    <AgentAvatarMark src={OCTY_FACE_SRC} class="size-4 shrink-0" />
                  </Show>
                  <SidebarNavLabel>New conversation</SidebarNavLabel>
                </SidebarNavItem>
              </SidebarNavRow>
            </Show>
            <For each={rows()}>{(entry) => renderRow(entry.item)}</For>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent class="max-h-(--available-height) overflow-x-hidden overflow-y-auto">
          <Show when={shownMenu()}>
            {(menu) => (
              <NavMenuItems
                items={menu().items}
                onSelect={(id) => menu().run(id)}
                Item={ContextMenuItem}
                Separator={ContextMenuSeparator}
              />
            )}
          </Show>
        </ContextMenuContent>
      </ContextMenu>
      <Show when={localAction()} keyed>
        {(action) => (
          <Show when={roam()?.host.roam()}>
            {(connection) => (
              <Loading fallback={null}>
                <RoamRowActionRunner
                  roam={connection()}
                  action={action}
                  onHidden={local.hide}
                  onDone={() => setLocalAction(undefined)}
                />
              </Loading>
            )}
          </Show>
        )}
      </Show>
    </SidebarNavSection>
  )
}

/** How long a deleted conversation can be brought back from its toast, not counting pauses. */
export const DELETE_UNDO_MS = 6_000

/**
 * The row to keep keyboard focus on when the focused row leaves the list: the next one, else the
 * one before, and with none left the button that starts one. Read before the row goes, since its
 * node leaves with it.
 */
function neighbourOfFocusedRow(): HTMLElement | undefined {
  const row = document.activeElement?.closest('.conventional-conversation-row')
  const list = row?.closest('nav')
  if (!row || !list) return undefined
  const rows = [...list.querySelectorAll('.conventional-conversation-row')]
  const at = rows.indexOf(row)
  const neighbour = rows[at + 1] ?? rows[at - 1]
  return (
    (neighbour
      ? neighbour.querySelector<HTMLElement>('[data-conventional-nav-item]')
      : list.querySelector<HTMLElement>('button[aria-label="New conversation"]')) ?? undefined
  )
}

type PendingDelete = {
  channel: ChannelSummary
  toastId: number | undefined
  /** Where the main pane went when the deleted conversation was the one open; Undo comes back. */
  movedTo?: string | null
}

/**
 * The conversation to open when the open one is deleted: the next one in the list as it is shown,
 * else the one before it. None when it was the only one.
 */
export function conversationAfterDelete(
  shown: readonly Pick<ChannelSummary, 'id'>[],
  deletedId: string
): string | null {
  const at = shown.findIndex(({ id }) => id === deletedId)
  if (at < 0) return null
  return (shown[at + 1] ?? shown[at - 1])?.id ?? null
}

/**
 * The Undo inside a deleted conversation's toast. It lives exactly as long as the toast does, so
 * the toast's own timer (paused while it is hovered or focused, or the page is idle) is the
 * delete's deadline: when the toast leaves without Undo, by timing out or by its close button,
 * the delete is sent.
 */
function DeleteUndoAction(props: Readonly<{ onUndo: () => void; onClose: () => void }>) {
  onCleanup(() => props.onClose())
  return (
    <Button type="button" size="sm" variant="outline" onClick={() => props.onUndo()}>
      Undo
    </Button>
  )
}

type Props = Readonly<{
  /** Agent or Virtual: Virtual keeps its own room highlight, so only Agent clears it. */
  view: 'agent' | 'virtual'
  activeWorkspace: WorkspaceSummary | undefined
  host: WorkspaceNavHost
  agents: readonly AgentSummary[]
  channelBusy: boolean
  mobileOpen: boolean
  /**
   * Kept in the document while another side of its shell shows: the desktop aside is skipped
   * like `display: none` (`data-kept-hidden`) but keeps its styles and layout, so showing it again
   * does not restyle every row.
   */
  kept?: boolean
  navigation: WorkspaceNavigation
  readState: readonly ChannelReadStateSummary[]
  restoreFocusRef?: () => HTMLElement | undefined
  selectedChannelId: string | null
  onArchiveChannel: (channel: ChannelSummary) => Promise<void>
  /** The conversations the list hides as deleted; they stay in `navigation` through the Undo. */
  onDeletingChange?: (channelIds: ReadonlySet<string>) => void
  /** How long the Undo toast runs before the delete is sent, in ms; 0 sends it at once (tests). */
  deleteUndoMs?: number
  /** Fires on hover/focus of a channel affordance — prefetch before click. */
  onChannelIntent?: (channelId: string) => void
  /** Opens a New conversation, with `agentId` chosen, or the default Agent without it. */
  onCreateConversation: (agentId?: string) => void
  /** An empty New conversation is open in place of a selected one. */
  newConversationActive?: boolean
  /** Its row was pressed: show it again, as it is, if something opened over it. */
  onShowNewConversation?: () => void
  onMarkAllRead: () => void | Promise<void>
  /** Marks one conversation unread, from its row's menu. */
  onMarkChannelUnread: (channel: ChannelSummary) => Promise<void>
  onOpenAgents: () => void
  /** Opens the Synced section; Agent view only, so Virtual view leaves it out. */
  onOpenSynced?: () => void
  roamConversations?: RoamConversations
  /** A machine-local conversation is unread, so Mark all read has work. */
  moreUnread?: boolean
  onRenameChannel: (channel: ChannelSummary, title: string) => Promise<void>
  onSelectChannel: (channelId: string) => void
  onToggleMobile: (open: boolean) => void
  /** Top-bar breadcrumb when the open conversation is hosted outside the channel list (e.g. Pi Roam). */
  activeBreadcrumb?: WorkspaceBreadcrumb
  status?: JSX.Element
  workspaceReady?: boolean
}>

/**
 * The Agent and Virtual contextual sidebar: the workspace's durable-agent
 * conversations, one-on-one and in groups. Projects and worktrees live only
 * in Dev view's sidebar. The top bar's switcher changes the workspace.
 */
export function AgentSidebar(props: Props) {
  // Built once, so deciding to draw the status does not build a second copy.
  const status = resolveChildren(() => props.status)
  const isNarrowViewport = createMediaQuery('(max-width: 48rem)')
  // The open state is shared by every view's sidebar. At narrow widths it opens a sheet over the
  // page, so the sidebar of a view kept behind another one keeps its sheet shut.
  const active = useViewActive()
  const open = () => props.mobileOpen && (active() || !isNarrowViewport())
  // This DOM ref is also cleared synchronously by ContextualSidebar disposal.
  const [desktopAside, setDesktopAside] = createSignal<HTMLElement | undefined>(undefined, {
    ownedWrite: true,
  })
  createRenderEffect(
    () => ({ aside: desktopAside(), kept: props.kept }),
    ({ aside, kept }) => {
      if (!aside) return
      // Out of the accessibility tree too: content-visibility skips the aside's contents, not
      // the landmark itself.
      for (const name of ['data-kept-hidden', 'aria-hidden'])
        if (kept) aside.setAttribute(name, name === 'aria-hidden' ? 'true' : '')
        else aside.removeAttribute(name)
    }
  )
  const [renaming, setRenaming] = createSignal<ChannelSummary | null>(null)
  const [actionError, setActionError] = createSignal<string | null>(null)
  createNoticeToast(actionError, { key: 'agent-sidebar-action' })
  const renameChannel = (channel: ChannelSummary, title: string) => {
    setActionError(null)
    // The dialog says when it fails, also once it is closed.
    return props.onRenameChannel(channel, title)
  }

  // The row highlight follows the open conversation only: it drops on the
  // Agents and Task board surfaces. Virtual owns its own room highlight.
  const chatSurface = useWorkspaceState((state) => state.activeSurface)
  const highlightedChannelId = createMemo(() =>
    props.view !== 'agent' || chatSurface() === 'conversation' ? props.selectedChannelId : null
  )
  // The Agents and Synced pages light their own rows, as a conversation lights its row.
  const currentPage = () => {
    if (props.view !== 'agent' || props.newConversationActive) return undefined
    const surface = chatSurface()
    return surface === 'agents' || surface === 'synced' ? surface : undefined
  }

  const agentById = createMemo(() => new Map(props.agents.map((agent) => [agent.id, agent])))
  const conversationLabel = (channel: ChannelSummary) =>
    conversationDisplayLabel(channel, agentById())
  // The top bar names the open conversation; the workspace switcher already names the workspace.
  // Selection only needs the open channel's row: index the lists lazily for the current
  // navigation so selecting a row does not copy and scan both lists, and no index is built while
  // nothing is selected. The first match in the old order wins.
  let indexedDirect: readonly ChannelSummary[] | undefined
  let indexedGroup: readonly ChannelSummary[] | undefined
  let channelsById: Map<string, ChannelSummary> | undefined
  const breadcrumbs = createMemo<readonly WorkspaceBreadcrumb[]>(() => {
    const id = highlightedChannelId()
    let channel: ChannelSummary | undefined
    if (id) {
      const direct = props.navigation.directAgentChannels
      const group = props.navigation.groupChannels
      if (!channelsById || direct !== indexedDirect || group !== indexedGroup) {
        const byId = new Map<string, ChannelSummary>()
        for (const candidate of direct) {
          const candidateId = candidate.id
          if (!byId.has(candidateId)) byId.set(candidateId, candidate)
        }
        for (const candidate of group) {
          const candidateId = candidate.id
          if (!byId.has(candidateId)) byId.set(candidateId, candidate)
        }
        channelsById = byId
        indexedDirect = direct
        indexedGroup = group
      }
      channel = channelsById.get(id)
    }
    if (channel) {
      return [
        {
          kind: 'leaf',
          id: channel.id,
          noun: 'Conversation',
          label: { text: conversationLabel(channel), mono: false },
          current: true,
        },
      ]
    }
    return props.activeBreadcrumb ? [props.activeBreadcrumb] : []
  })
  onSettled(() => props.host.registerBreadcrumbs?.(breadcrumbs))

  // A refetched read-state list with fresh equal records keeps its previous array, so a poll
  // that changed nothing the sidebar shows runs no list projection, sort or row update.
  const readState = createMemo<readonly ChannelReadStateSummary[]>((previous) =>
    reconcileSidebarReadState(previous, props.readState)
  )
  const readStateProjection = createMemo(() => projectReadState(readState()))
  const hasUnread = () => readStateProjection().hasUnread || props.moreUnread === true
  const markChannelUnread = (channel: ChannelSummary) => {
    setActionError(null)
    void props
      .onMarkChannelUnread(channel)
      .catch(() => setActionError('The conversation could not be marked unread.'))
  }
  const copyChannelLink = (channel: ChannelSummary) => {
    setActionError(null)
    // Whoever opens it may have another workspace open, where this conversation is not listed.
    const href = canonicalNotificationHref({
      workspaceId: channel.workspaceId,
      channelId: channel.id,
    })
    const url = new URL(href, props.host.linkOrigin?.() ?? window.location.origin)
    // Only Agent view opens a linked conversation.
    url.searchParams.set('view', 'agent')
    void navigator.clipboard
      .writeText(url.toString())
      .catch(() => setActionError('Conversation link could not be copied.'))
  }
  /*
   * Delete takes effect when its Undo toast ends, not on the click: the row leaves the list at
   * once, and the archive is sent when the toast leaves without Undo (see DeleteUndoAction), so a
   * paused toast keeps its Undo working. Leaving the sidebar (switching workspace) sends any
   * delete still waiting.
   */
  const [deleting, setDeleting] = createSignal<ReadonlySet<string>>(new Set())
  createEffect(deleting, (ids) => {
    props.onDeletingChange?.(ids)
  })
  const pendingDeletes = new Map<string, PendingDelete>()
  const settleDelete = (channelId: string) => {
    const pending = pendingDeletes.get(channelId)
    if (!pending) return undefined
    pendingDeletes.delete(channelId)
    if (pending.toastId !== undefined) toast.dismiss(pending.toastId)
    return pending
  }
  const showChannel = (channelId: string) =>
    setDeleting((current) => {
      const next = new Set(current)
      next.delete(channelId)
      return next
    })
  const commitDelete = (channelId: string) => {
    const pending = settleDelete(channelId)
    if (!pending) return
    // An archived conversation never comes back, so its id stays hidden: the list may still hold
    // it until the next read of the conversations lands.
    // Sent on the next microtask: this mostly runs from a cleanup (the toast disposing its Undo, or
    // the sidebar going away), where Solid refuses reactive writes, and the archive mutation writes
    // its state the moment it starts. Thrown there, the delete was never sent.
    queueMicrotask(() => {
      void props.onArchiveChannel(pending.channel).catch(() => {
        showChannel(channelId)
        setActionError('Conversation could not be deleted.')
      })
    })
  }
  const undoDelete = (channelId: string) => {
    const pending = settleDelete(channelId)
    if (!pending) return
    showChannel(channelId)
    // Undo opens the conversation again if the delete moved off it and nothing has moved since.
    // None is highlighted on the Agents page it left for, but also in a new conversation or Synced.
    const unmoved =
      pending.movedTo === null
        ? currentPage() === 'agents'
        : highlightedChannelId() === pending.movedTo
    if (pending.movedTo !== undefined && unmoved) props.onSelectChannel(channelId)
  }
  // The conversations in the order the list shows them, without those waiting to be deleted.
  const shownConversations = () => {
    const ordered = agentViewConversations(
      {
        directAgentChannels: listed(props.navigation.directAgentChannels),
        groupChannels: listed(props.navigation.groupChannels),
      },
      props.agents,
      props.readState
    )
    return [...ordered.direct, ...ordered.group]
  }
  // Deleting the open conversation leaves it: the main pane opens the next conversation, or the
  // Agents page when none is left, instead of keeping the deleted one open.
  const leaveDeleted = (
    channel: ChannelSummary,
    shown: readonly ChannelSummary[]
  ): string | null | undefined => {
    if (props.view !== 'agent' || highlightedChannelId() !== channel.id) return undefined
    const next = conversationAfterDelete(shown, channel.id)
    if (next) props.onSelectChannel(next)
    else props.onOpenAgents()
    return next
  }
  const archiveChannel = (channel: ChannelSummary) => {
    if (pendingDeletes.has(channel.id)) return
    setActionError(null)
    const nextFocus = neighbourOfFocusedRow()
    // Read before the row leaves the list, so the next conversation is the one below it.
    const shown = shownConversations()
    setDeleting((current) => new Set(current).add(channel.id))
    nextFocus?.focus()
    const duration = props.deleteUndoMs ?? DELETE_UNDO_MS
    const movedTo = leaveDeleted(channel, shown)
    pendingDeletes.set(channel.id, { channel, toastId: undefined, movedTo })
    if (duration <= 0) {
      commitDelete(channel.id)
      return
    }
    const toastId = toast.show({
      title: `${conversationLabel(channel)} deleted`,
      duration,
      // A function, so the toast card builds the Undo when it inserts it and the Undo shares the
      // card's lifetime; this runs from a click, which has no owner of its own.
      action: () => (
        <DeleteUndoAction
          onUndo={() => undoDelete(channel.id)}
          onClose={() => commitDelete(channel.id)}
        />
      ),
    })
    const pending = pendingDeletes.get(channel.id)
    if (pending) pending.toastId = toastId
  }
  const commitDeletes = () => {
    for (const channelId of pendingDeletes.keys()) commitDelete(channelId)
  }
  // The shell keeps this sidebar mounted across a workspace switch.
  createEffect(
    () => props.activeWorkspace?.id,
    () => commitDeletes(),
    { defer: true }
  )
  onCleanup(commitDeletes)
  const listed = (channels: readonly ChannelSummary[]) => {
    const hidden = deleting()
    return hidden.size ? channels.filter((channel) => !hidden.has(channel.id)) : channels
  }

  const markAllRead = () => {
    setActionError(null)
    void Promise.resolve()
      .then(() => props.onMarkAllRead())
      .catch(() => setActionError('Unread conversations could not be marked as read.'))
  }

  const renderSidebarContent = (context: ContextualSidebarRenderContext) => {
    // Modal dialogs hide everything outside their content from the
    // accessibility tree, so row menus use the shared sheet's connected mount.
    const menuMount = () => (context.mobile ? context.portalMount() : undefined)
    // The sheet gives row actions a third of the width the inline panel has;
    // dropping the comfortable rung there keeps the labels legible.
    const rowTouchTarget = context.mobile ? undefined : ('comfortable' as const)
    // The sheet also drops action tooltips: their focus layer swallows the
    // Escape that should dismiss the sheet itself.
    const rowTooltips = !context.mobile
    const closeSheet = () => {
      if (context.mobile) props.onToggleMobile(false)
    }
    const roamConversations = createMemo(() => {
      const roam = props.roamConversations
      if (!roam) return undefined
      return {
        ...roam,
        onOpen: (opened: RoamOpened) => {
          roam.onOpen(opened)
          closeSheet()
        },
      }
    })
    return (
      <nav class="workspace-agent-sidebar" aria-label="Conversations">
        <GlobalQuickActions
          current={currentPage()}
          hasUnread={hasUnread()}
          onMarkAllRead={markAllRead}
          onOpenAgents={() => {
            props.onOpenAgents()
            closeSheet()
          }}
          onOpenSynced={
            props.onOpenSynced &&
            (() => {
              props.onOpenSynced?.()
              closeSheet()
            })
          }
        />
        <Show when={status()}>{status()}</Show>
        <ConversationsSection
          agents={props.agents}
          createDisabled={props.workspaceReady === false}
          directChannels={listed(props.navigation.directAgentChannels)}
          groupChannels={listed(props.navigation.groupChannels)}
          roamConversations={roamConversations()}
          newConversationActive={props.view === 'agent' && props.newConversationActive}
          readState={readState()}
          readStateProjection={readStateProjection()}
          selectedChannelId={highlightedChannelId()}
          onArchive={archiveChannel}
          onCopyLink={copyChannelLink}
          onMarkUnread={markChannelUnread}
          onCreateConversation={(agentId) => props.onCreateConversation(agentId)}
          onShowNewConversation={() => {
            props.onShowNewConversation?.()
            closeSheet()
          }}
          onIntent={(channelId) => props.onChannelIntent?.(channelId)}
          onRename={setRenaming}
          onSelect={(channelId) => {
            props.onSelectChannel(channelId)
            closeSheet()
          }}
          portalMount={menuMount()}
          tooltips={rowTooltips}
          touchTarget={rowTouchTarget}
        />
      </nav>
    )
  }

  return (
    <>
      <Show when={isNarrowViewport() && !props.kept}>
        <SidebarToggleButton expanded={open()} onOpen={() => props.onToggleMobile(true)} />
      </Show>
      <WorkspaceSidebar
        fallbackRootSelector=".conventional-workspace"
        label="Workspace navigation"
        title={props.activeWorkspace?.name ?? 'Workspace'}
        headingAs="h1"
        open={open()}
        onOpenChange={props.onToggleMobile}
        wideViewportAtLoad={wideViewportAtLoad}
        restoreFocusRef={props.restoreFocusRef}
        onSidebarElement={(element, mobile) => {
          // The workspace shell's layout rules find both asides by this hook;
          // the desktop aside's open state is the shared `data-open`.
          element?.setAttribute('data-conventional-sidebar', '')
          if (!mobile) setDesktopAside(element ?? undefined)
        }}
        titleVisibility="mobile"
        content={renderSidebarContent}
      />
      <Loading fallback={null}>
        <Show when={renaming()} keyed>
          {(channel) => (
            <RenameConversationDialog
              busy={props.channelBusy}
              initialTitle={channel.unopened ? '' : channel.title}
              // A save that answers after this dialog closed leaves the next one open.
              onClose={() => setRenaming((current) => (current === channel ? null : current))}
              onSave={(title) => renameChannel(channel, title)}
              open
            />
          )}
        </Show>
      </Loading>
    </>
  )
}
