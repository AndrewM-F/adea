import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamProviderOps } from '@adea-ai/types/roam/providers'
import type { RoamSearchOps } from '@adea-ai/types/roam/search'
import type { RoamSpendOps } from '@adea-ai/types/roam/spend'
import type { ChannelSummary } from '@adea-ai/types'
import { matchShortcut } from '@adea-ai/dev-view/shortcuts'
import { createApiClient } from '@adea-ai/api-client'
import {
  createEffect,
  createMemo,
  createSignal,
  flush,
  Loading,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { type ComponentProps } from '@solidjs/web'
import {
  keptData,
  useBoundMessageSend,
  useChannelActivityQuery,
  usePrefetchChannelMessages,
  useSettleTask,
  useChannelQuery,
  useTaskQuery,
} from '@adea-ai/data'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { useWorkspaceState, workspaceStore } from '@adea-ai/state'

import { focusDropped } from './keep-focus'
import { ConversationSurface } from './conversation-surface'
import { channelReadsUnread } from './conversation-read-state'
import { createMachineConnection } from './machine-connection'
import { createStoredNameSealing } from './stored-names'
import { settingsSectionHash } from './settings-section'
import { highlightSetting } from './settings-highlight'
import type { SettingsSearchEntry } from './settings-search'
import {
  machineSelection,
  octyRunsHere,
  publishThisMachineDevice,
  syncedLibrary,
} from './machine-selection'
import { syncedLibraryFromBridge } from './synced-bridge'
import { octyDefaultPayer } from './octy-payer'
import { startWhenIdle, whileLoaded } from './load-when-idle'
import type { TaskPayerRequest } from './task-agent-runner'
import { publishTaskRunNotes, publishTaskWaitingNotes, taskRunNote } from './task-run-notes'
import { taskWaitingNotes } from './task-waiting'
import { agentMemoryService } from './agent-memory-service'
import {
  agentModelProfilesService,
  createAgentWithModelProfile,
} from './agent-model-profiles-service'
import { externalAgentService } from './external-agent-labels'
import { setTaskReviewRequired, taskReviewRequired } from './task-review-preference'
import { TaskBoardSurface } from './task-board-surface'
import { channelLinkGone } from './channel-link'
import { nextUnlistedTask, unlistedTaskFailure, type UnlistedTask } from './unlisted-task'
import { useWorkspaceController } from './use-workspace-controller'
import { AgentSidebar, type WorkspaceNavHost } from './agent-sidebar'
import { agentChatChannel, conversationStranded } from './agent-view-surface'
import {
  changeAttachments,
  keepAttachments,
  keptHost,
  keptOpenings,
  keptTopic,
} from './composer-keep'
import {
  agentViewConversations,
  DEFAULT_DIRECT_TITLE,
  neighbourConversation,
} from './workspace-model'
import type { NewConversationStart } from './new-conversation'
import { createNewConversationIntake } from './new-conversation-intent'
import {
  NEW_CONVERSATION_DRAFT,
  newConversationDraftAfterStart,
  newConversationTitle,
} from './new-conversation-model'
import type { RoamAgentOps } from './roam/areas'
import type { RoamChatHost, RoamChatOps } from './roam/chat-host'
import { RoamPane } from './roam/pane-surface'
import { createReplacedChats, needsRoam } from './roam/replaced-chats'
import { RoamRouteProvider, type RoamRoute } from './roam/route'
import { createRoamHost, type RoamOpened } from './roam/session-host'
import {
  createPendingOpenings,
  openingRetryDraft,
  sendOpeningAway,
  type PendingOpening,
} from './pending-openings'
import { composerFailureMessage, WorkspaceSwitchedError } from './message-composer'
import { WorkspaceError } from './workspace-states'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { useViewActive, ViewActiveProvider } from './view-active'
import { createWorkspaceReadRecovery } from './workspace-read-recovery'
import { searchResultOpensAgentView } from './search-result-view'
import type { SearchResult } from './workspace-utility-dialogs'
import type { WorkspacePlatformServices } from './platform'
import type { WorkspaceView } from './workspace-view-toggle'
import { createNoticeToast, notifyError, notifyInfo } from '@adea-ai/app-ui/lib/notify'

// New conversation's empty chat loads when it is opened, off the chat route's static graph.
const NewConversationSurface = lazy(() =>
  import('./new-conversation').then((module) => ({ default: module.NewConversationSurface }))
)
// The lead provisioner is off the chat route's static graph: it loads when the
// Agents surface opens, and the chat route budget measures only static imports.
const WorkspaceLeadProvisioner = lazy(() =>
  import('./workspace-lead-provisioner').then((module) => ({
    default: module.WorkspaceLeadProvisioner,
  }))
)
// The Agents roster is off the chat route's static graph too: it loads when the
// Agents surface opens. The wrapper keeps the call site and its props unchanged.
const LazyAgentRoster = lazy(() =>
  import('./agent-roster').then((module) => ({ default: module.AgentRoster }))
)
function AgentRoster(props: ComponentProps<typeof LazyAgentRoster>) {
  return (
    <Loading fallback={<LoadingBar label="Loading agents" />}>
      <LazyAgentRoster {...props} />
    </Loading>
  )
}
// The Synced section opens sealed files and history, so its code loads only when it is opened.
const SyncedSurface = lazy(() =>
  import('./synced-surface').then((module) => ({ default: module.SyncedSurface }))
)
const RoamShellLink = lazy(() =>
  import('./roam/shell-link').then((module) => ({ default: module.RoamShellLink }))
)
const RoamSessionList = lazy(() =>
  import('./roam/session-list').then((module) => ({ default: module.RoamSessionList }))
)
// An Artifact opens over the pane from search or a message.
const OpenArtifact = lazy(() =>
  import('./artifact-detail').then((module) => ({ default: module.OpenArtifact }))
)
const ConversationDetailsDialog = lazy(
  () =>
    import('./conversation-details').then((module) => ({
      default: module.ConversationDetailsDialog,
    })),
  { dismiss: (props) => props.onClose() }
)
// The payer gate for a task Octy is about to start loads when one first asks.
const TaskPayerDialog = lazy(
  () => import('./task-payer-dialog').then((module) => ({ default: module.TaskPayerDialog })),
  { dismiss: (props) => props.onAnswer(false) }
)
const WorkspaceSearchDialog = lazy(
  () =>
    import('./workspace-utility-dialogs').then((module) => ({
      default: module.WorkspaceSearchDialog,
    })),
  { dismiss: (props) => props.onClose() }
)

type DialogId = 'conversation-search' | 'details' | 'search' | null

export type { WorkspaceNavHost } from './agent-sidebar'
export {
  LeadApprovalAuthorityProvider,
  type LeadApprovalAuthority,
} from './lead-approval-authority'
export { ViewActiveProvider } from './view-active'

export type WorkspaceDeepLink = Readonly<{
  channel?: string
  message?: string
  task?: string
  thread?: string
  workspace?: string
}>

const READ_MARK_NOTICE = 'read-mark-failed'

const setNewConversation = (open: boolean) => workspaceStore.getState().setNewConversationOpen(open)

/** Only the text that was sent is cleared; anything typed since stays. */
const clearStartedDraft = (created: boolean, start: NewConversationStart) => {
  const store = workspaceStore.getState()
  const nextDraft = newConversationDraftAfterStart(
    created,
    store.drafts[NEW_CONVERSATION_DRAFT] ?? '',
    start.submission.bodyText
  )
  if (nextDraft !== undefined) store.setDraft(NEW_CONVERSATION_DRAFT, nextDraft)
  if (!created) return
  keptHost.set(undefined)
  keptTopic.clear()
}

export function ConventionalWorkspaceShell(props: {
  /** Router-backed deep link state. Reactive, so links apply on SPA navigation. */
  deepLink?: () => WorkspaceDeepLink
  restoreFocusRef?: () => HTMLElement | undefined
  /** Render only the task board, full width with no workspace sidebar: the Kanban app. */
  taskBoardOnly?: boolean
  /**
   * Opens the standalone task board, when the host has one. Search results and
   * deep links to a Task go there; without it the board opens in place.
   */
  onOpenTaskBoard?: () => void
  /**
   * Opens a Project in the Dev view, when the host has one; a search result for a Project goes
   * there. Returns false when it cannot (no Dev view), and the Project's conversation opens.
   */
  onOpenProject?: (projectId: string) => boolean
  /**
   * Opens a Settings section somewhere other than the Settings dialog, when the host keeps it
   * elsewhere (Appearance, Terminal and Code live in the Appearance panel). Returns false for a
   * section the dialog shows.
   */
  onOpenSettingsSection?: (section: string) => boolean
  /** Called after a deep link applies — the host removes its params. */
  onConsumeDeepLink?: () => void
  /** Told which conversation is on screen, or none when it is left, covered or closed. */
  onConversationShown?: (channelId: string | undefined) => void
  /**
   * Reports whether this shell renders its bootstrap fallback (skeleton or
   * error) instead of the workspace with its contextual sidebar. Hosts with a
   * frame top bar hide the sidebar toggle while nothing it controls renders.
   */
  onBootstrapFallbackChange?: (fallback: boolean) => void
  onViewChange?: (view: WorkspaceView) => void
  /** The part of the host's address that names a Roam view, while Roam is on. */
  roamRoute?: RoamRoute
  reviewMachineApprovals?: (
    workspaceId: string
  ) => import('./machine-picker').MachineApprovalReview | undefined
  services?: WorkspacePlatformServices
  view?: WorkspaceView
  /**
   * The integrated frame's workspace switching. Without it the sidebar lists
   * the bootstrap workspaces and switches through the workspace store.
   */
  workspaceHost?: WorkspaceNavHost
}) {
  const services = () => props.services
  // False while the host keeps this view mounted behind another one.
  const active = useViewActive()
  const controller = useWorkspaceController(services()?.client)
  // On the desktop, this machine's lead takes the board's queued tasks (task-agent-runner.ts).
  // Octy runs for owners and admins only, so a member's machine takes none: each try would be
  // refused after opening one more empty conversation.
  const taskRunnerEnabled = () =>
    services()?.app?.platform === 'desktop' &&
    Boolean(services()?.client) &&
    !controller.activeWorkspace?.tasksReadOnly
  // Review before Completed is the runner's to apply, so the board offers it only beside the runner.
  const taskReview = { required: taskReviewRequired, onChange: setTaskReviewRequired }
  const boardReview = createMemo(() => (taskRunnerEnabled() ? taskReview : undefined))
  // A task Octy is about to start waits on the same payer gate as a chat turn: one request at a
  // time (the runner takes one task at a time), answered by the dialog below.
  const [payerRequest, setPayerRequest] = createSignal<
    Readonly<{ request: TaskPayerRequest; answer: (confirmed: boolean) => void }> | undefined
  >()
  const settleTask = useSettleTask()
  // Another workspace: a start still waiting on the gate is not confirmed.
  createEffect(
    () => controller.workspaceId,
    (workspaceId) => {
      const pending = untrack(payerRequest)
      if (pending && pending.request.workspaceId !== workspaceId) pending.answer(false)
    }
  )
  createEffect(
    () =>
      taskWaitingNotes(
        controller.tasks ?? [],
        controller.agents.find((agent) => agent.isWorkspaceLead)?.id,
        controller.activeWorkspace?.tasksReadOnly
          ? 'owner_or_admin'
          : taskRunnerEnabled()
            ? 'here'
            : 'own_computer'
      ),
    publishTaskWaitingNotes
  )
  onCleanup(() => publishTaskWaitingNotes(new Map()))
  const leadAgent = () => controller.agents.find((agent) => agent.isWorkspaceLead)
  startWhenIdle({
    wanted: () => taskRunnerEnabled() && Boolean(controller.workspaceId),
    load: () => import('./unattended-work'),
    start: ({ createOctyProactiveRunner, createTaskAgentRunner }) => {
      createTaskAgentRunner({
        client: services()?.client ?? createApiClient(),
        enabled: taskRunnerEnabled,
        workspaceId: () => controller.workspaceId,
        tasks: () => controller.tasks,
        lead: () => controller.agents.find((agent) => agent.isWorkspaceLead),
        review: taskReviewRequired,
        takesLeadTurns: (channelId) => {
          const channel = controller.channels.find(({ id }) => id === channelId)
          return channel && channel.kind === 'direct_agent'
        },
        conversationSequence: (channelId) =>
          controller.readState.find((entry) => entry.channelId === channelId)
            ?.latestTopLevelSequence,
        userId: () => sessionIdentity(),
        refresh: controller.refreshTasks,
        settle: settleTask,
        onConversation: controller.refreshChannels,
        onNotes: publishTaskRunNotes,
        // The task's turn asks for the workspace's lead model and payer, as a chat turn on "Default".
        modelSelections: async (workspaceId, key) => {
          const client = services()?.client
          if (!client) return undefined
          const { createLeadModelRequestResolver } = await import('./lead-chat')
          return createLeadModelRequestResolver(client).resolve(workspaceId, key, {}, () => true)
        },
        payer: octyDefaultPayer,
        confirmPayer: (request) =>
          new Promise<boolean>((resolve) => {
            setPayerRequest({
              request,
              answer: (confirmed) => {
                setPayerRequest(undefined)
                resolve(confirmed)
              },
            })
          }),
        // Kanban cards queued for Octy are unattended starts: they wait while its background work is
        // paused (adea#442).
        backgroundHold: () => {
          const automations = services()?.automations
          if (!automations?.background) return undefined
          return (workspaceId, lead) =>
            automations.background?.(workspaceId, { id: lead.id, lead: true }) ??
            Promise.reject(new Error('automations_unsupported'))
        },
      })
      // Octy's morning brief and check-ins (adea#446): built-in automations on this machine's host,
      // whose finished runs post in Octy's own conversation while its background work is on.
      createOctyProactiveRunner({
        client: services()?.client ?? createApiClient(),
        automations: () => services()?.automations,
        enabled: taskRunnerEnabled,
        workspaceId: () => controller.workspaceId,
        lead: leadAgent,
        channelId: () => {
          const lead = leadAgent()
          return lead
            ? controller
                .navigation()
                .directAgentChannels.find((channel) => channel.agentId === lead.id)?.id
            : undefined
        },
        backgroundHold: () => {
          const automations = services()?.automations
          if (!automations?.background) return undefined
          return (workspaceId, lead) =>
            automations.background?.(workspaceId, { id: lead.id, lead: true }) ??
            Promise.reject(new Error('automations_unsupported'))
        },
      })
    },
  })
  const prefetchChannelMessages = usePrefetchChannelMessages(
    services()?.client ?? createApiClient(),
    () => controller.workspaceId
  )
  const [dialog, setDialog] = createSignal<DialogId>(null)
  // The search palette's code is fetched once the view is idle, so the first
  // Ctrl+K opens without waiting on its chunk. The other dialogs stay on demand.
  onSettled(() => {
    const idle = globalThis.requestIdleCallback
    if (idle) {
      const handle = idle(() => void WorkspaceSearchDialog.preload(), { timeout: 5_000 })
      return () => globalThis.cancelIdleCallback?.(handle)
    }
    const handle = setTimeout(() => void WorkspaceSearchDialog.preload(), 2_000)
    return () => clearTimeout(handle)
  })
  // New conversation shows an empty chat in place of the selected one until its first message is
  // sent. The flag lives in the workspace store so the Tasks panel beside the chat follows it.
  const newConversation = useWorkspaceState((state) => state.newConversationOpen)
  // The Agent a new conversation starts addressed to (an Agent card's Open chat); none means the
  // composer's own default. A new object each time, so asking for the same Agent again still
  // replaces a pick made in the composer since.
  const [newConversationStart, setNewConversationStart] = createSignal<{ agentId?: string }>({})
  // Opening messages live here, not in the conversation view, until the server acknowledges them.
  const openings = createPendingOpenings({
    saved: keptOpenings,
    giveBack: ({ channelId, submission }) => {
      const drafts = workspaceStore.snapshot().drafts
      const draft = openingRetryDraft(drafts[channelId] ?? '', submission)
      if (draft === undefined) return drafts[channelId]?.trim() === submission.bodyText
      keepAttachments(channelId, submission.artifactIds)
      workspaceStore.getState().setDraft(channelId, draft)
      return true
    },
  })
  onSettled(() => openings.restore())
  const [online, setOnline] = createSignal(true)
  // Every pick counts, so choosing the result already shown takes the reader back to it.
  const [searchTargetMessageId, setSearchTargetMessageId] = createSignal<string | null>(null, {
    equals: false,
  })
  // The Artifact opened over the pane, in the workspace it was opened in: a switch leaves it behind.
  const [openedArtifact, setOpenedArtifact] = createSignal<Readonly<{
    id: string
    workspaceId: string | undefined
  }> | null>(null)
  const selectedArtifactId = () => {
    const opened = openedArtifact()
    return opened && opened.workspaceId === controller.workspaceId ? opened.id : null
  }
  const setSelectedArtifactId = (id: string | null) =>
    setOpenedArtifact(id === null ? null : { id, workspaceId: controller.workspaceId })
  const chatSurface = useWorkspaceState((state) => state.activeSurface)
  const chatShown = () => !props.taskBoardOnly
  // Latches: once a side has shown it stays mounted.
  const chatMounted = createMemo((mounted?: boolean) => Boolean(mounted) || chatShown())
  const boardMounted = createMemo((mounted?: boolean) => Boolean(mounted) || !chatShown())
  // A kept side is inactive while the other shows: its read marks, polling and shortcuts stop.
  const chatActive = () => active() && chatShown()
  const boardActive = () => active() && !chatShown()
  const roamHost = createRoamHost({
    roam: () => services()?.roam as unknown as RoamConnection<RoamAgentOps> | undefined,
    workspaceId: () => controller.workspaceId,
    onAsked: () => showRoam(),
    mayReopen: chatShown,
  })
  const selectedChannelId = useWorkspaceState((state) => state.selectedChannelId)
  const drafts = useWorkspaceState((state) => state.drafts)
  const replaced = createReplacedChats({
    client: () => controller.client,
    workspaceId: () => controller.workspaceId,
    roam: () =>
      roamHost.roam() as unknown as RoamConnection<RoamProviderOps & RoamSpendOps> | undefined,
    open: () =>
      chatSurface() === 'conversation' && !newConversation() && !roamHost.opened()
        ? selectedChannelId()
        : undefined,
    drafts,
    lead: () => leadAgent()?.id,
    tasks: () => controller.tasks,
  })
  // Agent view's own list: what Roam replaced is under Earlier conversations.
  const listedConversations = createMemo(() => {
    const all = controller.navigation()
    return replaced.on()
      ? {
          ...all,
          directAgentChannels: all.directAgentChannels.filter((channel) => !replaced.has(channel)),
        }
      : all
  })
  type Surface = 'agents' | 'conversation' | 'synced' | 'tasks'
  const setSurface = (surface: Surface) => {
    roamHost.open(undefined)
    showSurface(surface)
  }
  const showSurface = (surface: Surface) => {
    if (props.taskBoardOnly && surface === 'tasks') return
    if (surface === 'tasks' && props.onOpenTaskBoard) {
      props.onOpenTaskBoard()
      return
    }
    if (surface !== 'conversation') setNewConversation(false)
    workspaceStore.getState().setActiveSurface(surface)
    if (props.taskBoardOnly) props.onViewChange?.('agent')
  }
  const showRoam = () => {
    setNewConversation(false)
    setSurface('conversation')
  }
  const markEverythingRead = async () => {
    await Promise.all([controller.readStateActions.markAllRead(), roamHost.markAllRead()])
  }
  const openRoam = (opened: RoamOpened) => {
    showRoam()
    roamHost.open(opened)
  }
  // On the desktop the shell reads the sync log with this machine's own key; the browser reads it
  // with its approved relay session.
  const desktopSynced = createMemo(() => {
    const bridge = props.services?.deviceSync?.synced
    return bridge ? syncedLibraryFromBridge(bridge) : undefined
  })
  const globalPanel = useWorkspaceState((state) => state.globalPanel)
  const mobileSidebarOpen = useWorkspaceState((state) => state.mobileSidebarOpen)
  const selectedTaskId = useWorkspaceState((state) => state.selectedTaskId)
  const threadRootMessageId = useWorkspaceState((state) => state.threadRootMessageId)
  // An accessor, not a conditional in the prop: a composer reads its draft from the send
  // handler, and a conditional prop compiles to a new memo on every read, which outside a root is
  // never disposed.
  const selectedDraft = () => {
    const channelId = selectedChannelId()
    return channelId ? (drafts()[channelId] ?? '') : ''
  }
  const selectedThreadDraft = () => {
    const rootId = threadRootMessageId()
    return rootId ? (drafts()[`thread:${rootId}`] ?? '') : ''
  }
  // A copied prompt link (adea#398) names the host's shareable origin; a browser window its own.
  const promptLinkUrl = () =>
    services()?.promptLinks?.webUrl ??
    (services()?.app?.platform === 'desktop' || typeof window === 'undefined'
      ? undefined
      : (payload: string) => `${window.location.origin}/#prompt/v1/${payload}`)
  const sessionRotated = () => keptData(controller.bootstrap)?.sessionRotated ?? false
  // Nothing on screen is blocked by it, so it is a toast the person closes, not a bar across
  // the top of the view.
  createNoticeToast(() => sessionRotated() && 'Your previous session wasn’t recognized', {
    key: 'workspace-session-rotated',
    tone: 'warning',
    description: 'You’re in a new temporary workspace. Switch back from the workspace menu.',
    persistent: true,
  })
  const sessionIdentity = () => keptData(controller.bootstrap)?.principal.userId

  createMachineConnection({
    client: controller.client,
    workspaceId: () => controller.workspaceId,
    userId: sessionIdentity,
    ...(props.services?.selfRelaySession
      ? { selfRelaySession: props.services.selfRelaySession }
      : {}),
  })
  createStoredNameSealing({
    client: controller.client,
    workspaceId: () => (props.services?.selfRelaySession ? controller.workspaceId : undefined),
  })
  // Which of the workspace's machines this computer is, so the machine pill can offer "Use this
  // computer" when the workspace's choice cannot run Octy. A browser has no such machine.
  createEffect(
    () => controller.workspaceId,
    (workspaceId) => {
      const read = props.services?.relayApprovals?.thisDevice
      if (!workspaceId || !read) return
      let live = true
      void read(workspaceId)
        .then((device) => live && publishThisMachineDevice(workspaceId, device?.deviceId ?? null))
        .catch(() => undefined)
      return () => {
        live = false
      }
    }
  )

  // Exactly the render condition of the fallback mains below: while it holds,
  // no contextual sidebar is mounted, so a frame top bar has nothing for its
  // sidebar toggle to control.
  createEffect(
    () =>
      controller.bootstrap.isPending ||
      controller.bootstrapFailed ||
      !controller.persistenceReady ||
      !(controller.activeWorkspace && controller.workspaceId),
    (fallback) => {
      props.onBootstrapFallbackChange?.(fallback)
    }
  )

  // Every message the window hears of moves this cue, so the carrier reads chats only then.
  const messageActivity = useChannelActivityQuery(() => controller.workspaceId)
  // Agents that live with a provider, linked from this desktop in a signed-in workspace: this
  // window delivers their messages and posts their answers while the workspace is open here.
  createEffect(
    () => [controller.client, controller.workspaceId] as const,
    ([client, workspaceId]) => {
      if (!workspaceId || client.hasLocalAgent(workspaceId)) return
      if (!client.canLinkExternalAgents(workspaceId)) return
      return whileLoaded(
        () => import('./external-agent-carrier'),
        ({ startExternalAgentCarrier }) =>
          startExternalAgentCarrier({
            client,
            workspaceId,
            channels: () => untrack(() => controller.channels),
            agents: () => untrack(() => controller.agents),
            latestSequence: (channelId) =>
              untrack(
                () =>
                  controller.readState.find((entry) => entry.channelId === channelId)
                    ?.latestTopLevelSequence
              ),
            activity: () => untrack(() => messageActivity.dataUpdatedAt),
          })
      )
    }
  )

  createEffect(
    () =>
      [
        controller.client,
        controller.workspaceId,
        controller.agents
          .flatMap(({ id, external }) => (external?.state === 'pending' ? [id] : []))
          .join(' '),
      ] as const,
    ([client, workspaceId, waiting]) => {
      if (!workspaceId || !waiting || !client.canLinkExternalAgents(workspaceId)) return
      return whileLoaded(
        () => import('./external-agent-carrier'),
        ({ watchWaitingLinks }) =>
          watchWaitingLinks({
            client,
            workspaceId,
            agentIds: waiting.split(' '),
            onAnswered: () => void controller.refreshAgents(),
          })
      )
    }
  )

  const replacedChat = (channelId: string | null | undefined) =>
    replaced.has(controller.channels.find(({ id }) => id === channelId))
  /** A chat that Roam replaced, to read. */
  const openEarlier = (channelId: string, message?: string) => {
    setSelectedArtifactId(null)
    openRoam({
      kind: 'section',
      section: 'earlier',
      item: { id: channelId, ...(message ? { message } : {}) },
    })
    if (window.matchMedia('(max-width: 48rem)').matches)
      workspaceStore.getState().setMobileSidebarOpen(false)
  }
  const startInRoam = (text: string) => {
    setSelectedArtifactId(null)
    openRoam({ kind: 'new', ...(text.trim() ? { text } : {}) })
  }

  const selectChannel = (channelId: string, projectId?: string) => {
    if (replacedChat(channelId)) return openEarlier(channelId)
    setNewConversation(false)
    setSelectedArtifactId(null)
    setSearchTargetMessageId(null)
    controller.selectChannel(channelId, projectId)
    setSurface('conversation')
    // Selecting a conversation collapses the drawer only on narrow
    // viewports; at wider widths the sidebar stays as the user left it.
    if (window.matchMedia('(max-width: 48rem)').matches)
      workspaceStore.getState().setMobileSidebarOpen(false)
  }

  // From the shortcut or the search palette, where the sidebar's own error may not be on screen.
  const markAllRead = () =>
    void markEverythingRead().catch(() =>
      notifyError('Unread conversations could not be marked as read.', { key: READ_MARK_NOTICE })
    )

  const openNewConversation = (agentId?: string) => {
    if (replaced.startsWith(agentId)) {
      // What was typed for it comes along, such as the text of a prompt link.
      const store = workspaceStore.getState()
      startInRoam(store.drafts[NEW_CONVERSATION_DRAFT] ?? '')
      store.setDraft(NEW_CONVERSATION_DRAFT, '')
      if (window.matchMedia('(max-width: 48rem)').matches) store.setMobileSidebarOpen(false)
      return
    }
    setNewConversationStart({ agentId })
    setSelectedArtifactId(null)
    setSearchTargetMessageId(null)
    setSurface('conversation')
    setNewConversation(true)
    if (window.matchMedia('(max-width: 48rem)').matches)
      workspaceStore.getState().setMobileSidebarOpen(false)
  }
  // Virtual view's New conversation and a prompt link's draft arrive here once the Agent view is
  // showing and has its workspace. An empty chat and a handed-over first message belong to the
  // workspace they were started in, so a switch to another workspace closes them.
  createNewConversationIntake({
    workspaceId: () => controller.workspaceId,
    open: openNewConversation,
    onWorkspaceSwitch: () => {
      setNewConversation(false)
      openings.clear()
    },
  })
  // Agent view's conversation page shows only a conversation the person opened: with none
  // selected, the selected one gone, or only a project conversation the workspace picked on its own
  // (launch, restore, workspace switch), it shows the Agents page.
  const stranded = () =>
    conversationStranded({
      surface: chatSurface(),
      newConversation: newConversation(),
      selectedChannelId: selectedChannelId(),
      openedChannelId: controller.openedChannelId,
      channelsLoaded: controller.channelsLoaded,
      channels: controller.channels,
    })
  createEffect(stranded, (isStranded) => {
    // Not a choice of the person's: a Roam conversation that a reload opens again still may.
    if (isStranded && !untrack(roamHost.opened)) showSurface('agents')
  })
  // Selected elsewhere (Virtual view, the last time) or before Roam was on.
  const selectedReplaced = () =>
    chatSurface() === 'conversation' && replacedChat(selectedChannelId())
  createEffect(
    () =>
      selectedReplaced() && !newConversation() && !roamHost.opened() && !roamHost.reopening()
        ? selectedChannelId()
        : undefined,
    (channelId) => {
      if (channelId) openEarlier(channelId)
    }
  )
  /**
   * The conversation on screen. One stays selected underneath the other pages, a new chat and a Pi
   * Roam session.
   */
  const shownConversation = () =>
    chatShown() &&
    chatSurface() === 'conversation' &&
    !newConversation() &&
    !stranded() &&
    !roamHost.opened()
      ? controller.selectedChannel
      : undefined
  createEffect(
    () => (active() ? shownConversation()?.id : undefined),
    (channelId) => {
      props.onConversationShown?.(channelId)
    }
  )
  onCleanup(() => props.onConversationShown?.(undefined))
  // Deleted conversations stay in the list through their Undo: nothing here offers one as open.
  const [deletingIds, setDeletingIds] = createSignal<ReadonlySet<string>>(new Set())
  const notDeleted = (channels: readonly ChannelSummary[]) =>
    channels.filter(({ id }) => !deletingIds().has(id))
  // The details close with their conversation, or they would open again over the next one.
  createEffect(
    () => dialog() === 'details' && !controller.selectedChannel,
    (gone) => {
      if (gone) setDialog(null)
    }
  )
  /** An Agent card's Open chat: its ongoing conversation, or a new one addressed to it. */
  const openAgentChat = async (agentId: string) => {
    // Before the list has loaded there is no telling whether the Agent has a conversation.
    const channels = await controller.loadedChannels()
    // The list could not be read, or the person has gone elsewhere meanwhile.
    if (!channels || chatSurface() !== 'agents') return
    const ongoing = agentChatChannel(notDeleted(channels), agentId)
    if (ongoing && !replaced.has(ongoing)) {
      selectChannel(ongoing.id)
      return
    }
    openNewConversation(agentId)
  }
  const onAgentsPage = () => chatShown() && chatSurface() === 'agents'
  let openingChannelId = ''
  const bindOpeningSend = useBoundMessageSend(
    () => controller.client,
    () => controller.workspaceId ?? '',
    () => openingChannelId
  )
  /** Sends a new conversation's first message without opening it: the person has gone elsewhere. */
  const sendAway = (channel: ChannelSummary, opening: PendingOpening) => {
    openings.taken(channel.id)
    openingChannelId = channel.id
    const agent = controller.agents.find(({ id }) => id === channel.agentId)
    sendOpeningAway({
      agent,
      channel,
      client: controller.client,
      current: () => controller.workspaceId === channel.workspaceId,
      opening,
      post: bindOpeningSend(),
    }).then(
      () => openings.settle(channel.id),
      (error: unknown) => {
        openings.failed(channel.id)
        const switched = controller.workspaceId !== channel.workspaceId
        notifyError(composerFailureMessage(switched ? new WorkspaceSwitchedError() : error), {
          key: `composer-not-sent:${channel.id}`,
          description: agent?.name ?? channel.title,
        })
      }
    )
  }
  /** What a first message asks for: the same on a retry, a restart between them included. */
  const topicFor = ({ agentId, submission }: NewConversationStart) => {
    // The composer keeps one key per unchanged message, so a retry after a lost answer reuses it
    // and cannot open a second conversation.
    const requestId = `topic:${submission.idempotencyKey}`
    return {
      requestId,
      // An Agent's first conversation is its main one, listed under its name and reopened by Open
      // chat; later ones are topics named after their first message.
      title: keptTopic.title(requestId, () =>
        agentChatChannel(notDeleted(controller.channels), agentId)
          ? newConversationTitle(submission.bodyText)
          : DEFAULT_DIRECT_TITLE
      ),
    }
  }
  let chatHost: RoamChatHost | undefined
  /** Whether the conversation started on Pi Roam, in the workspace of an account that has it on. Off,
   * nothing of it is loaded or asked. This computer's own workspace has one rule for all its chats:
   * replaced-chats.ts. */
  const startOnRoam = async (start: NewConversationStart, left: () => boolean) => {
    const { workspaceId } = controller
    const roam = roamHost.roam()
    if (!roam || !workspaceId || replaced.own()) return false
    // Another paired machine may run Octy; its chats stay with it.
    if (!octyRunsHere(workspaceId)) return false
    const { createChatHost } = await import('./roam/chat-host')
    chatHost ??= createChatHost(undefined, keptHost)
    const stayed = () => controller.workspaceId === workspaceId
    const started = await chatHost
      .start(workspaceId, roam as unknown as RoamConnection<RoamChatOps>, start)
      .catch((error: unknown) => {
        throw stayed() ? error : new WorkspaceSwitchedError()
      })
    // The workspace changed meanwhile: nothing may start in the one now shown.
    if (!stayed()) {
      if (started) return true
      throw new WorkspaceSwitchedError()
    }
    if (!started) return false
    clearStartedDraft(true, start)
    // Who has gone elsewhere finds it in the list. Not left, the page already shows; if it is kept
    // behind Kanban, Kanban stays.
    if (!left() && roamHost.roam()) {
      setNewConversation(false)
      roamHost.open({ kind: 'session', ...started })
    }
    return true
  }
  const startConversation = async (start: NewConversationStart, left: () => boolean) => {
    if (!start.groupAgentIds && replaced.startsWith(start.agentId)) {
      // Roam has models, folders and files of its own, so the person sends it there.
      startInRoam(start.submission.bodyText)
      workspaceStore.getState().setDraft(NEW_CONVERSATION_DRAFT, '')
      if (start.submission.artifactIds.length)
        notifyInfo('Add your files again', {
          description: 'This conversation runs on Pi Roam, which takes its own copy.',
        })
      return
    }
    // On by default, Roam is downloaded once a chat needs it. This one does not wait for it.
    if (replaced.own() && needsRoam(start))
      void services()
        ?.roamHost?.('begin')
        .catch(() => {})
    if (await startOnRoam(start, left)) return
    const home = controller.workspaceId
    const channel = await (
      start.groupAgentIds
        ? controller.startGroup(start.groupAgentIds, {
            requestId: `group:${start.submission.idempotencyKey}`,
            title: newConversationTitle(start.submission.bodyText),
          })
        : controller.startAgentTopic(
            start.agentId,
            {
              ...topicFor(start),
              ...(start.projectId ? { projectId: start.projectId } : {}),
            },
            () => !left()
          )
    ).catch((error: unknown) => {
      throw controller.workspaceId === home ? error : new WorkspaceSwitchedError()
    })
    // Nothing returned means the workspace, or who is in it, changed while the topic was created:
    // the message has not gone, so the person is told. In the same workspace the draft stays, and
    // sending it again asks for the same conversation.
    if (!channel)
      throw controller.workspaceId === home
        ? new Error('Who is in the workspace changed before the message was sent.')
        : new WorkspaceSwitchedError()
    clearStartedDraft(true, start)
    changeAttachments(NEW_CONVERSATION_DRAFT, (ids) =>
      ids.filter((id) => !start.submission.artifactIds.includes(id))
    )
    const opening = {
      channelId: channel.id,
      requestedChoices: start.requestedChoices,
      submission: start.submission,
      fromKeyboard: document.activeElement?.matches(':focus-visible') ?? false,
    }
    openings.start(opening)
    // A group's first message addresses its Agents from its own view, so a group still opens.
    if (left() && !start.groupAgentIds) {
      sendAway(channel, opening)
      return
    }
    setNewConversation(false)
    // Not left, the page already shows; if it is kept behind Kanban, Kanban stays.
    if (left()) setSurface('conversation')
  }

  // Opening another surface from inside the main pane (an Agent card's Open chat, a message's task)
  // takes the pressed control away: the pane keeps the keyboard's place.
  let mainPane: HTMLElement | undefined
  createEffect(
    () => {
      void chatSurface()
      // The page still shows the surface being left here.
      return untrack(() => ({ held: mainPane?.contains(document.activeElement) === true }))
    },
    ({ held }) => {
      if (held && focusDropped()) mainPane?.focus()
    }
  )

  createEffect(
    // Settings is the host's shared dialog; the shell owns only search. The host asks for it from
    // any view, and the palette opens over that view even while this shell is kept hidden.
    () => globalPanel() === 'search',
    (requested) => {
      if (!requested) return
      setDialog('search')
      workspaceStore.getState().setGlobalPanel(null)
    }
  )

  onSettled(() => {
    // Captures setOnline from the component scope.
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const updateOnlineStatus = () => setOnline(navigator.onLine)
    updateOnlineStatus()
    window.addEventListener('online', updateOnlineStatus)
    window.addEventListener('offline', updateOnlineStatus)
    return () => {
      window.removeEventListener('online', updateOnlineStatus)
      window.removeEventListener('offline', updateOnlineStatus)
    }
  })

  // Escape closes the thread or file only when nothing above it took the key: a dialog or menu
  // closing itself, or an input method cancelling its composition. So it waits for them, on the
  // way back up.
  const onEscape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || !active()) return
    if (threadRootMessageId()) workspaceStore.getState().setThreadRootMessageId(null)
    if (selectedArtifactId()) setSelectedArtifactId(null)
  }
  onSettled(() => {
    // Captures the shell's dialog and pane signals from the component scope.
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const onKeyDown = (event: KeyboardEvent) => {
      // A hidden view's shortcuts (search, mark read, next channel) stay off.
      if (!active()) return
      const editableTarget =
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        (event.target instanceof HTMLElement && event.target.isContentEditable)
      const targetDialog =
        event.target instanceof HTMLElement
          ? event.target.closest('[role="dialog"], [role="alertdialog"]')
          : null
      const targetInOpenDialog = targetDialog?.hasAttribute('data-open') === true
      const targetInClosingDialog =
        dialog() === null && targetDialog !== null && !targetInOpenDialog
      const editable = editableTarget && !targetInClosingDialog
      if (!event.defaultPrevented && matchShortcut(event, 'app.search')) {
        event.preventDefault()
        setDialog('search')
      }
      // The rest act on the conversation, which an open dialog covers. The narrow window's sheet
      // shows the list they walk.
      if (targetInOpenDialog && !targetDialog?.querySelector('.workspace-agent-sidebar')) return
      if (matchShortcut(event, 'agent.search-conversation') && shownConversation() && !editable) {
        event.preventDefault()
        setDialog('conversation-search')
      }
      if (matchShortcut(event, 'agent.mark-all-read')) {
        event.preventDefault()
        markAllRead()
      }
      const markedUnread = matchShortcut(event, 'agent.mark-unread')
        ? shownConversation()
        : undefined
      if (markedUnread) {
        event.preventDefault()
        controller.readStateActions
          .markChannel({ action: 'unread', channelId: markedUnread.id })
          .catch(() =>
            notifyError('The conversation could not be marked unread.', { key: READ_MARK_NOTICE })
          )
      }
      if (matchShortcut(event, 'agent.focus-composer')) {
        event.preventDefault()
        document.querySelector<HTMLTextAreaElement>('textarea[id^="composer-"]')?.focus()
      }
      const channelMove = [
        matchShortcut(event, 'agent.channel-previous'),
        matchShortcut(event, 'agent.channel-next'),
      ].some(Boolean)
      if (channelMove && !editable) {
        // The sidebar's own list and order, so the keys walk what is on screen.
        const shown = agentViewConversations(
          listedConversations(),
          controller.agents,
          controller.readState
        )
        const next = neighbourConversation(
          notDeleted([...shown.direct, ...shown.group]),
          selectedChannelId(),
          matchShortcut(event, 'agent.channel-next') ? 1 : -1
        )
        if (next) {
          event.preventDefault()
          selectChannel(next.id)
        }
      }
    }
    // Capture workspace shortcuts before a portalled dialog's focus trap can
    // stop propagation while it restores focus after closing.
    window.addEventListener('keydown', onKeyDown, { capture: true })
    window.addEventListener('keydown', onEscape)
    return () => {
      window.removeEventListener('keydown', onKeyDown, { capture: true })
      window.removeEventListener('keydown', onEscape)
    }
  })

  // Deep links are read through the host's accessor when one is provided —
  // reactive to router search, so links apply on SPA navigation, not just at
  // mount. The URL fallback covers hosts without a router.
  const deepLinkQuery = (): WorkspaceDeepLink => {
    if (props.deepLink) return props.deepLink()
    const query = new URLSearchParams(window.location.search)
    return {
      channel: query.get('channel') ?? undefined,
      message: query.get('message') ?? undefined,
      task: query.get('task') ?? undefined,
      thread: query.get('thread') ?? undefined,
      workspace: query.get('workspace') ?? undefined,
    }
  }
  // The list holds the workspace's newest tasks; an older one the person opened, or a link names, is
  // read by itself and joins the board.
  const unlistedTask = createMemo((previous?: UnlistedTask) => {
    const query: WorkspaceDeepLink = active() ? deepLinkQuery() : {}
    const linked =
      !query.workspace || query.workspace === controller.workspaceId ? query.task : undefined
    return nextUnlistedTask(
      previous,
      linked ?? selectedTaskId() ?? undefined,
      controller.tasksLoaded ? controller.tasks : undefined
    )
  })
  const unlistedTaskRead = useTaskQuery(
    services()?.client ?? createApiClient(),
    () => controller.workspaceId,
    () => (unlistedTask()?.read ? unlistedTask()?.id : undefined)
  )
  const readTask = () => {
    const task = unlistedTask()?.read ? keptData(unlistedTaskRead)?.task : undefined
    return task?.id === unlistedTask()?.id ? task : undefined
  }
  const boardTasks = createMemo(() => {
    const tasks = controller.tasks
    const task = readTask()
    if (!task || task.lifecycleState === 'archived') return tasks
    return tasks.some(({ id }) => id === task.id) ? tasks : [task, ...tasks]
  })
  // The list holds the active conversations: a link to any other is read by itself, once the list
  // is in, to tell one that is gone from one the list has yet to show.
  const unlistedChannelRead = useChannelQuery(
    services()?.client ?? createApiClient(),
    () => controller.workspaceId,
    () => {
      const query: WorkspaceDeepLink = active() ? deepLinkQuery() : {}
      if (!query.channel || !controller.channelsLoaded) return undefined
      if (query.workspace && query.workspace !== controller.workspaceId) return undefined
      return controller.channels.some(({ id }) => id === query.channel) ? undefined : query.channel
    }
  )
  const consumeDeepLink = () => {
    if (props.onConsumeDeepLink) {
      props.onConsumeDeepLink()
      return
    }
    const url = new URL(window.location.href)
    for (const key of ['channel', 'thread', 'message', 'task', 'workspace'])
      url.searchParams.delete(key)
    window.history.replaceState(null, '', url)
  }
  // A linked conversation the list does not name: the list may be older than the conversation, so it
  // is read once more before the link is called stale. After a failed read the link waits for the
  // next answered one.
  let linkLookup: string | undefined
  let lookingUpLink = false
  const lookUpLinked = async (channelId: string, readAt: number): Promise<void> => {
    const lookup = `${channelId} ${readAt}`
    if (lookingUpLink || linkLookup === lookup) return
    linkLookup = lookup
    lookingUpLink = true
    const listed = await controller.rereadChannels().finally(() => {
      lookingUpLink = false
    })
    const query: WorkspaceDeepLink = untrack(() => (active() ? deepLinkQuery() : {}))
    // Another link came while this one was looked up.
    if (query.channel && query.channel !== channelId)
      return lookUpLinked(query.channel, controller.channelsReadAt)
    if (!listed) return
    linkLookup = undefined
    if (!query.channel || listed.some(({ id }) => id === channelId)) return
    if (query.workspace && query.workspace !== controller.workspaceId) return
    notifyError('This conversation is no longer available', { key: 'conversation-link' })
    consumeDeepLink()
  }
  createEffect(
    () =>
      // A hidden view leaves links to the one showing; it applies them when shown.
      active()
        ? {
            query: deepLinkQuery(),
            workspaceId: controller.workspaceId,
            channels: controller.channels,
            channelsLoaded: controller.channelsLoaded,
            channelsReadAt: controller.channelsReadAt,
            tasks: boardTasks(),
            taskFailure: unlistedTask()?.read
              ? unlistedTaskFailure({
                  error: unlistedTaskRead.error,
                  isError: unlistedTaskRead.isError,
                  lifecycleState: readTask()?.lifecycleState,
                })
              : undefined,
            channelGone: channelLinkGone({
              error: unlistedChannelRead.error,
              lifecycleState: keptData(unlistedChannelRead)?.channel.lifecycleState,
            }),
            // Which chats Roam replaced shows only once the agents are read.
            waiting: replaced.on() && !replaced.known(),
          }
        : undefined,
    (input) => {
      if (!input) return
      const {
        query,
        workspaceId,
        channels,
        channelsLoaded,
        channelGone,
        tasks,
        taskFailure,
        waiting,
      } = input
      // A link to another workspace the member belongs to (an accepted
      // invitation opens `/?workspace=<id>`) switches to it first; an unknown id
      // is ignored by selectWorkspace.
      if (query.workspace && workspaceId && query.workspace !== workspaceId) {
        controller.selectWorkspace(query.workspace)
        return
      }
      if (!workspaceId) return
      if (query.workspace && query.workspace !== workspaceId) return
      const channelId = query.channel
      const taskId = query.task
      if (channelId && !channelsLoaded) return
      if (!channelId && !taskId && query.workspace) {
        // A workspace-only link has nothing further to select.
      } else if (channelId && channels.some(({ id }) => id === channelId)) {
        if (waiting) return
        const channel = channels.find(({ id }) => id === channelId)!
        if (replaced.has(channel)) openEarlier(channel.id, query.message)
        else {
          selectChannel(channel.id, channel.projectId)
          workspaceStore.getState().setThreadRootMessageId(query.thread ?? null)
          setSearchTargetMessageId(query.message ?? null)
        }
      } else if (taskId && tasks.some(({ id }) => id === taskId)) {
        workspaceStore.getState().setSelectedTaskId(taskId)
        setSurface('tasks')
      } else if (channelId && !taskId && channelGone) {
        notifyError('This conversation is no longer available', { key: 'channel-link' })
      } else if (taskId && !channelId && taskFailure) {
        notifyError(taskFailure, { key: 'task-link' })
      } else {
        if (channelId) void lookUpLinked(channelId, input.channelsReadAt)
        return
      }
      // Consume the deep link: it applies once. Leaving the params in the URL
      // would re-select the stale destination every time the channel list
      // changes and re-runs this effect.
      consumeDeepLink()
    }
  )

  const selectSearchResult = (result: SearchResult, setting?: SettingsSearchEntry) => {
    // The palette opened over another view: a result that lives in Agent view brings it forward.
    // Settings, a Dev project and Mark all read stay where the person is.
    if (!active() && searchResultOpensAgentView(result)) props.onViewChange?.('agent')
    if (result.kind === 'settings') {
      if (!setting) {
        workspaceStore.getState().setGlobalPanel('settings')
        return
      }
      if (props.onOpenSettingsSection?.(setting.section)) return
      // The section opens through its link, the way every other entry point reaches it; the row
      // is marked once the section has loaded.
      workspaceStore.getState().setGlobalPanel('settings')
      // Opening Settings writes the open section's link; let that write land first, so the link
      // to this setting's section (whose hashchange arrives later) is the one that stays.
      flush()
      if (window.location.hash !== settingsSectionHash(setting.section))
        window.location.hash = settingsSectionHash(setting.section)
      if (setting.flash) highlightSetting(setting.label, setting.section)
      return
    }
    if (result.kind === 'action' && result.id === 'mark-all-read') {
      markAllRead()
      return
    }
    if (result.kind === 'app-command') {
      result.run()
      return
    }
    if (result.kind === 'session-command') {
      // Its session is still open behind the board.
      if (props.taskBoardOnly) props.onViewChange?.('agent')
      result.run()
      return
    }
    if (result.kind === 'roam-session' || result.kind === 'roam-message') {
      openRoam({ kind: 'session', ...result.target })
      return
    }
    if (result.kind === 'channel') return selectChannel(result.id)
    if (result.kind === 'project') {
      if (props.onOpenProject?.(result.id)) return
      if (!active()) props.onViewChange?.('agent')
      const item = controller.navigation().projects.find(({ project }) => project.id === result.id)
      if (item?.selectionChannelId) selectChannel(item.selectionChannelId, item.project.id)
      return
    }
    if (result.kind === 'agent') {
      setSelectedArtifactId(null)
      workspaceStore.getState().setSelectedAgentId(result.id)
      setSurface('agents')
      return
    }
    if (result.kind === 'message' && result.channelId) {
      if (replacedChat(result.channelId))
        return openEarlier(result.channelId, result.messageId ?? result.id)
      selectChannel(result.channelId, result.projectId)
      workspaceStore.getState().setThreadRootMessageId(result.threadRootMessageId ?? null)
      // The cleared target lands first, so picking the same hit again goes to it again.
      flush()
      setSearchTargetMessageId(result.messageId ?? result.id)
      return
    }
    if (result.kind === 'artifact') {
      setSelectedArtifactId(result.id)
      return
    }
    workspaceStore.getState().setSelectedTaskId(result.id)
    setSelectedArtifactId(null)
    setSurface('tasks')
  }

  const workspaceHost = (): WorkspaceNavHost => props.workspaceHost ?? {}
  // Only a query that failed with no data may replace the surface. A background refetch that
  // fails keeps its data (`isRefetchError`) and leaves the board, conversation and agents in place.
  const failedWorkspaceRead = () =>
    controller.workspaceQueries.find(({ isLoadingError }) => isLoadingError)
  const recoveringWorkspaceRead = createWorkspaceReadRecovery(() => controller.workspaceQueries)

  const taskBoard = (handsOver?: () => boolean) => (
    <TaskBoardSurface
      handsOver={handsOver}
      agents={controller.agents}
      busy={controller.taskBusy}
      onArchive={controller.taskActions.archive}
      onAssign={controller.taskActions.assign}
      onCancel={controller.taskActions.cancel}
      onComplete={controller.taskActions.complete}
      onCreate={controller.taskActions.create}
      onDependencies={controller.taskActions.dependencies}
      onMoveProject={controller.taskActions.moveProject}
      onUpdate={controller.taskActions.update}
      onOpenConversation={(task) =>
        void controller.taskActions.openConversation(task).then(
          () => {
            setNewConversation(false)
            setSurface('conversation')
          },
          () => notifyError('This task has no conversation yet', { key: 'task-conversation' })
        )
      }
      onQueue={controller.taskActions.queue}
      onReadTask={(taskId) =>
        controller.client.getTask(controller.workspaceId!, taskId).then(({ task }) => task)
      }
      onReview={controller.taskActions.review}
      onSelect={(taskId) => workspaceStore.getState().setSelectedTaskId(taskId)}
      onStart={controller.taskActions.start}
      privateContent={services()?.privateContent}
      projects={controller.projects}
      review={boardReview()}
      runNote={taskRunNote}
      selectedTaskId={selectedTaskId()}
      tasks={boardTasks()}
      tasksReadOnly={controller.activeWorkspace?.tasksReadOnly}
      workspaceId={controller.workspaceId!}
    />
  )
  // The Agent conversations and the Kanban board share this shell. Each side is built the first
  // time it shows and kept after, inactive and `data-kept-hidden` while the other side shows.
  // Switching between Agent view and Kanban then shows nodes that kept their styles and layout,
  // instead of rebuilding or restyling the sidebar's rows, the transcript or the board.
  const WorkspaceMain = () => {
    const sidebar = createMemo(() =>
      chatMounted()
        ? untrack(() => (
            <ViewActiveProvider value={chatActive}>
              <AgentSidebar
                view="agent"
                activeWorkspace={controller.activeWorkspace}
                host={workspaceHost()}
                agents={controller.agents}
                restoreFocusRef={props.restoreFocusRef}
                channelBusy={controller.channelBusy}
                mobileOpen={mobileSidebarOpen()}
                kept={!chatShown()}
                navigation={listedConversations()}
                onArchiveChannel={controller.channelActions.archive}
                onDeletingChange={setDeletingIds}
                newConversationActive={newConversation() && chatSurface() === 'conversation'}
                onCreateConversation={(agentId) => openNewConversation(agentId)}
                onShowNewConversation={() => setSelectedArtifactId(null)}
                onRenameChannel={controller.channelActions.rename}
                onOpenAgents={() => {
                  setSelectedArtifactId(null)
                  setSurface('agents')
                }}
                onOpenSynced={() => {
                  setSelectedArtifactId(null)
                  setSurface('synced')
                }}
                moreUnread={roamHost.hasUnread()}
                onMarkAllRead={markAllRead}
                onMarkChannelUnread={(channel) =>
                  controller.readStateActions.markChannel({
                    action: 'unread',
                    channelId: channel.id,
                  })
                }
                onChannelIntent={prefetchChannelMessages}
                onSelectChannel={(channelId) => selectChannel(channelId)}
                onToggleMobile={(open) => workspaceStore.getState().setMobileSidebarOpen(open)}
                selectedChannelId={
                  roamHost.opened() || (newConversation() && chatSurface() === 'conversation')
                    ? null
                    : selectedChannelId()
                }
                moreConversations={(close) => (
                  <Show when={roamHost.roam()}>
                    <Loading fallback={null}>
                      <RoamSessionList
                        host={roamHost}
                        client={controller.client}
                        workspaceId={controller.workspaceId!}
                        listed={(id) =>
                          [
                            ...listedConversations().directAgentChannels,
                            ...listedConversations().groupChannels,
                          ].some((channel) => channel.id === id)
                        }
                        onOpen={(opened) => {
                          openRoam(opened)
                          close()
                        }}
                      />
                    </Loading>
                  </Show>
                )}
                readState={controller.readState}
              />
            </ViewActiveProvider>
          ))
        : undefined
    )
    const chatPane = createMemo(() =>
      chatMounted()
        ? untrack(() => (
            <ViewActiveProvider value={() => chatActive() && !roamHost.opened()}>
              {/* Octy is provisioned as soon as the chat surface mounts, not only on the Agents
                  roster: a first New conversation addresses the lead, and without one the
                  composer had no Agent and could not send. */}
              <Loading fallback={null}>
                <WorkspaceLeadProvisioner
                  client={controller.client}
                  workspaceId={controller.workspaceId!}
                  agents={controller.agents}
                  onProvisioned={() => void controller.refreshAgents()}
                />
              </Loading>
              <Show
                when={chatSurface() === 'conversation' && !stranded()}
                fallback={
                  <Show
                    when={chatSurface() === 'agents' || stranded()}
                    fallback={
                      <Show
                        when={chatSurface() === 'synced'}
                        fallback={taskBoard(() => !chatShown())}
                      >
                        <Loading fallback={<LoadingBar label="Opening Synced" />}>
                          <SyncedSurface
                            library={desktopSynced() ?? syncedLibrary(controller.workspaceId!)}
                            machines={machineSelection(controller.workspaceId!)?.machines ?? []}
                            {...(props.services?.account?.authenticated === false
                              ? { onSignIn: props.services.account.onSignIn }
                              : {})}
                          />
                        </Loading>
                      </Show>
                    }
                  >
                    <AgentRoster
                      {...(services()?.standingRules ? { rules: services()!.standingRules! } : {})}
                      agents={controller.agents}
                      models={{
                        client: controller.client,
                        workspaceId: controller.workspaceId!,
                      }}
                      loading={controller.agentsLoading}
                      busy={controller.createAgentBusy || controller.agentBusy}
                      onArchive={controller.agentActions.archive}
                      onCreate={(input) =>
                        createAgentWithModelProfile(
                          {
                            client: controller.client,
                            workspaceId: controller.workspaceId!,
                            create: controller.createAgent,
                            refresh: controller.refreshAgents,
                          },
                          input
                        )
                      }
                      {...(controller.workspaceId &&
                      !controller.client.localAgentPort(controller.workspaceId)
                        ? {
                            modelProfiles: agentModelProfilesService(
                              controller.client,
                              () => controller.workspaceId!
                            ),
                          }
                        : {})}
                      onMessage={openAgentChat}
                      onNewConversation={async (agentId, topic) => {
                        // Roam names a conversation by its first message, so the topic starts that.
                        if (replaced.startsWith(agentId)) return startInRoam(topic.title)
                        const started = await controller.startAgentTopic(
                          agentId,
                          topic,
                          onAgentsPage
                        )
                        if (started && onAgentsPage()) setSurface('conversation')
                      }}
                      onUpdate={async (agent, input, onSaved) => {
                        // Presentation and placement share one Agent revision. Each saved edit
                        // names the revision it opened, and the next edit chains the revision
                        // the server returned; a superseded opening conflicts without writing.
                        // Each step tells the form what is saved, so a retry after a later step
                        // failed goes on from there instead of conflicting with itself.
                        let revision = agent.revision ?? 0
                        const saved = (next: typeof agent) => {
                          revision = next.revision ?? revision + 1
                          onSaved?.(next)
                        }
                        if (
                          input.name.trim() !== agent.name ||
                          input.roleSummary !== (agent.roleSummary ?? null) ||
                          input.avatarRef !== (agent.avatarRef ?? null) ||
                          input.characterRef !== (agent.characterRef ?? null)
                        )
                          saved(
                            await controller.agentActions.presentation(agent.id, {
                              avatarRef: input.avatarRef,
                              characterRef: input.characterRef,
                              expectedRevision: revision,
                              name: input.name,
                              roleSummary: input.roleSummary,
                            })
                          )
                        if (input.projectId !== (agent.projectId ?? null))
                          saved(
                            await controller.agentActions.assignProject(
                              agent.id,
                              input.projectId,
                              revision
                            )
                          )
                        if (
                          input.profileId.trim() !== agent.profile.id ||
                          input.profileVersion.trim() !== agent.profile.version
                        )
                          saved(
                            await controller.agentActions.profile(agent.id, {
                              expectedRevision: agent.profile.revision ?? 0,
                              profileId: input.profileId,
                              profileVersion: input.profileVersion,
                            })
                          )
                        if (
                          input.modelProfileId !== undefined &&
                          input.modelProfileId !== (agent.modelProfileId ?? null)
                        ) {
                          saved(
                            (
                              await controller.client.setAgentModelProfile(
                                controller.workspaceId!,
                                agent.id,
                                input.modelProfileId
                              )
                            ).agent
                          )
                          await controller.refreshAgents()
                        }
                        return revision
                      }}
                      projects={controller.projects}
                      externalAgents={
                        controller.client.canLinkExternalAgents(controller.workspaceId!)
                          ? {
                              ...externalAgentService(
                                controller.client,
                                controller.workspaceId!,
                                () => void controller.refreshAgents()
                              ),
                              ...(props.services?.account?.authenticated === false
                                ? { signIn: props.services.account.onSignIn }
                                : {}),
                            }
                          : undefined
                      }
                      onExternalAgentsChanged={() => void controller.refreshAgents()}
                      // Each agent's Channels: Telegram, Slack and Discord through ADEA Desktop.
                      {...(controller.workspaceId &&
                      controller.client.messagingConnections(controller.workspaceId)
                        ? {
                            messaging: controller.client.messagingConnections(
                              controller.workspaceId
                            )!,
                          }
                        : {})}
                      setup={{
                        ...(services()?.automations
                          ? {
                              automations: {
                                available: () =>
                                  services()!.automations!.available(controller.workspaceId!),
                                list: () => services()!.automations!.list(controller.workspaceId!),
                                // Saved with no approval: an imported schedule cannot start a run.
                                save: (spec) =>
                                  services()!.automations!.save(controller.workspaceId!, spec),
                              },
                            }
                          : {}),
                        ...(controller.client.canImportAgentSetup(controller.workspaceId!)
                          ? {
                              drafts: {
                                create: async (input, key) =>
                                  (
                                    await controller.client.createAgent(
                                      controller.workspaceId!,
                                      input,
                                      key
                                    )
                                  ).agent,
                                enable: (agentId, expectedRevision) =>
                                  controller.client.enableAgent(
                                    controller.workspaceId!,
                                    agentId,
                                    expectedRevision
                                  ),
                              },
                            }
                          : {}),
                      }}
                      onSetupChanged={() => void controller.refreshAgents()}
                      // Each agent's Notifications: the desktop shell reads them at each event.
                      {...(services()?.app?.platform === 'desktop' && services()?.settings
                        ? { notifications: services()!.settings! }
                        : {})}
                      profile={{
                        read: (agentId) =>
                          controller.client.getAgentProfileSettings(
                            controller.workspaceId!,
                            agentId
                          ),
                        preview: (agentId, draft) =>
                          controller.client.previewAgentProfileSettings(
                            controller.workspaceId!,
                            agentId,
                            draft
                          ),
                        save: (agentId, input) =>
                          controller.client.saveAgentProfileSettings(
                            controller.workspaceId!,
                            agentId,
                            input
                          ),
                      }}
                      memory={agentMemoryService(controller.client, () => controller.workspaceId!)}
                    />
                  </Show>
                }
              >
                <Show
                  when={!newConversation()}
                  fallback={
                    <Loading fallback={<LoadingBar label="Opening a new conversation" />}>
                      <NewConversationSurface
                        agents={controller.agents}
                        artifacts={controller.artifacts}
                        client={controller.client}
                        draft={drafts()[NEW_CONVERSATION_DRAFT] ?? ''}
                        start={newConversationStart()}
                        onDraftChange={(value) =>
                          workspaceStore.getState().setDraft(NEW_CONVERSATION_DRAFT, value)
                        }
                        onStart={startConversation}
                        projects={controller.projects}
                        refreshAgents={controller.refreshAgents}
                        promptLinkUrl={promptLinkUrl()}
                        voice={services()?.voice}
                        workspaceId={controller.workspaceId!}
                      />
                    </Loading>
                  }
                >
                  {/* A remembered conversation is known by its id alone until the list lands. */}
                  <Show
                    when={!controller.channelsLoading}
                    fallback={<LoadingBar label="Opening the conversation" />}
                  >
                    <ConversationSurface
                      showWorkspaceMachinePicker
                      machineApprovalReview={props.reviewMachineApprovals?.(
                        controller.workspaceId!
                      )}
                      agents={controller.agents}
                      artifacts={controller.artifacts}
                      channel={controller.selectedChannel}
                      client={controller.client}
                      currentUserId={sessionIdentity()}
                      draft={selectedDraft()}
                      initialSubmission={openings.toSend(selectedChannelId() ?? undefined)}
                      onInitialSubmissionTaken={(channelId) => openings.taken(channelId)}
                      retainedSubmission={openings.retained(selectedChannelId() ?? undefined)}
                      onSubmissionSettled={(channelId) => openings.settle(channelId)}
                      onInitialSubmissionFailed={(channelId) => openings.failed(channelId)}
                      onDraftChange={(value) => {
                        const channelId = selectedChannelId()
                        if (!channelId) return
                        workspaceStore.getState().setDraft(channelId, value)
                        if (!value.trim()) openings.emptied(channelId)
                      }}
                      onOpenDetails={() => setDialog('details')}
                      onOpenSearch={() => setDialog('conversation-search')}
                      onMarkRead={(lastReadSequence) =>
                        controller.readStateActions.markChannel({
                          action: 'read',
                          channelId: controller.selectedChannel!.id,
                          lastReadSequence,
                        })
                      }
                      onMarkThreadRead={(rootId, lastReadSequence) =>
                        controller.readStateActions.markThread({
                          action: 'read',
                          channelId: controller.selectedChannel!.id,
                          lastReadSequence,
                          threadRootMessageId: rootId,
                        })
                      }
                      onMarkThreadUnread={(rootId) =>
                        controller.readStateActions.markThread({
                          action: 'unread',
                          channelId: controller.selectedChannel!.id,
                          threadRootMessageId: rootId,
                        })
                      }
                      unread={channelReadsUnread(
                        controller.readState.find(
                          (state) => state.channelId === controller.selectedChannel?.id
                        )
                      )}
                      onOpenTask={(taskId) => {
                        workspaceStore.getState().setSelectedTaskId(taskId)
                        setSurface('tasks')
                      }}
                      privateContent={services()?.privateContent}
                      guestShares={services()?.guestShares}
                      onThreadChange={(messageId) =>
                        workspaceStore.getState().setThreadRootMessageId(messageId)
                      }
                      onThreadDraftChange={(value) =>
                        threadRootMessageId() &&
                        workspaceStore.getState().setDraft(`thread:${threadRootMessageId()}`, value)
                      }
                      tasks={controller.tasks}
                      searchTargetMessageId={searchTargetMessageId()}
                      threadDraft={selectedThreadDraft()}
                      threadRootMessageId={threadRootMessageId()}
                      voice={services()?.voice}
                      desktopVoiceMode={services()?.desktopVoiceMode === true}
                      workspaceId={controller.workspaceId!}
                    />
                  </Show>
                </Show>
              </Show>
            </ViewActiveProvider>
          ))
        : undefined
    )
    const boardPane = createMemo(() =>
      boardMounted()
        ? untrack(() => <ViewActiveProvider value={boardActive}>{taskBoard()}</ViewActiveProvider>)
        : undefined
    )
    return (
      <main
        class={cn('conventional-workspace', {
          'conventional-workspace--board': props.taskBoardOnly,
        })}
        data-sidebar-closed={chatShown() && !mobileSidebarOpen() ? '' : undefined}
      >
        <Show when={chatMounted()}>{sidebar()}</Show>

        <section
          ref={(element) => {
            mainPane = element
          }}
          id="workspace-main"
          class="conventional-main"
          tabindex={-1}
          aria-label={props.taskBoardOnly ? 'Kanban' : 'Agent view'}
        >
          <Show
            // A Pi Roam conversation needs none of these reads, so it stays open, with what is typed.
            when={roamHost.opened() || (!failedWorkspaceRead() && !recoveringWorkspaceRead())}
            fallback={
              <Show
                when={!recoveringWorkspaceRead()}
                fallback={<LoadingBar label="Reconnecting" />}
              >
                {(() => {
                  const queryError = failedWorkspaceRead()!
                  return (
                    <WorkspaceError
                      error={queryError.error}
                      retry={() => void queryError.refetch()}
                    />
                  )
                })()}
              </Show>
            }
          >
            <Show
              when={selectedArtifactId()}
              fallback={
                <>
                  <Show when={chatMounted()}>
                    <div
                      class="conventional-main__pane"
                      data-kept-hidden={chatShown() ? undefined : ''}
                    >
                      <Show when={roamHost.opened()} fallback={chatPane()}>
                        <RoamRouteProvider value={() => props.roamRoute}>
                          <RoamPane
                            host={roamHost}
                            onBack={() =>
                              // Nothing behind it but the same chat.
                              selectedReplaced() ? setSurface('agents') : roamHost.open(undefined)
                            }
                            client={controller.client}
                            workspaceId={controller.workspaceId!}
                          />
                        </RoamRouteProvider>
                      </Show>
                    </div>
                  </Show>
                  <Show when={boardMounted()}>
                    <div
                      class="conventional-main__pane"
                      data-kept-hidden={chatShown() ? '' : undefined}
                    >
                      {boardPane()}
                    </div>
                  </Show>
                </>
              }
            >
              {(artifactId) => (
                <Loading fallback={<LoadingBar label="Opening Artifact" />}>
                  <OpenArtifact
                    artifactId={artifactId()}
                    artifacts={controller.artifacts}
                    client={controller.client}
                    workspaceId={controller.workspaceId!}
                    dismiss={() => setSelectedArtifactId(null)}
                    openTask={(taskId) => {
                      workspaceStore.getState().setSelectedTaskId(taskId)
                      setSurface('tasks')
                      setSelectedArtifactId(null)
                    }}
                  />
                </Loading>
              )}
            </Show>
          </Show>
        </section>
        <Show when={roamHost.roam()}>
          <Loading fallback={null}>
            <RoamShellLink host={roamHost} route={props.roamRoute} onOpen={openRoam} />
          </Loading>
        </Show>
        <Loading fallback={null}>
          {/* Dialogs mount only while their id is active. Rendering every
                  lazy dialog unconditionally asks the browser for each chunk on
                  workspace mount (settings alone is ~108 KB raw), which is the
                  load-time half of the dynamic-import boundary. The dialog
                  primitives already mount only while open, so opening and
                  closing behaves exactly as before. */}
          <Show when={dialog() === 'search' || dialog() === 'conversation-search'}>
            <WorkspaceSearchDialog
              agents={controller.agents}
              artifacts={controller.artifacts}
              channels={notDeleted(controller.channels)}
              client={controller.client}
              onChannelIntent={prefetchChannelMessages}
              onClose={() => setDialog(null)}
              online={online()}
              onSelect={selectSearchResult}
              open
              privateContent={services()?.privateContent}
              projects={controller.projects}
              roam={roamHost.roam() as unknown as RoamConnection<RoamSearchOps> | undefined}
              scopeChannelId={
                dialog() === 'conversation-search' ? controller.selectedChannel?.id : undefined
              }
              tasks={controller.tasks}
              workspaceId={controller.workspaceId!}
            />
          </Show>
          <Show when={payerRequest()}>
            {(pending) => (
              <TaskPayerDialog
                client={controller.client}
                currentUserId={sessionIdentity()}
                privateContent={services()?.privateContent}
                request={pending().request}
                onAnswer={pending().answer}
              />
            )}
          </Show>
          <Show when={dialog() === 'details' ? controller.selectedChannel : undefined}>
            {(channel) => (
              <ConversationDetailsDialog
                agents={controller.agents}
                channel={channel()}
                onClose={() => setDialog(null)}
                projects={controller.projects}
                workspaceId={controller.workspaceId!}
              />
            )}
          </Show>
        </Loading>
        <div class="visually-hidden" aria-live="polite">
          {online() ? 'Workspace online' : 'Workspace offline. Drafts remain on this device.'}
        </div>
      </main>
    )
  }

  return (
    <Show
      when={!controller.bootstrap.isPending && controller.persistenceReady}
      fallback={
        <main class="conventional-workspace conventional-workspace--loading" aria-busy="true">
          <LoadingBar label="Loading workspace" />
        </main>
      }
    >
      <Show
        when={!controller.bootstrapFailed}
        fallback={
          <main class="conventional-workspace conventional-workspace--loading">
            <WorkspaceError
              error={controller.bootstrap.error}
              retry={() => void controller.bootstrap.refetch()}
            />
          </main>
        }
      >
        <Show when={controller.activeWorkspace && controller.workspaceId}>
          <WorkspaceMain />
        </Show>
      </Show>
    </Show>
  )
}
