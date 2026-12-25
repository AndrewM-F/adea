import { createMemo, createSignal, For, Match, Show, Switch } from 'solid-js'
import { Dynamic } from '@solidjs/web'
import { Link, useLocation } from '@tanstack/solid-router'
import { FolderOpen, MessageCircle, Pin, PinOff, Search, Users } from '@lucide/solid'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@adea-ai/ui/components/ui/input-group'

import type { RemoteConversation } from '../../../lib/remote-chat'
import {
  conversationKey,
  groupConversations,
  readPinnedConversations,
  writePinnedConversations,
} from '../../../lib/remote-conversation-list'
import { RemoteSignedOutError, seenAgo } from '../../../lib/remote-machines'
import { conversationAt } from '../../../lib/remote-navigation'
import { useRemoteShell } from './remote-shell-context'

const KIND_ICON = { direct_agent: MessageCircle, group: Users, project: FolderOpen } as const

/**
 * Every conversation, whichever page is open: search, pinned, then recent. Choosing one opens it in
 * Agents. The drawer shows it on phones and tablets, the rail in a wide window.
 */
export function ConversationList(props: { onOpen?: () => void }) {
  const { conversations, refetchConversations } = useRemoteShell()
  const location = useLocation()
  const [query, setQuery] = createSignal('')
  const [pinned, setPinned] = createSignal(readPinnedConversations())
  const open = () => {
    const at = conversationAt(location().pathname)
    return at && conversationKey(at)
  }
  const groups = createMemo(() => groupConversations(conversations.latest ?? [], pinned(), query()))
  const empty = () => groups().pinned.length + groups().recent.length === 0

  function togglePin(conversation: RemoteConversation) {
    const key = conversationKey(conversation)
    const next = pinned().includes(key)
      ? pinned().filter((entry) => entry !== key)
      : [...pinned(), key]
    setPinned(next)
    writePinnedConversations(next)
  }

  const section = (label: string, rows: () => readonly RemoteConversation[]) => (
    <Show when={rows().length > 0}>
      <section class="flex flex-col gap-1">
        <h3 class="text-muted-foreground px-2 text-xs font-semibold">{label}</h3>
        <ul class="flex flex-col" aria-label={label}>
          <For each={rows()}>
            {(conversation) => (
              <ConversationRow
                conversation={conversation}
                current={conversationKey(conversation) === open()}
                pinned={pinned().includes(conversationKey(conversation))}
                onOpen={() => props.onOpen?.()}
                onTogglePin={() => togglePin(conversation)}
              />
            )}
          </For>
        </ul>
      </section>
    </Show>
  )

  return (
    <div class="flex min-h-0 flex-1 flex-col gap-3">
      <InputGroup size="lg" class="shrink-0">
        <InputGroupAddon>
          <Search aria-hidden="true" />
        </InputGroupAddon>
        <InputGroupInput
          type="search"
          aria-label="Search conversations"
          placeholder="Search conversations"
          value={query()}
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
      </InputGroup>
      <div class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
        <Switch>
          <Match when={conversations.error instanceof RemoteSignedOutError}>
            <EmptyState
              title="Signed out"
              detail="Sign in again to see your conversations."
              actionLabel="Sign in"
              action={() => window.location.assign('/auth/sign-in?returnTo=%2Fagents')}
            />
          </Match>
          <Match when={conversations.error}>
            <EmptyState
              title="Can't load conversations"
              detail="Check your connection and try again."
              actionLabel="Try again"
              action={refetchConversations}
            />
          </Match>
          <Match when={!conversations.latest}>
            <LoadingSkeleton label="Loading conversations" />
          </Match>
          <Match when={empty()}>
            <p class="text-muted-foreground px-2 py-6 text-center text-sm">
              {query().trim() ? 'No matching conversations' : 'No conversations yet'}
            </p>
          </Match>
          <Match when={conversations.latest}>
            {section('Pinned', () => groups().pinned)}
            {section('Recent', () => groups().recent)}
          </Match>
        </Switch>
      </div>
    </div>
  )
}

function ConversationRow(props: {
  conversation: RemoteConversation
  current: boolean
  pinned: boolean
  onOpen: () => void
  onTogglePin: () => void
}) {
  const detail = () =>
    [props.conversation.workspaceName, seenAgo(props.conversation.updatedAt)]
      .filter(Boolean)
      .join(' · ')
  return (
    <li
      class={cn('hover:bg-surface-hover flex items-center rounded-lg', {
        'bg-primary-subtle': props.current,
      })}
    >
      <Link
        to="/agents/$workspaceId/$channelId"
        params={{
          workspaceId: props.conversation.workspaceId,
          channelId: props.conversation.channelId,
        }}
        aria-current={props.current ? 'page' : undefined}
        onClick={() => props.onOpen()}
        class="flex min-h-14 min-w-0 flex-1 items-center gap-3 px-2"
      >
        <span class="bg-muted text-muted-foreground flex size-8 shrink-0 items-center justify-center rounded-md">
          <Dynamic
            component={KIND_ICON[props.conversation.kind]}
            class="size-4"
            aria-hidden="true"
          />
        </span>
        <span class="flex min-w-0 flex-1 flex-col">
          <span class="truncate text-sm font-medium">{props.conversation.title}</span>
          <span class="text-muted-foreground truncate text-xs">{detail()}</span>
        </span>
      </Link>
      <ActionButton
        variant="ghost"
        size="icon-xs"
        touchTarget="comfortable"
        aria-label={`${props.pinned ? 'Unpin' : 'Pin'} ${props.conversation.title}`}
        tooltip={props.pinned ? 'Unpin' : 'Pin'}
        onClick={() => props.onTogglePin()}
      >
        <Show when={props.pinned} fallback={<Pin aria-hidden="true" />}>
          <PinOff aria-hidden="true" />
        </Show>
      </ActionButton>
    </li>
  )
}
