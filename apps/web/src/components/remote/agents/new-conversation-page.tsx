import { createMemo, createSignal, Match, onCleanup, Switch } from 'solid-js'
import { useNavigate } from '@tanstack/solid-router'
import {
  useAgentListQuery,
  useArtifactListQuery,
  useBoundMessageSend,
  useProjectListQuery,
} from '@adea-ai/data'
import { AgentHqQueryProvider } from '@adea-ai/data/provider'
import { useWorkspaceState, workspaceStore } from '@adea-ai/state'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import {
  NewConversationSurface,
  type NewConversationStart,
} from '@adea-ai/workspace-ui/new-conversation'
import {
  NEW_CONVERSATION_DRAFT,
  newConversationDraftAfterStart,
  newConversationTitle,
} from '@adea-ai/workspace-ui/new-conversation-model'
import { openingRetryDraft, sendOpeningAway } from '@adea-ai/workspace-ui/pending-openings'
import { DEFAULT_DIRECT_TITLE } from '@adea-ai/workspace-ui/workspace-model'

import { createAsyncResource } from '@adea-ai/state/async-resource'
import { onReconnect } from '../../../lib/offline/refetch'
import { loadRemoteAgents, remoteOpenings } from '../../../lib/remote-chat'
import { remoteClient } from '../../../lib/remote-client'
import { RemoteSignedOutError } from '../../../lib/remote-machines'
import { queueUnsent, useKeptDraft } from '../offline/unsent-messages'
import { RemotePage } from '../shell/remote-page'
import { useRemoteShell } from '../shell/remote-shell-context'
import { keepUnsent } from '../offline/unsent-messages'
import { AgentPicker } from './agent-picker'
import { useWorkspaceAccess } from './workspace-access'

type Chosen = Readonly<{ workspaceId?: string; agentId?: string }>

/**
 * New conversation on a phone or the web: the same surface the desktop app opens. The title picks
 * who it is with, across workspaces. Nothing is made until the first message is sent; that message
 * then travels to the conversation's own page, which sends it.
 */
export function NewConversationPage(props: Chosen) {
  return (
    <AgentHqQueryProvider worksOffline>
      <NewConversation workspaceId={props.workspaceId} agentId={props.agentId} />
    </AgentHqQueryProvider>
  )
}

/** Files picked for the message are this workspace's: they never go along to another one. */
function WorkspaceFiles() {
  onCleanup(() => workspaceStore.getState().setDraft(`attachments:${NEW_CONVERSATION_DRAFT}`, ''))
  return null
}

function NewConversation(props: Chosen) {
  const client = remoteClient()
  const navigate = useNavigate()
  const { refetchConversations, lastConversation } = useRemoteShell()
  const [everyone, { refetch }] = createAsyncResource(loadRemoteAgents)
  onReconnect(refetch)
  const [picking, setPicking] = createSignal(false)

  /** The agent asked for, else the lead of the workspace last used here, else the first one. */
  const chosen = createMemo(() => {
    const all = everyone.latest ?? []
    return (
      all.find(
        (entry) => entry.workspaceId === props.workspaceId && entry.agent.id === props.agentId
      ) ??
      all.find(
        (entry) => entry.workspaceId === (props.workspaceId ?? lastConversation()?.workspaceId)
      ) ??
      all[0]
    )
  })
  // Asked for anew only when another Agent is chosen, never because the lists were read again.
  const chosenAgentId = createMemo(() => chosen()?.agent.id)
  const asked = createMemo(() => ({ agentId: chosenAgentId() }))
  const workspaceId = () => chosen()?.workspaceId
  const { ready } = useWorkspaceAccess(workspaceId, () => true)
  const agents = useAgentListQuery(client, workspaceId)
  const artifacts = useArtifactListQuery(client, workspaceId)
  const projects = useProjectListQuery(client, workspaceId)
  const draft = useWorkspaceState((state) => state.drafts[NEW_CONVERSATION_DRAFT] ?? '')
  // One text, whoever it ends up going to: picking another agent keeps it.
  useKeptDraft({ workspaceId: 'any', channelId: NEW_CONVERSATION_DRAFT })

  let made: Readonly<{ workspaceId: string; channelId: string }> | undefined
  const bindSend = useBoundMessageSend(
    client,
    () => made?.workspaceId ?? '',
    () => made?.channelId ?? ''
  )

  async function start(workspace: string, started: NewConversationStart, left: () => boolean) {
    const { submission } = started
    const known = everyone.latest?.find(
      (entry) => entry.workspaceId === workspace && entry.agent.id === started.agentId
    )
    // The composer keeps one key for an unchanged message, so sending it again after a lost answer
    // finds the conversation already made instead of making a second one.
    const { channel } = await client.createDirectAgentTopic(workspace, {
      agentId: started.agentId,
      idempotencyKey: `topic:${submission.idempotencyKey}`,
      title: known?.channelId ? newConversationTitle(submission.bodyText) : DEFAULT_DIRECT_TITLE,
      ...(started.projectId ? { projectId: started.projectId } : {}),
    })
    // Kept before the draft goes: the conversation's page may be closed before it could send this.
    await queueUnsent(workspace, channel.id, {
      submission,
      requestedChoices: started.requestedChoices,
    })
    const store = workspaceStore.getState()
    const next = newConversationDraftAfterStart(
      true,
      store.drafts[NEW_CONVERSATION_DRAFT] ?? '',
      submission.bodyText
    )
    if (next !== undefined) store.setDraft(NEW_CONVERSATION_DRAFT, next)
    const opening = {
      channelId: channel.id,
      requestedChoices: started.requestedChoices,
      submission,
    }
    remoteOpenings.start(opening)
    refetchConversations()
    // The person went elsewhere meanwhile: they stay there, and the message goes out all the same.
    if (left()) {
      remoteOpenings.taken(channel.id)
      const conversation = { workspaceId: workspace, channelId: channel.id }
      made = conversation
      try {
        await sendOpeningAway({
          agent: known?.agent,
          channel,
          client,
          current: () => true,
          opening,
          post: bindSend(),
        })
        remoteOpenings.settle(channel.id)
      } catch (error) {
        // Without a network it waits here, as it would have in its conversation.
        if (await keepUnsent(conversation, opening, error)) return remoteOpenings.settle(channel.id)
        const now = workspaceStore.getState()
        const retry = openingRetryDraft(now.drafts[channel.id] ?? '', submission)
        if (retry !== undefined) now.setDraft(channel.id, retry)
        remoteOpenings.returned(channel.id)
        notifyError('Not sent. Your draft is kept.', {
          key: `composer-not-sent:${channel.id}`,
          description: known?.agent.name ?? channel.title,
        })
      }
      return
    }
    await navigate({
      to: '/agents/$workspaceId/$channelId',
      params: { workspaceId: workspace, channelId: channel.id },
      replace: true,
    })
  }

  return (
    <RemotePage
      title="New conversation"
      titleAction={() => setPicking(true)}
      back="/agents"
      layout="fill"
    >
      <AgentPicker
        open={picking()}
        onClose={() => setPicking(false)}
        current={{ workspaceId: workspaceId(), agentId: chosen()?.agent.id }}
        onPick={(entry) =>
          void navigate({
            to: '/agents/new',
            search: { workspace: entry.workspaceId, agent: entry.agent.id },
            replace: true,
          })
        }
      />
      <Switch>
        <Match when={everyone.error instanceof RemoteSignedOutError}>
          <EmptyState
            announceAs="alert"
            title="Signed out"
            detail="Sign in again to start a conversation."
            actionLabel="Sign in"
            action={() => window.location.assign('/auth/sign-in?returnTo=%2Fagents%2Fnew')}
          />
        </Match>
        <Match when={(everyone.error && !everyone.latest) || agents.isError}>
          <EmptyState
            announceAs="alert"
            title="Can’t load your agents"
            detail="Check your connection and try again."
            actionLabel="Try again"
            action={() => {
              refetch()
              void agents.refetch()
            }}
          />
        </Match>
        <Match when={everyone.latest?.length === 0}>
          <EmptyState
            title="No agents yet"
            detail="Open ADEA on your computer once to set up Octy."
          />
        </Match>
        <Match when={!everyone.latest || agents.isPending || !ready()}>
          <div class="p-4">
            <LoadingSkeleton label="Loading your agents" count={3} />
          </div>
        </Match>
        <Match when={workspaceId()} keyed>
          {(workspace) => (
            <div class="min-h-0 flex-1 overflow-y-auto">
              <WorkspaceFiles />
              <NewConversationSurface
                agents={agents.data ?? []}
                artifacts={artifacts.data ?? []}
                client={client}
                draft={draft()}
                start={asked()}
                onDraftChange={(value) =>
                  workspaceStore.getState().setDraft(NEW_CONVERSATION_DRAFT, value)
                }
                onStart={(started, left) => start(workspace, started, left)}
                projects={projects.data ?? []}
                workspaceId={workspace}
              />
            </div>
          )}
        </Match>
      </Switch>
    </RemotePage>
  )
}
