import { createEffect, createSignal, Match, onSettled, Show, Switch } from 'solid-js'
import { useNavigate } from '@tanstack/solid-router'
import {
  useAgentListQuery,
  useArtifactListQuery,
  useChannelListQuery,
  useMarkChannelReadMutation,
  useMarkThreadReadMutation,
  useProjectListQuery,
  useTaskListQuery,
  settledData,
} from '@adea-ai/data'
import { useQueryClient } from '@tanstack/solid-query'
import { AgentHqQueryProvider, useWorkspaceEventStream } from '@adea-ai/data/provider'
import { useWorkspaceState, workspaceStore } from '@adea-ai/state'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { notifyInfo, notifySuccess, notifyWarning } from '@adea-ai/app-ui/lib/notify'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import {
  ConversationSurface,
  LeadApprovalAuthorityProvider,
} from '@adea-ai/workspace-ui/conversation-surface'
import { openingRetryDraft, type PendingOpening } from '@adea-ai/workspace-ui/pending-openings'

import { loadRemoteApprovals } from '../../lib/remote-approvals'
import { remoteOpenings } from '../../lib/remote-chat'
import { remoteClient } from '../../lib/remote-client'
import { useRemoteUserId } from '../../lib/remote-user'
import {
  conversationMarkdown,
  copyFileName,
  deliverCopy,
  readConversation,
} from '../../lib/remote-conversation-copy'
import { isSignedOut } from '../../lib/remote-machines'
import { roamSessionAt } from '../../lib/remote-roam-conversations'
import { remoteTaskPath, remoteTasksSignedOut } from '../../lib/remote-tasks'
import { useViewerOwnsWorkspace } from '../../lib/workspace-owner'
import { onReconnect } from '../../lib/offline/refetch'
import { isOffline, offlineNow, reconnectCount } from '../../lib/offline/status'
import { isUnsent } from '../../lib/offline/unsent'
import lazyComponent from '../lazy-component'
import { AgentPicker } from './agents/agent-picker'
import { useWorkspaceAccess } from './agents/workspace-access'
import { createHomeMark } from './home-mark'
import { UnsentMessages, useKeptDraft, useUnsentMessages } from './offline/unsent-messages'
import { RoamConversationPage } from './roam/roam-conversation-page'
import { SignedOut } from './signed-out'
import { RemotePage } from './shell/remote-page'
import { useRemoteShell } from './shell/remote-shell-context'
import { ConversationTasks } from './tasks/conversation-tasks'

// Search inside a conversation loads once someone opens it.
const ConversationSearch = lazyComponent(
  () =>
    import('@adea-ai/workspace-ui/workspace-utility-dialogs').then(
      ({ WorkspaceSearchDialog }) => WorkspaceSearchDialog
    ),
  { ssr: false, dismiss: (props) => props.onClose() }
)

const COPY_TOAST = 'octy-conversation-copy'

type ConversationProps = Readonly<{ workspaceId: string; channelId: string }>

/**
 * One conversation (Octy Mobile C2–C8): its history and the composer, the same surface the desktop
 * app uses. The workspace's machine is connected first, so sealed messages open here and a turn
 * runs on that machine, queued while it sleeps. Until the main machine approves this browser,
 * messages stay sealed and the page offers to ask.
 */
export function ConversationPage(props: ConversationProps) {
  return (
    <Show
      when={roamSessionAt(props.channelId)}
      fallback={
        <AgentHqQueryProvider worksOffline>
          {/* Each conversation starts afresh, so a draft or an unsent message never crosses over. */}
          <Show when={`${props.workspaceId}/${props.channelId}`} keyed>
            {(_conversation) => (
              <OwnerDecides workspaceId={props.workspaceId} channelId={props.channelId} />
            )}
          </Show>
        </AgentHqQueryProvider>
      }
    >
      {(at) => <RoamConversationPage workspaceId={props.workspaceId} at={at()} />}
    </Show>
  )
}

/** Octy's approvals in the conversation: its workspace's owner decides them here too. */
function OwnerDecides(props: ConversationProps) {
  const userId = useRemoteUserId()
  const ownsWorkspace = useViewerOwnsWorkspace({
    client: remoteClient(),
    workspaceId: () => props.workspaceId,
    userId,
  })
  const { setNavBadge } = useRemoteShell()
  const onAnswered = createHomeMark(loadRemoteApprovals, (on) => setNavBadge('home', on))
  return (
    <LeadApprovalAuthorityProvider value={() => ({ canDecide: ownsWorkspace(), onAnswered })}>
      <Conversation workspaceId={props.workspaceId} channelId={props.channelId} userId={userId()} />
    </LeadApprovalAuthorityProvider>
  )
}

/** Keeps the reply being written in the open thread. */
function KeptReply(props: Readonly<{ workspaceId: string; rootId: string }>) {
  useKeptDraft({ workspaceId: props.workspaceId, channelId: `thread:${props.rootId}` })
  return null
}

/** A conversation that no longer opens here, so Agents stops returning to it. */
function ConversationNotFound() {
  const { forgetConversation, refetchConversations } = useRemoteShell()
  const navigate = useNavigate()
  onSettled(() => {
    forgetConversation()
    refetchConversations()
  })
  return (
    <EmptyState
      title="Conversation not found"
      detail="It may have been deleted."
      actionLabel="All conversations"
      action={() => void navigate({ to: '/agents' })}
    />
  )
}

function Conversation(props: ConversationProps & Readonly<{ userId: string | undefined }>) {
  const client = remoteClient()
  const workspaceId = () => props.workspaceId
  const channels = useChannelListQuery(client, workspaceId)
  const agents = useAgentListQuery(client, workspaceId)
  const artifacts = useArtifactListQuery(client, workspaceId)
  const tasks = useTaskListQuery(client, workspaceId)
  const navigate = useNavigate()
  const { refetchConversations } = useRemoteShell()
  const markChannel = useMarkChannelReadMutation(client, workspaceId)
  const markThread = useMarkThreadReadMutation(client, workspaceId)
  useWorkspaceEventStream({
    workspaceId,
    url: () => client.workspaceEventStreamUrl(props.workspaceId),
    headers: () => client.eventStreamHeaders(),
  })
  // What was read without the server may be old.
  const queryClient = useQueryClient()
  onReconnect(() => void queryClient.invalidateQueries())
  // Read settled: a list still on its way would take the whole frame with it (`settledData`).
  const channel = () => settledData(channels)?.find((entry) => entry.id === props.channelId)
  const { workspace, refetchWorkspace, access, ready, machineRead } = useWorkspaceAccess(
    () => props.workspaceId,
    () => channel() !== undefined
  )
  /** Whether it is known who answers here: a message sent before that is posted for nobody to answer,
   * so its page waits. Without a network nothing is sent. */
  const knowsWith = () => settledData(agents) !== undefined || isOffline()
  /** Who the conversation is with, or what it is called when it is with more than one. */
  const title = () => {
    const current = channel()
    const agent = settledData(agents)?.find((entry) => entry.id === current?.agentId)
    return agent?.name ?? current?.title ?? 'Agents'
  }
  const [picking, setPicking] = createSignal(false)
  const [searching, setSearching] = createSignal(false)
  // Only the search names projects.
  const projects = useProjectListQuery(client, () => (searching() ? workspaceId() : undefined))
  const [found, setFound] = createSignal<string | null>(null)
  // Drafts live in the shared workspace store, keyed by conversation, as on the desktop.
  const draft = useWorkspaceState((state) => state.drafts[props.channelId] ?? '')
  useKeptDraft(props)
  const unsent = useUnsentMessages(
    props,
    // The conversation's first message goes before anything written after it.
    () =>
      access.state === 'ready' &&
      access() !== 'needs_approval' &&
      channel() !== undefined &&
      !remoteOpenings.pending(props.channelId),
    machineRead,
    () =>
      remoteOpenings.pending(props.channelId)
        ? (remoteOpenings.toSend(props.channelId) ?? remoteOpenings.unacknowledged(props.channelId))
            ?.submission.idempotencyKey
        : undefined
  )
  /** An opening written without a network waits with the others, under the key it already has. */
  const keepOpening = async (opening: PendingOpening, error: unknown): Promise<boolean> => {
    const kept = await unsent.keep(opening, error)
    if (kept) remoteOpenings.settle(opening.channelId)
    return kept
  }
  /** A send of the page's own that failed: an opening message, or one that waited for a network. */
  const sendFailed = (channelId: string, error?: unknown): boolean => {
    const opening = remoteOpenings.pending(channelId)
      ? remoteOpenings.unacknowledged(channelId)
      : undefined
    if (!opening) return unsent.failed(error)
    const giveBack = () => {
      const store = workspaceStore.getState()
      const retry = openingRetryDraft(store.drafts[channelId] ?? '', opening.submission)
      if (retry !== undefined) store.setDraft(channelId, retry)
      void unsent.openingSettled(opening.submission.idempotencyKey)
      remoteOpenings.returned(channelId)
    }
    if (!isUnsent(error)) {
      giveBack()
      return false
    }
    void keepOpening(opening, error).then((kept) => kept || giveBack())
    return true
  }
  // The network can go before the conversation itself opens, with nothing here yet to send its first
  // message: it is kept at once, so closing Octy does not lose it.
  createEffect(
    () => (isOffline() && !channel() ? remoteOpenings.toSend(props.channelId) : undefined),
    (opening) => {
      if (opening) void keepOpening(opening, new TypeError('No network'))
    }
  )
  const [threadRoot, setThreadRoot] = createSignal<string | null>(null)
  const threadDraft = useWorkspaceState((state) => state.drafts[`thread:${threadRoot()}`] ?? '')

  // The page stays while the person moves between conversations; what was open in one is not in the
  // next, and a conversation this list has not heard of yet is looked for once before it is missing.
  const [looked, setLooked] = createSignal<string>()
  createEffect(
    () => props.channelId,
    () => {
      setThreadRoot(null)
      setFound(null)
      setSearching(false)
    }
  )
  createEffect(
    // A list kept from before says nothing about a newer conversation: looked for again once back.
    () =>
      channels.isSuccess && !channel() && looked() !== props.channelId
        ? `${reconnectCount()} ${props.channelId}`
        : null,
    (missing) => {
      if (!missing) return
      const { channelId } = props
      // Back online, everything is read again already: this waits for that read, not for another.
      void channels.refetch({ cancelRefetch: false }).finally(() => {
        if (!offlineNow()) setLooked(channelId)
      })
    }
  )

  let savingCopy = false
  async function saveCopy() {
    if (savingCopy) return
    savingCopy = true
    try {
      const name = title()
      const people = new Map((agents.data ?? []).map((agent) => [agent.id, agent.name]))
      // The copy is still worth having when the member list can't be read.
      const coworkers = new Map(
        channel()?.kind === 'group'
          ? await client.listWorkspaceMembers(props.workspaceId).then(
              ({ members }) =>
                members.map((member) => [member.userId, member.displayName] as const),
              () => []
            )
          : []
      )
      const text = conversationMarkdown(
        name,
        await readConversation(client, props.workspaceId, props.channelId),
        (sender) =>
          sender.kind === 'agent'
            ? (people.get(sender.agentId) ?? 'Agent')
            : sender.kind === 'user'
              ? sender.userId === props.userId
                ? 'You'
                : coworkers.get(sender.userId)?.trim() || 'Teammate'
              : 'Octy'
      )
      if (!text) return void notifyInfo('Nothing to save yet', { key: COPY_TOAST })
      const how = await deliverCopy(copyFileName(name), text)
      if (how === 'saved') notifySuccess('Copy saved', { key: COPY_TOAST })
      if (how === 'copied') notifySuccess('Conversation copied', { key: COPY_TOAST })
    } catch {
      notifyWarning("Couldn't save a copy", {
        key: COPY_TOAST,
        description: 'Check your connection and try again.',
      })
    } finally {
      savingCopy = false
    }
  }

  return (
    <RemotePage
      title={title()}
      titleAction={() => setPicking(true)}
      layout="fill"
      aside={<ConversationTasks workspaceId={props.workspaceId} channelId={props.channelId} />}
    >
      <AgentPicker open={picking()} onClose={() => setPicking(false)} current={props} />
      <Switch>
        <Match when={remoteTasksSignedOut() || isSignedOut(workspace.error ?? channels.error)}>
          <SignedOut detail="Sign in again to see this conversation." />
        </Match>
        {/* Before the lists: a workspace that is gone refuses them too. */}
        <Match when={workspace.state === 'ready' && workspace() === null}>
          <ConversationNotFound />
        </Match>
        {/* Without a network, trying again can only fail: say so after the first try. */}
        <Match
          when={
            workspace.error ||
            channels.isLoadingError ||
            (agents.isLoadingError && !isOffline()) ||
            (isOffline() && !channel() && (channels.isSuccess || channels.failureCount > 0))
          }
        >
          <EmptyState
            announceAs="alert"
            title="Can't load this conversation"
            detail="Check your connection and try again."
            actionLabel="Try again"
            action={() => {
              refetchWorkspace()
              void queryClient.refetchQueries()
            }}
          />
        </Match>
        <Match
          when={
            !ready() ||
            channels.isPending ||
            (!channel() && looked() !== props.channelId) ||
            !knowsWith()
          }
        >
          <div class="px-4 py-6">
            <LoadingSkeleton label="Loading conversation" shape="chat" count={2} />
          </div>
        </Match>
        <Match when={!channel()}>
          <ConversationNotFound />
        </Match>
        <Match when={channel()}>
          {(current) => (
            <>
              <div class="flex min-h-0 flex-1 flex-col">
                <ConversationSurface
                  titledByHost
                  showWorkspaceMachinePicker={access() === 'connected' || access() === 'no_machine'}
                  agents={settledData(agents) ?? []}
                  artifacts={settledData(artifacts) ?? []}
                  channel={current()}
                  client={client}
                  currentUserId={props.userId}
                  draft={draft()}
                  onDraftChange={(value) => workspaceStore.getState().setDraft(current().id, value)}
                  initialSubmission={remoteOpenings.toSend(current().id) ?? unsent.submission()}
                  onInitialSubmissionTaken={remoteOpenings.taken}
                  retainedSubmission={remoteOpenings.retained(current().id)}
                  onSubmissionSettled={(channelId) => {
                    const opening = remoteOpenings.unacknowledged(channelId)
                    if (opening) void unsent.openingSettled(opening.submission.idempotencyKey)
                    remoteOpenings.settle(channelId)
                    unsent.settled()
                    refetchConversations()
                  }}
                  onInitialSubmissionFailed={sendFailed}
                  onHoldSubmission={unsent.hold}
                  onSubmissionUnsent={unsent.keep}
                  unsent={
                    <UnsentMessages messages={unsent.waiting()} onEdit={unsent.backToDraft} />
                  }
                  onOpenSearch={() => setSearching(true)}
                  // Both ask the server, which decides again whether this account may.
                  guestShares={isOffline() ? undefined : { linkOrigin: window.location.origin }}
                  onSaveCopy={isOffline() ? undefined : () => void saveCopy()}
                  onOpenTask={(id) =>
                    void navigate({ to: remoteTaskPath({ workspaceId: props.workspaceId, id }) })
                  }
                  onMarkRead={(lastReadSequence) =>
                    markChannel
                      .mutateAsync({ action: 'read', channelId: current().id, lastReadSequence })
                      .then(refetchConversations)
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
                  onThreadDraftChange={(value) =>
                    threadRoot() &&
                    workspaceStore.getState().setDraft(`thread:${threadRoot()}`, value)
                  }
                  onThreadChange={setThreadRoot}
                  searchTargetMessageId={found()}
                  tasks={settledData(tasks) ?? []}
                  threadDraft={threadDraft()}
                  threadRootMessageId={threadRoot()}
                  workspaceId={props.workspaceId}
                />
              </div>
              <Show when={threadRoot()} keyed>
                {(rootId) => <KeptReply workspaceId={props.workspaceId} rootId={rootId} />}
              </Show>
              <Show when={searching()}>
                <ConversationSearch
                  open
                  online={!isOffline()}
                  scopeChannelId={current().id}
                  agents={settledData(agents) ?? []}
                  artifacts={settledData(artifacts) ?? []}
                  channels={settledData(channels) ?? []}
                  client={client}
                  projects={settledData(projects) ?? []}
                  tasks={settledData(tasks) ?? []}
                  workspaceId={props.workspaceId}
                  onClose={() => setSearching(false)}
                  onSelect={(result) => {
                    if (result.kind === 'message') {
                      setThreadRoot(result.threadRootMessageId ?? null)
                      setFound(result.messageId ?? result.id)
                    }
                    setSearching(false)
                  }}
                />
              </Show>
            </>
          )}
        </Match>
      </Switch>
    </RemotePage>
  )
}
