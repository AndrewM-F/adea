import { createAsyncResource } from '../../lib/async-resource'
import { For, Match, Switch } from 'solid-js'
import { Dynamic } from '@solidjs/web'
import { Link } from '@tanstack/solid-router'
import { FolderOpen, MessageCircle, MessagesSquare, Users } from '@lucide/solid'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'

import { loadRemoteConversations, type RemoteConversation } from '../../lib/remote-chat'
import { RemoteSignedOutError, seenAgo } from '../../lib/remote-machines'
import { RefreshButton } from './remote-machines-view'
import { RemotePageHeader, RemoteSection } from './remote-shell'

const KIND_ICON = {
  direct_agent: MessageCircle,
  group: Users,
  project: FolderOpen,
} as const

/** One conversation row; the whole row opens it. */
function ConversationRow(props: { conversation: RemoteConversation }) {
  const description = () =>
    [props.conversation.workspaceName, seenAgo(props.conversation.updatedAt)]
      .filter(Boolean)
      .join(' · ')
  return (
    <ItemGroupEntry
      variant="outline"
      size="lg"
      class="relative"
      media={<Dynamic component={KIND_ICON[props.conversation.kind]} aria-hidden="true" />}
    >
      <ItemTitle>
        <Link
          to="/chat/$workspaceId/$channelId"
          params={{
            workspaceId: props.conversation.workspaceId,
            channelId: props.conversation.channelId,
          }}
          class="after:absolute after:inset-0 after:rounded-lg"
        >
          {props.conversation.title}
        </Link>
      </ItemTitle>
      <ItemDescription>{description()}</ItemDescription>
    </ItemGroupEntry>
  )
}

/**
 * Chat (Octy Mobile C1). Every conversation across the account's workspaces, most recent first.
 * Opening one shows its history and composer; turns run on the workspace's machine.
 */
export function ChatPage() {
  const [conversations, { refetch }] = createAsyncResource(loadRemoteConversations)
  return (
    <>
      <RemotePageHeader
        title="Chat"
        action={<RefreshButton busy={conversations.loading} onRefresh={() => void refetch()} />}
      />
      <Switch>
        <Match when={conversations.error instanceof RemoteSignedOutError}>
          <EmptyState
            announceAs="alert"
            title="Signed out"
            detail="Sign in again to see your conversations."
            actionLabel="Sign in"
            action={() => window.location.assign('/auth/sign-in?returnTo=%2Fchat')}
          />
        </Match>
        <Match when={conversations.error}>
          <EmptyState
            announceAs="alert"
            title="Can't load conversations"
            detail="Check your connection and try again."
            actionLabel="Try again"
            action={() => void refetch()}
          />
        </Match>
        <Match when={conversations.loading && !conversations.latest}>
          <div class="flex flex-col gap-2" aria-busy="true" aria-label="Loading conversations">
            <For each={[0, 1, 2]}>{() => <Skeleton class="h-16 w-full" />}</For>
          </div>
        </Match>
        <Match when={conversations.latest?.length === 0}>
          <EmptyState
            icon={<MessagesSquare aria-hidden="true" />}
            title="No conversations yet"
            detail="Start one with Octy in ADEA on your Mac."
          />
        </Match>
        <Match when={conversations.latest}>
          {(list) => (
            <RemoteSection title="Recent" count={list().length}>
              <ItemGroup listLabel="Conversations">
                <For each={list()}>
                  {(conversation) => <ConversationRow conversation={conversation} />}
                </For>
              </ItemGroup>
            </RemoteSection>
          )}
        </Match>
      </Switch>
    </>
  )
}
