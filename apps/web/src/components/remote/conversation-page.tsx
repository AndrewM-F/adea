import { createAsyncResource } from '@adea-ai/state/async-resource'
import { createEffect, createSignal, Match, onCleanup, Switch } from 'solid-js'
import { Link } from '@tanstack/solid-router'
import { ArrowLeft } from '@lucide/solid'
import {
  useAgentListQuery,
  useArtifactListQuery,
  useChannelListQuery,
  useMarkChannelReadMutation,
  useMarkThreadReadMutation,
  useTaskListQuery,
} from '@adea-ai/data'
import { AgentHqQueryProvider, useWorkspaceEventStream } from '@adea-ai/data/provider'
import { useWorkspaceState, workspaceStore } from '@adea-ai/state'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'
import { toast } from '@adea-ai/ui/components/ui/toast'
import {
  ConversationSurface,
  LeadApprovalAuthorityProvider,
} from '@adea-ai/workspace-ui/conversation-surface'
import { chosenMachine } from '@adea-ai/workspace-ui/machine-selection'

import { remoteClient, remoteUserId } from '../../lib/remote-client'
import { connectRemoteWorkspace } from '../../lib/remote-relay'
import { useViewerOwnsWorkspace } from '../../lib/workspace-owner'

type ConversationProps = Readonly<{ workspaceId: string; channelId: string }>

/**
 * One conversation (Octy Mobile C2–C8): its history and the composer, the same surface the desktop
 * app uses. The workspace's machine is connected first, so sealed messages open here and a turn
 * runs on that machine, queued while it sleeps. Until the main machine approves this browser,
 * messages stay sealed and the page offers to ask.
 */
export function ConversationPage(props: ConversationProps) {
  return (
    <AgentHqQueryProvider>
      <OwnerDecides workspaceId={props.workspaceId} channelId={props.channelId} />
    </AgentHqQueryProvider>
  )
}

/** Octy's approvals in the conversation: its workspace's owner decides them here too. */
function OwnerDecides(props: ConversationProps) {
  const [userId] = createAsyncResource(remoteUserId)
  const ownsWorkspace = useViewerOwnsWorkspace({
    client: remoteClient(),
    workspaceId: () => props.workspaceId,
    userId,
  })
  return (
    <LeadApprovalAuthorityProvider value={() => ({ canDecide: ownsWorkspace() })}>
      <Conversation workspaceId={props.workspaceId} channelId={props.channelId} userId={userId()} />
    </LeadApprovalAuthorityProvider>
  )
}

function Conversation(props: ConversationProps & Readonly<{ userId: string | undefined }>) {
  const client = remoteClient()
  const [workspace] = createAsyncResource(
    () => props.workspaceId,
    async (id) => (await client.listWorkspaces()).find((entry) => entry.id === id) ?? null
  )
  const [access] = createAsyncResource(
    () => {
      const entry = workspace()
      return entry ? { entry, deviceId: chosenMachine(entry.id) } : undefined
    },
    ({ entry }) => connectRemoteWorkspace(entry).catch(() => 'no_machine' as const)
  )
  const workspaceId = () => props.workspaceId
  const channels = useChannelListQuery(client, workspaceId)
  const agents = useAgentListQuery(client, workspaceId)
  const artifacts = useArtifactListQuery(client, workspaceId)
  const tasks = useTaskListQuery(client, workspaceId)
  const markChannel = useMarkChannelReadMutation(client, workspaceId)
  const markThread = useMarkThreadReadMutation(client, workspaceId)
  useWorkspaceEventStream({
    workspaceId,
    url: () => client.workspaceEventStreamUrl(props.workspaceId),
    headers: () => client.eventStreamHeaders(),
  })
  const channel = () => channels.data?.find((entry) => entry.id === props.channelId)
  // Drafts live in the shared workspace store, keyed by conversation, as on the desktop.
  const draft = useWorkspaceState((state) => state.drafts[props.channelId] ?? '')
  const [threadDraft, setThreadDraft] = createSignal('')
  const [threadRoot, setThreadRoot] = createSignal<string | null>(null)

  // Sealed until the main machine approves this browser: a toast says so while it holds, and
  // goes when it ends. Approvals stays reachable from the app's own navigation too.
  let approvalToast: number | undefined
  const dismissApprovalToast = () => {
    if (approvalToast !== undefined) toast.dismiss(approvalToast)
    approvalToast = undefined
  }
  createEffect(
    () => access() === 'needs_approval' && channel() !== undefined,
    (needsApproval) => {
      dismissApprovalToast()
      if (!needsApproval) return
      approvalToast = toast.show({
        title: 'Approve this browser to read and send',
        tone: 'info',
        persistent: true,
        action: () => (
          <Link to="/approvals" class="text-primary text-sm font-medium">
            Ask your devices
          </Link>
        ),
      })
    }
  )
  onCleanup(dismissApprovalToast)

  return (
    <div class="flex min-h-0 flex-1 flex-col gap-3">
      <Switch>
        <Match when={workspace.error || channels.isError}>
          <EmptyState
            announceAs="alert"
            title="Can't load this conversation"
            detail="Check your connection and try again."
            actionLabel="Try again"
            action={() => window.location.reload()}
          />
        </Match>
        <Match when={workspace.state === 'ready' && workspace() === null}>
          <EmptyState title="Conversation not found" detail="It may have been archived." />
        </Match>
        <Match when={access.loading || channels.isPending}>
          <div
            class="flex flex-col gap-2"
            role="status"
            aria-busy="true"
            aria-label="Loading conversation"
          >
            <Skeleton class="h-16 w-3/4" />
            <Skeleton class="h-16 w-2/3 self-end" />
            <Skeleton class="h-16 w-3/4" />
          </div>
        </Match>
        <Match when={!channel()}>
          <EmptyState title="Conversation not found" detail="It may have been archived." />
        </Match>
        <Match when={channel()}>
          {(current) => (
            <>
              <div class="flex min-h-0 flex-1 flex-col">
                <ConversationSurface
                  showWorkspaceMachinePicker={access() === 'connected' || access() === 'no_machine'}
                  agents={agents.data ?? []}
                  artifacts={artifacts.data ?? []}
                  channel={current()}
                  client={client}
                  currentUserId={props.userId}
                  draft={draft()}
                  onDraftChange={(value) => workspaceStore.getState().setDraft(current().id, value)}
                  headerLeading={
                    <Link
                      to="/chat"
                      aria-label="All conversations"
                      class="text-muted-foreground hover:bg-surface-hover -ms-2 flex size-10 shrink-0 items-center justify-center rounded-md"
                    >
                      <ArrowLeft class="size-5" aria-hidden="true" />
                    </Link>
                  }
                  onOpenTask={() => {}}
                  onMarkRead={(lastReadSequence) =>
                    markChannel
                      .mutateAsync({ action: 'read', channelId: current().id, lastReadSequence })
                      .then(() => undefined)
                  }
                  onMarkThreadRead={(rootId, lastReadSequence) =>
                    markThread
                      .mutateAsync({
                        action: 'read',
                        channelId: current().id,
                        lastReadSequence,
                        threadRootMessageId: rootId,
                      })
                      .then(() => undefined)
                  }
                  onMarkThreadUnread={(rootId) =>
                    markThread
                      .mutateAsync({
                        action: 'unread',
                        channelId: current().id,
                        threadRootMessageId: rootId,
                      })
                      .then(() => undefined)
                  }
                  onThreadDraftChange={setThreadDraft}
                  onThreadChange={setThreadRoot}
                  searchTargetMessageId={null}
                  tasks={tasks.data ?? []}
                  threadDraft={threadDraft()}
                  threadRootMessageId={threadRoot()}
                  workspaceId={props.workspaceId}
                />
              </div>
            </>
          )}
        </Match>
      </Switch>
    </div>
  )
}
