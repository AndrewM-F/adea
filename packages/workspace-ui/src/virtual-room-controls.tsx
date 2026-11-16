import type { ChannelSummary } from '@adea-ai/types'
import { createApiClient, type AgentHqApiClient } from '@adea-ai/api-client'
import {
  settledData,
  settledConversationPage,
  useAgentListQuery,
  useArchiveChannelMutation,
  useChannelListQuery,
  useMarkAllReadMutation,
  usePrefetchChannelMessages,
  useReadStateQuery,
  useUpdateChannelMutation,
  useWorkspaceBootstrapQuery,
} from '@adea-ai/data'
import { useWorkspaceState, workspaceStore } from '@adea-ai/state'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { createEffect, createMemo } from 'solid-js'

import {
  captureWorkspaceSelectionAuthority,
  isWorkspaceSelectionAuthorityCurrent,
} from './workspace-selection-authority'
import { useWorkspacePersistence } from './use-workspace-persistence'
import { projectWorkspaceNavigation, reconcileWorkspaceChannelSelection } from './workspace-model'
import { AgentSidebar, type WorkspaceNavHost } from './agent-sidebar'
import { requestNewConversation } from './new-conversation-intent'
import { useViewActive } from './view-active'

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
  const refreshChannels = channels.refetch
  const agents = useAgentListQuery(client(), workspaceId)
  const readState = useReadStateQuery(client(), workspaceId)
  const updateChannelMutation = useUpdateChannelMutation(client(), mutationWorkspaceId)
  const archiveChannelMutation = useArchiveChannelMutation(client(), mutationWorkspaceId)
  const markAllReadMutation = useMarkAllReadMutation(client(), mutationWorkspaceId)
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

  createEffect(() => {
    const data = bootstrapData()
    if (!persistenceReady() || !data || selectedWorkspaceId()) return
    workspaceStore.getState().setSelectedWorkspaceId(data.activeWorkspace?.id ?? null)
  })

  // Leave every valid direct-agent or group selection untouched. The
  // store's channel setter closes an open thread, so only stale selections may
  // be replaced while Virtual is mounted.
  let explicitSelection: string | null = null
  let selectionScope = selectionAuthority()
  createEffect(() => {
    // A kept, hidden Virtual view leaves the selection to the view on screen and
    // reconciles it again when it shows.
    if (!active()) return
    if (!currentSelectionAuthority(selectionScope)) {
      explicitSelection = null
      selectionScope = selectionAuthority()
    }
    const decision = reconcileWorkspaceChannelSelection({
      channels: channelData(),
      explicitSelection,
      navigation: navigation(),
      selectedChannelId: selectedChannelId(),
    })
    if (decision.action === 'preserve') {
      if (decision.clearExplicitSelection) explicitSelection = null
      return
    }
    if (decision.action === 'clear') {
      workspaceStore.getState().setSelectedProjectId(null)
      workspaceStore.getState().setSelectedChannelId(null)
      return
    }
    if (decision.action !== 'select') return
    workspaceStore.getState().setSelectedProjectId(decision.projectId)
    workspaceStore.getState().setSelectedChannelId(decision.channelId)
  })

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
    workspaceStore.getState().setSelectedProjectId(null)
    workspaceStore.getState().setSelectedChannelId(channelId)
    routeToAgent('conversation')
  }
  const archiveChannel = (channel: ChannelSummary) =>
    archiveChannelMutation
      .mutateAsync({ channelId: channel.id, expectedVersion: channel.version })
      .then(() => undefined)
  const renameChannel = (channel: ChannelSummary, title: string) =>
    updateChannelMutation
      .mutateAsync({
        channelId: channel.id,
        expectedVersion: channel.version,
        update: { title },
      })
      .then(() => undefined)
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
  const sidebarStatus = () => {
    const issue = queryIssue()
    if (issue) {
      return (
        <Alert variant="destructive" class="mx-2 mb-2 w-auto">
          <AlertDescription>
            {issue.message}{' '}
            <ActionButton
              type="button"
              tooltip="Retry loading workspace data"
              onClick={() => issue.retry()}
            >
              Retry
            </ActionButton>
          </AlertDescription>
        </Alert>
      )
    }
    if (bootstrap.isPending)
      return (
        <div class="px-3">
          <EmptyDescription role="status">Loading workspace…</EmptyDescription>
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
        agents={settledData(agents) ?? []}
        channelBusy={updateChannelMutation.isPending || archiveChannelMutation.isPending}
        mobileOpen={sidebarOpen()}
        navigation={navigation()}
        onArchiveChannel={archiveChannel}
        onChannelIntent={prefetchChannelMessages}
        onCreateConversation={() => {
          // The empty chat lives in Agent view; it opens there once the switch lands.
          requestNewConversation()
          routeToAgent('conversation')
        }}
        onMarkAllRead={() => markAllReadMutation.mutateAsync().then(() => undefined)}
        onOpenAgents={() => routeToAgent('agents')}
        onRenameChannel={renameChannel}
        onSelectChannel={selectChannel}
        onToggleMobile={(open) => workspaceStore.getState().setMobileSidebarOpen(open)}
        selectedChannelId={selectedChannelId()}
        readState={settledData(readState)?.readState ?? []}
        restoreFocusRef={props.restoreFocusRef}
        status={sidebarStatus()}
        workspaceReady={!!activeWorkspace()}
      />
    </>
  )
}
