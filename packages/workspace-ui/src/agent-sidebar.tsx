import type {
  AgentSummary,
  ChannelReadStateSummary,
  ChannelSummary,
  WorkspaceSummary,
} from '@adea-ai/types'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { Kbd, KbdGroup } from '@adea-ai/ui/components/ui/kbd'
import {
  SidebarNavButton,
  SidebarNavItem,
  SidebarNavLabel,
  SidebarNavRow,
  SidebarNavSection,
} from '@adea-ai/ui/components/layout/sidebar-nav'
import {
  Bot,
  EllipsisVertical,
  FolderSync,
  Link2,
  MessageCircle,
  Plus,
  Users,
  X,
} from 'lucide-solid'
import {
  createMemo,
  createSignal,
  For,
  lazy,
  onCleanup,
  onMount,
  Show,
  Suspense,
  type Accessor,
  type JSX,
} from 'solid-js'
import { createMediaQuery } from '@adea-ai/app-framework/app-utilities'
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import {
  ContextualSidebar,
  type ContextualSidebarRenderContext,
} from '@adea-ai/ui/components/layout/contextual-sidebar'
import { useWorkspaceState, wideViewportAtLoad } from '@adea-ai/state'
import {
  createSidebarWidth,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_WIDTH_STEP,
} from '@adea-ai/workspace-nav/sidebar-width'

import { keyedRows } from './keyed-rows'
import { platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import { SidebarToggleButton } from './sidebar-toggle-button'
import type { WorkspaceBreadcrumb } from './workspace-breadcrumbs'
import {
  agentViewConversations,
  conversationDisplayLabel,
  type WorkspaceNavigation,
} from './workspace-model'

// The dialogs stay in their own dynamically imported module. A static import
// here pulled `create-workspace-dialogs` (and the dialog primitives it shares)
// into the workspace shell chunk, which silently defeated the lazy imports in
// `conventional-workspace-shell.tsx`: Rolldown reported the ineffective
// dynamic-import boundary in every build (see docs/decisions/0008).
const RenameConversationDialog = lazy(() =>
  import('./create-workspace-dialogs').then((module) => ({
    default: module.RenameConversationDialog,
  }))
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
}>

function ConversationChannelRow(props: {
  channel: Accessor<ChannelSummary>
  icon: Accessor<JSX.Element>
  label: Accessor<string>
  onArchive: (channel: ChannelSummary) => void
  onCopyLink: (channel: ChannelSummary) => void
  onIntent?: () => void
  onRename: (channel: ChannelSummary) => void
  onSelect: () => void
  selected: Accessor<boolean>
  unread: Accessor<JSX.Element>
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
  const optionsTooltip = () =>
    props.tooltips === false ? undefined : `Conversation options for ${props.label()}`
  const deleteTooltip = () => (props.tooltips === false ? undefined : `Delete ${props.label()}`)
  return (
    <div class="conventional-conversation-row">
      <SidebarNavRow
        actions={
          <>
            <DropdownMenu>
              <DropdownMenuTrigger
                as={ActionButton}
                variant="ghost"
                size="icon-xs"
                touchTarget={props.touchTarget}
                tooltip={optionsTooltip()}
                aria-label={`Conversation options for ${props.label()}`}
              >
                <EllipsisVertical aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                hideArrow
                placement="bottom-end"
                gutter={4}
                portalMount={props.portalMount}
                class="max-h-(--kb-popper-available-height) overflow-x-hidden overflow-y-auto"
              >
                <DropdownMenuItem onSelect={() => props.onRename(props.channel())}>
                  Rename
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => props.onCopyLink(props.channel())}>
                  <Link2 aria-hidden="true" />
                  Copy link
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-xs"
              touchTarget={props.touchTarget}
              tooltip={deleteTooltip()}
              aria-label={`Delete ${props.label()}`}
              onClick={() => props.onArchive(props.channel())}
            >
              <X aria-hidden="true" />
            </ActionButton>
          </>
        }
      >
        <SidebarNavItem
          as="button"
          type="button"
          active={props.selected()}
          trailing={props.unread()}
          data-conventional-nav-item=""
          onClick={() => props.onSelect()}
          onPointerEnter={() => props.onIntent?.()}
          onFocus={() => props.onIntent?.()}
        >
          {props.icon()}
          <SidebarNavLabel>{props.label()}</SidebarNavLabel>
        </SidebarNavItem>
      </SidebarNavRow>
    </div>
  )
}

/** Whether any conversation in the read state has unread activity. */
function readStateHasUnread(readState: readonly ChannelReadStateSummary[]): boolean {
  return readState.some(
    (state) =>
      (state.topLevelUnreadCount ?? 0) + (state.threadUnreadCount ?? 0) > 0 ||
      Boolean(state.manuallyUnread)
  )
}

/**
 * The sidebar's global quick actions (ADR 0011): Agents, Synced (Agent view) and Mark all read.
 * They sit above the Conversations in Agent and Virtual view.
 */
function GlobalQuickActions(props: {
  hasUnread: boolean
  onMarkAllRead: () => void
  onOpenAgents: () => void
  onOpenSynced?: () => void
}) {
  return (
    <div class="conventional-sidebar__quick-actions">
      <SidebarNavButton type="button" onClick={() => props.onOpenAgents()}>
        <Bot aria-hidden="true" />
        Agents
      </SidebarNavButton>
      <Show when={props.onOpenSynced}>
        {(openSynced) => (
          <SidebarNavButton type="button" onClick={() => openSynced()()}>
            <FolderSync aria-hidden="true" />
            Synced
          </SidebarNavButton>
        )}
      </Show>
      <SidebarNavButton
        type="button"
        aria-label="Mark all read"
        aria-keyshortcuts="Meta+Shift+A Control+Shift+A"
        disabled={!props.hasUnread}
        onClick={() => props.onMarkAllRead()}
      >
        <MessageCircle aria-hidden="true" />
        Mark all read
        {/* Modifier first, then ⇧ then A — the same cap order the Help
            Center draws for this chord; the modifier follows the running OS
            while `aria-keyshortcuts` declares both working modifiers. */}
        <KbdGroup size="compact" class="ml-auto">
          <Kbd size="compact">{platformModifierKey()}</Kbd>
          <Kbd size="compact">⇧</Kbd>
          <Kbd size="compact">A</Kbd>
        </KbdGroup>
      </SidebarNavButton>
    </div>
  )
}

/** The title the server gives an Agent's default direct lane (db createDirectAgentChannel). */
/**
 * The selected workspace's Conversations section: the durable agents' direct
 * conversations, then group conversations. "+" starts a
 * conversation with the workspace's lead Agent. Presentational: the host owns
 * the data and every action.
 */
function ConversationsSection(props: {
  agents: readonly AgentSummary[]
  createDisabled?: boolean
  directChannels: readonly ChannelSummary[]
  groupChannels: readonly ChannelSummary[]
  /** An empty New conversation is open: it is listed first, as the current row, until it is sent. */
  newConversationActive?: boolean
  readState: readonly ChannelReadStateSummary[]
  selectedChannelId: string | null
  onArchive: (channel: ChannelSummary) => void
  onCopyLink: (channel: ChannelSummary) => void
  onCreateConversation: () => void
  onIntent?: (channelId: string) => void
  onOpenAgents: () => void
  onRename: (channel: ChannelSummary) => void
  onSelect: (channelId: string) => void
  portalMount?: HTMLElement
  tooltips?: boolean
  touchTarget?: 'comfortable'
}) {
  const agentById = createMemo(() => new Map(props.agents.map((agent) => [agent.id, agent])))
  // The default lane reads as the Agent; a named topic keeps its title, so several
  // topics with one Agent stay distinguishable in the list.
  const directLabel = (channel: ChannelSummary) => conversationDisplayLabel(channel, agentById())
  const readStateByChannel = createMemo(
    () => new Map(props.readState.map((state) => [state.channelId, state]))
  )
  // Octy, the workspace's durable lead, comes first; the other conversations follow by last
  // activity, newest first, and keep the server order where activity ties or is unknown.
  // Virtual view's map reads the same order.
  const ordered = createMemo(() =>
    agentViewConversations(
      { directAgentChannels: props.directChannels, groupChannels: props.groupChannels },
      props.agents,
      props.readState
    )
  )
  const leadFirst = () => ordered().direct
  const groupsByActivity = () => ordered().group
  const directChannelRows = keyedRows(
    leadFirst,
    (channel) => channel.id,
    (previous, next) => previous.version === next.version && previous.updatedAt === next.updatedAt
  )
  const groupChannelRows = keyedRows(
    groupsByActivity,
    (channel) => channel.id,
    (previous, next) => previous.version === next.version && previous.updatedAt === next.updatedAt
  )
  const unreadBadge = (channelId: string) => {
    const state = readStateByChannel().get(channelId)
    const count = (state?.topLevelUnreadCount ?? 0) + (state?.threadUnreadCount ?? 0)
    // aria-hidden: the row button's accessible name stays the channel name;
    // unread counts are surfaced by the row's own unread state.
    return count || state?.manuallyUnread ? (
      <span class="conventional-unread-badge" aria-hidden="true">
        {count > 99 ? '99+' : count || '•'}
      </span>
    ) : null
  }
  // `label` is a getter so a row renames when the agent list settles.
  const row = (
    channel: Accessor<ChannelSummary>,
    icon: Accessor<JSX.Element>,
    label: Accessor<string>
  ) => (
    <ConversationChannelRow
      channel={channel}
      icon={icon}
      label={label}
      onArchive={props.onArchive}
      onCopyLink={props.onCopyLink}
      onRename={props.onRename}
      onIntent={() => props.onIntent?.(channel().id)}
      onSelect={() => props.onSelect(channel().id)}
      selected={() => channel().id === props.selectedChannelId}
      unread={() => unreadBadge(channel().id)}
      portalMount={props.portalMount}
      tooltips={props.tooltips}
      touchTarget={props.touchTarget}
    />
  )
  const renderLocalChannel = (channel: Accessor<ChannelSummary>) =>
    row(
      channel,
      () =>
        channel().kind === 'direct_agent' ? (
          <Bot aria-hidden="true" />
        ) : (
          <Users aria-hidden="true" />
        ),
      () => (channel().kind === 'direct_agent' ? directLabel(channel()) : channel().title)
    )
  return (
    <SidebarNavSection
      label="Conversations"
      headingAs="h2"
      role="region"
      aria-label="Conversations"
      actionVisibility="always"
      action={
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-md"
          touchTarget={props.touchTarget}
          tooltip={props.tooltips === false ? undefined : 'New conversation with the lead Agent'}
          aria-label="New conversation"
          disabled={props.createDisabled}
          onClick={() => props.onCreateConversation()}
        >
          <Plus aria-hidden="true" />
        </ActionButton>
      }
    >
      <div class="conventional-sidebar__nav-nested">
        <Show when={props.newConversationActive}>
          <SidebarNavRow>
            <SidebarNavItem
              as="button"
              type="button"
              active
              aria-current="page"
              data-conventional-nav-item=""
              data-new-conversation-row=""
              onClick={() => props.onCreateConversation()}
            >
              <MessageCircle aria-hidden="true" />
              <SidebarNavLabel>New conversation</SidebarNavLabel>
            </SidebarNavItem>
          </SidebarNavRow>
        </Show>
        <For each={directChannelRows()}>{(entry) => renderLocalChannel(entry.item)}</For>
        <For each={groupChannelRows()}>{(entry) => renderLocalChannel(entry.item)}</For>
      </div>
      <Show when={!props.directChannels.length && !props.groupChannels.length}>
        <SidebarNavButton type="button" onClick={() => props.onOpenAgents()}>
          <MessageCircle aria-hidden="true" />
          Start with an Agent
        </SidebarNavButton>
      </Show>
    </SidebarNavSection>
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
  navigation: WorkspaceNavigation
  readState: readonly ChannelReadStateSummary[]
  restoreFocusRef?: () => HTMLElement | undefined
  selectedChannelId: string | null
  onArchiveChannel: (channel: ChannelSummary) => Promise<void>
  /** Fires on hover/focus of a channel affordance — prefetch before click. */
  onChannelIntent?: (channelId: string) => void
  onCreateConversation: () => void
  /** An empty New conversation is open in place of a selected one. */
  newConversationActive?: boolean
  onMarkAllRead: () => void | Promise<void>
  onOpenAgents: () => void
  /** Opens the Synced section; Agent view only, so Virtual view leaves it out. */
  onOpenSynced?: () => void
  onRenameChannel: (channel: ChannelSummary, title: string) => Promise<void>
  onSelectChannel: (channelId: string) => void
  onToggleMobile: (open: boolean) => void
  status?: JSX.Element
  workspaceReady?: boolean
}>

/**
 * The Agent and Virtual contextual sidebar: the workspace's durable-agent
 * conversations, one-on-one and in groups. Projects and worktrees live only
 * in Dev view's sidebar. The top bar's switcher changes the workspace.
 */
export function AgentSidebar(props: Props) {
  // One stored width with the Dev sidebar; the toolbar and each contextual
  // sidebar inherit it from the shell root.
  const sidebarWidth = createSidebarWidth({
    fallbackRootSelector: '.conventional-workspace',
  })
  const isNarrowViewport = createMediaQuery('(max-width: 48rem)')
  const [renaming, setRenaming] = createSignal<ChannelSummary | null>(null)
  const [actionError, setActionError] = createSignal<string | null>(null)

  // The row highlight follows the open conversation only: it drops on the
  // Agents and Task board surfaces. Virtual owns its own room highlight.
  const chatSurface = useWorkspaceState((state) => state.activeSurface)
  const highlightedChannelId = createMemo(() =>
    props.view !== 'agent' || chatSurface() === 'conversation' ? props.selectedChannelId : null
  )

  const agentById = createMemo(() => new Map(props.agents.map((agent) => [agent.id, agent])))
  const conversationLabel = (channel: ChannelSummary) =>
    conversationDisplayLabel(channel, agentById())
  // The top bar names the open conversation; the workspace switcher already names the workspace.
  const breadcrumbs = createMemo<readonly WorkspaceBreadcrumb[]>(() => {
    const id = highlightedChannelId()
    const channel = [
      ...props.navigation.directAgentChannels,
      ...props.navigation.groupChannels,
    ].find((candidate) => candidate.id === id)
    return channel
      ? [
          {
            kind: 'leaf',
            id: channel.id,
            noun: 'Conversation',
            label: { text: conversationLabel(channel), mono: false },
            current: true,
          },
        ]
      : []
  })
  onMount(() => {
    const unregister = props.host.registerBreadcrumbs?.(breadcrumbs)
    if (unregister) onCleanup(unregister)
  })

  const hasUnread = () => readStateHasUnread(props.readState)
  const copyChannelLink = (channel: ChannelSummary) => {
    setActionError(null)
    const url = new URL(window.location.href)
    url.searchParams.set('channel', channel.id)
    void navigator.clipboard
      .writeText(url.toString())
      .catch(() => setActionError('Conversation link could not be copied.'))
  }
  const archiveChannel = (channel: ChannelSummary) => {
    setActionError(null)
    void props
      .onArchiveChannel(channel)
      .catch(() => setActionError('Conversation could not be deleted.'))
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
    return (
      <nav class="workspace-agent-sidebar" aria-label="Conversations">
        <GlobalQuickActions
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
        <Show when={actionError()}>
          {(message) => (
            <Alert variant="destructive" class="mx-2 mb-2 w-auto">
              <AlertDescription>{message()}</AlertDescription>
            </Alert>
          )}
        </Show>
        <Show when={props.status}>{props.status}</Show>
        <ConversationsSection
          agents={props.agents}
          createDisabled={props.workspaceReady === false}
          directChannels={props.navigation.directAgentChannels}
          groupChannels={props.navigation.groupChannels}
          newConversationActive={props.view === 'agent' && props.newConversationActive}
          readState={props.readState}
          selectedChannelId={highlightedChannelId()}
          onArchive={archiveChannel}
          onCopyLink={copyChannelLink}
          onCreateConversation={() => props.onCreateConversation()}
          onIntent={(channelId) => props.onChannelIntent?.(channelId)}
          onOpenAgents={() => {
            props.onOpenAgents()
            closeSheet()
          }}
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
      <Show when={isNarrowViewport()}>
        <SidebarToggleButton
          expanded={props.mobileOpen}
          onOpen={() => props.onToggleMobile(true)}
        />
      </Show>
      <ContextualSidebar
        label="Workspace navigation"
        title={props.activeWorkspace?.name ?? 'Workspace'}
        headingAs="h1"
        open={props.mobileOpen}
        onOpenChange={props.onToggleMobile}
        width={sidebarWidth.width()}
        minimum={SIDEBAR_MIN_WIDTH}
        maximum={SIDEBAR_MAX_WIDTH}
        step={SIDEBAR_WIDTH_STEP}
        wideViewportAtLoad={wideViewportAtLoad}
        resizeLabel="Resize workspace navigation"
        restoreFocusRef={props.restoreFocusRef}
        onSidebarElement={(element, mobile) => {
          // The workspace shell's layout rules find both asides by this hook;
          // the desktop aside's open state is the shared `data-open`.
          element?.setAttribute('data-conventional-sidebar', '')
          sidebarWidth.onSidebarElement(element, mobile)
        }}
        titleVisibility="mobile"
        content={renderSidebarContent}
        onWidthChange={sidebarWidth.onWidthChange}
        onWidthCommit={sidebarWidth.onWidthCommit}
      />
      <Suspense fallback={null}>
        <Show when={renaming()}>
          {(target) => {
            const channel = target()
            return (
              <RenameConversationDialog
                busy={props.channelBusy}
                initialTitle={channel.title}
                onClose={() => setRenaming(null)}
                onSave={(title) => props.onRenameChannel(channel, title)}
                open
              />
            )
          }}
        </Show>
      </Suspense>
    </>
  )
}
