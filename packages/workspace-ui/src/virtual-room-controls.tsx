import type { ChannelSummary } from '@adea-ai/types'
import { createApiClient, type AgentHqApiClient } from '@adea-ai/api-client'
import {
  keptData,
  settledData,
  settledConversationPage,
  useAgentListQuery,
  useArchiveChannelMutation,
  useChannelListQuery,
  useMarkAllReadMutation,
  useMarkChannelReadMutation,
  usePrefetchChannelMessages,
  useReadStateQuery,
  useUpdateChannelMutation,
  useWorkspaceBootstrapQuery,
} from '@adea-ai/data'
import { useWorkspaceState, workspaceStore } from '@adea-ai/state'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { createNoticeToast, dismissNotice } from '@adea-ai/app-ui/lib/notify'
import { createEffect, createMemo, onCleanup } from 'solid-js'

import {
  captureWorkspaceSelectionAuthority,
  isWorkspaceSelectionAuthorityCurrent,
  setStoreSelection,
} from './workspace-selection-authority'
import { useWorkspacePersistence } from './use-workspace-persistence'
import {
  projectWorkspaceNavigation,
  reconcileWorkspaceChannelSelection,
  stopRepliesIn,
  writeAtCurrentVersion,
} from './workspace-model'
import { AgentSidebar, type WorkspaceNavHost } from './agent-sidebar'
import { requestNewConversation } from './new-conversation-intent'
import { useViewActive } from './view-active'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'

export function VirtualRoomControls(props: {
  client?: AgentHqApiClient
  openAgent: () => void
  restoreFocusRef?: () => HTMLElement | undefined
  /** The integrated frame's workspace switching; see `WorkspaceNavHost`. */
  workspaceHost?: WorkspaceNavHost
}) {
  const defaultClient = createApiClient()
  const client = () => props.client ?? defaultClient
  const persistenceReady = useWorkspacePersistence()
  const bootstrap = useWorkspaceBootstrapQuery(client())
  const selectedWorkspaceId = useWorkspaceState((state) => state.selectedWorkspaceId)
  const sidebarOpen = useWorkspaceState((state) => state.mobileSidebarOpen)
  // False while the host keeps Virtual view mounted behind another view.
  const active = useViewActive()
  const selectedChannelId = useWorkspaceState((state) => state.selectedChannelId)
  const bootstrapData = () => settledData(bootstrap)
  const activeWorkspace = () =>
    bootstrapData()?.workspaces.find(({ id }) => id === selectedWorkspaceId()) ??
    bootstrapData()?.activeWorkspace ??
    undefined
  const workspaceId = () => activeWorkspace()?.id
  const mutationWorkspaceId = () => workspaceId() ?? ''
  const channels = useChannelListQuery(client(), workspaceId)
  const refreshChannels = () => channels.refetch()
  const agents = useAgentListQuery(client(), workspaceId)
  const readState = useReadStateQuery(client(), workspaceId)
  const updateChannelMutation = useUpdateChannelMutation(client(), mutationWorkspaceId)
  const archiveChannelMutation = useArchiveChannelMutation(client(), mutationWorkspaceId)
  const markAllReadMutation = useMarkAllReadMutation(client(), mutationWorkspaceId)
  const markChannelMutation = useMarkChannelReadMutation(client(), mutationWorkspaceId)
  const prefetchChannelMessages = usePrefetchChannelMessages(client(), workspaceId)
  const audienceEpoch = useWorkspaceState(
    (state) => state.conversationAudienceEpochs[workspaceId() ?? ''] ?? 0
  )
  const channelData = () => {
    const list = settledConversationPage(channels, audienceEpoch())
    return list?.conversationWorkspaceId === workspaceId() ? list : undefined
  }
  const selectionAuthority = () => captureWorkspaceSelectionAuthority(workspaceId())
  const currentSelectionAuthority = (authority: ReturnType<typeof selectionAuthority>) =>
    isWorkspaceSelectionAuthorityCurrent(authority, workspaceId())
  const navigation = createMemo(() => projectWorkspaceNavigation([], channelData() ?? []))

  createEffect(
    () => {
      const data = bootstrapData()
      if (!persistenceReady() || !data || selectedWorkspaceId()) return
      return { workspaceId: data.activeWorkspace?.id ?? null }
    },
    (fallback) => {
      if (fallback) workspaceStore.getState().setSelectedWorkspaceId(fallback.workspaceId)
    }
  )

  // Leave every valid direct-agent or group selection untouched. The
  // store's channel setter closes an open thread, so only stale selections may
  // be replaced while Virtual is mounted.
  let explicitSelection: string | null = null
  // The authority the selection was made under, captured by the effect and by a selection,
  // never during setup: the authority reads the bootstrap query, and an async read in setup
  // (even untracked) re-runs the owning scope once the query settles, replacing this view.
  let selectionScope: ReturnType<typeof selectionAuthority> | undefined
  // The decision is made in the compute, from what it reads, so a change inside the channel list
  // or the navigation reaches it as well as a new list. `explicitSelection` and `selectionScope`
  // are this view's own bookkeeping (plain values the apply and a selection keep).
  createEffect(
    () => {
      // A kept, hidden Virtual view leaves the selection to the view on screen and
      // reconciles it again when it shows.
      if (!active()) return undefined
      const current = selectionScope ? currentSelectionAuthority(selectionScope) : undefined
      const decision = reconcileWorkspaceChannelSelection({
        channels: channelData(),
        explicitSelection: current === false ? null : explicitSelection,
        navigation: navigation(),
        selectedChannelId: selectedChannelId(),
      })
      return { current, authority: selectionAuthority(), decision }
    },
    (input) => {
      if (!input) return
      const { decision } = input
      if (input.current === undefined) selectionScope ??= input.authority
      else if (!input.current) {
        explicitSelection = null
        selectionScope = input.authority
      }
      if (decision.action === 'preserve') {
        if (decision.clearExplicitSelection) explicitSelection = null
        return
      }
      if (decision.action === 'clear') {
        setStoreSelection(null, null)
        return
      }
      if (decision.action !== 'select') return
      setStoreSelection(decision.projectId, decision.channelId)
    }
  )

  const routeToAgent = (surface: 'agents' | 'conversation') => {
    workspaceStore.getState().setActiveSurface(surface)
    if (window.matchMedia('(max-width: 48rem)').matches) {
      const sheetWasOpen = sidebarOpen()
      workspaceStore.getState().setMobileSidebarOpen(false)
      // Switching to Agent view disposes the sheet before its close-time focus
      // restoration can run, and the swapped-in view rebuilds the chrome, so
      // re-hand focus to the stored opener until it sticks (bounded to two
      // seconds so it never fights a later, intentional focus move).
      if (sheetWasOpen) {
        const restoreOpener = window.setInterval(() => {
          const opener = props.restoreFocusRef?.()
          if (opener && document.activeElement === opener) {
            window.clearInterval(restoreOpener)
            return
          }
          if (opener?.isConnected) opener.focus({ preventScroll: true })
        }, 50)
        window.setTimeout(() => window.clearInterval(restoreOpener), 2000)
      }
    }
    props.openAgent()
  }
  const selectChannel = (channelId: string) => {
    explicitSelection = channelId
    selectionScope = selectionAuthority()
    workspaceStore.getState().setSelectedProjectId(null)
    workspaceStore.getState().setSelectedChannelId(channelId)
    routeToAgent('conversation')
  }
  const currentChannel = (channel: ChannelSummary) => () =>
    client()
      .getChannel(channel.workspaceId, channel.id)
      .then((current) => current.channel)
  // As in Agent view: a row that is behind, or a delete whose Undo ends after a switch, still
  // changes that conversation in its own workspace.
  const archiveChannel = async (channel: ChannelSummary) => {
    await stopRepliesIn(client(), channel)
    await writeAtCurrentVersion(
      channel,
      currentChannel(channel),
      (expectedVersion) =>
        channel.workspaceId === workspaceId()
          ? archiveChannelMutation.mutateAsync({ channelId: channel.id, expectedVersion })
          : client().archiveChannel(channel.workspaceId, channel.id, expectedVersion),
      ({ lifecycleState }) => lifecycleState === 'archived'
    )
  }
  const renameChannel = (channel: ChannelSummary, title: string) =>
    writeAtCurrentVersion(channel, currentChannel(channel), (expectedVersion) =>
      channel.workspaceId === workspaceId()
        ? updateChannelMutation.mutateAsync({
            channelId: channel.id,
            expectedVersion,
            update: { title },
          })
        : client().updateChannel(channel.workspaceId, channel.id, { title }, expectedVersion)
    )
  const workspaceHost = (): WorkspaceNavHost => props.workspaceHost ?? {}
  const queryIssue = () => {
    if (bootstrap.isError)
      return { message: 'Workspace could not be loaded.', retry: () => void bootstrap.refetch() }
    if (channels.isError)
      return {
        message: 'Conversations could not be loaded.',
        retry: () => void refreshChannels(),
      }
    if (agents.isError)
      return { message: 'Agents could not be loaded.', retry: () => void agents.refetch() }
    if (readState.isError)
      return { message: 'Unread state could not be loaded.', retry: () => void readState.refetch() }
    return null
  }
  // Stays until the data loads, so its toast does too.
  createNoticeToast(() => queryIssue()?.message, {
    key: 'virtual-room-load-error',
    persistent: true,
  })
  onCleanup(() => dismissNotice('virtual-room-load-error'))
  const sidebarStatus = () => {
    const issue = queryIssue()
    if (issue) {
      return (
        // The reason is a toast; the sidebar's status slot keeps only the way forward.
        <div class="px-3">
          <ActionButton
            type="button"
            variant="outline"
            size="sm"
            tooltip="Retry loading workspace data"
            onClick={() => issue.retry()}
          >
            Retry
          </ActionButton>
        </div>
      )
    }
    if (bootstrap.isPending)
      return (
        <div class="px-3">
          <LoadingSkeleton label="Loading workspace" count={4} />
        </div>
      )
    return undefined
  }

  return (
    <>
      <AgentSidebar
        view="virtual"
        activeWorkspace={activeWorkspace()}
        host={workspaceHost()}
        agents={keptData(agents) ?? []}
        channelBusy={updateChannelMutation.isPending || archiveChannelMutation.isPending}
        mobileOpen={sidebarOpen()}
        navigation={navigation()}
        onArchiveChannel={archiveChannel}
        onChannelIntent={prefetchChannelMessages}
        onCreateConversation={(agentId) => {
          // The empty chat lives in Agent view; it opens there once the switch lands.
          requestNewConversation(agentId)
          routeToAgent('conversation')
        }}
        onMarkAllRead={() => markAllReadMutation.mutateAsync().then(() => undefined)}
        onMarkChannelUnread={(channel) =>
          markChannelMutation
            .mutateAsync({ action: 'unread', channelId: channel.id })
            .then(() => undefined)
        }
        onOpenAgents={() => routeToAgent('agents')}
        onRenameChannel={renameChannel}
        onSelectChannel={selectChannel}
        onToggleMobile={(open) => workspaceStore.getState().setMobileSidebarOpen(open)}
        selectedChannelId={selectedChannelId()}
        readState={keptData(readState)?.readState ?? []}
        restoreFocusRef={props.restoreFocusRef}
        status={sidebarStatus()}
        workspaceReady={!!activeWorkspace()}
      />
    </>
  )
}
