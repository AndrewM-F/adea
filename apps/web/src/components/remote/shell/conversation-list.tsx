import { createMemo, createSignal, For, Match, onCleanup, Show, Switch } from 'solid-js'
import { Dynamic } from '@solidjs/web'
import { Link, useLocation } from '@tanstack/solid-router'
import { FolderOpen, MessageCircle, Plus, Search, Users } from '@lucide/solid'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { OCTY_FACE_SRC } from '@adea-ai/app-ui/lib/octy'
import { AgentAvatarMark } from '@adea-ai/workspace-ui/agent-avatars'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { DotBadge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@adea-ai/ui/components/ui/input-group'
import { keepFocus } from '@adea-ai/workspace-ui/roam/keep-place'

import type { RemoteConversation } from '../../../lib/remote-chat'
import {
  conversationKey,
  groupConversations,
  readPinnedConversations,
  writePinnedConversations,
} from '../../../lib/remote-conversation-list'
import { RemoteSignedOutError, seenAgo } from '../../../lib/remote-machines'
import { conversationAt } from '../../../lib/remote-navigation'
import { roamConversations } from '../../../lib/remote-roam'
import { roamSessionAt, withRoamConversations } from '../../../lib/remote-roam-conversations'
import { ConversationActions } from '../agents/conversation-actions'
import { useNow } from '../tasks/conversation-tasks'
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
  // Those of Pi Roam come from the person's machines, and only while a list is on screen.
  onCleanup(roamConversations.follow())
  const all = createMemo(() =>
    withRoamConversations(conversations.latest ?? [], roamConversations.rows())
  )
  const groups = createMemo(() => groupConversations(all(), pinned(), query()))
  const empty = () => groups().pinned.length + groups().recent.length === 0
  // A list read again keeps an unchanged row, so its age follows a clock, not the read.
  const now = useNow()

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
          <For each={rows()} keyed={conversationKey}>
            {(conversation) => (
              <ConversationRow
                conversation={conversation()}
                now={now()}
                current={conversationKey(conversation()) === open()}
                pinned={pinned().includes(conversationKey(conversation()))}
                onOpen={() => props.onOpen?.()}
                onTogglePin={() => togglePin(conversation())}
              />
            )}
          </For>
        </ul>
      </section>
    </Show>
  )

  return (
    <div ref={keepFocus} class="flex min-h-0 flex-1 flex-col gap-3">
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
          <Match when={conversations.error && !conversations.latest}>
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
            <p role="status" class="text-muted-foreground px-2 py-6 text-center text-sm">
              {query().trim() ? 'No matching conversations' : 'No conversations yet'}
            </p>
          </Match>
          <Match when={conversations.latest}>
            {section('Pinned', () => groups().pinned)}
            {section('Recent', () => groups().recent)}
          </Match>
        </Switch>
      </div>
      <Button
        as={Link}
        to="/agents/new"
        size="lg"
        touchTarget="comfortable"
        class="shrink-0"
        onClick={() => props.onOpen?.()}
      >
        <Plus aria-hidden="true" />
        New conversation
      </Button>
    </div>
  )
}

function ConversationRow(props: {
  conversation: RemoteConversation
  now: number
  current: boolean
  pinned: boolean
  onOpen: () => void
  onTogglePin: () => void
}) {
  const detail = () =>
    [props.conversation.workspaceName, seenAgo(props.conversation.updatedAt, props.now)]
      .filter(Boolean)
      .join(' · ')
  // An open conversation is being read.
  const unread = () => props.conversation.unread && !props.current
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
        <span class="bg-muted text-muted-foreground relative flex size-8 shrink-0 items-center justify-center rounded-md">
          <Show
            when={roamSessionAt(props.conversation.channelId)}
            fallback={
              <Dynamic
                component={KIND_ICON[props.conversation.kind]}
                class="size-4"
                aria-hidden="true"
              />
            }
          >
            <AgentAvatarMark src={OCTY_FACE_SRC} class="size-4 shrink-0" />
          </Show>
          <Show when={unread()}>
            <DotBadge placement="corner" />
          </Show>
        </span>
        <span class="flex min-w-0 flex-1 flex-col">
          <span class={cn('truncate text-sm', unread() ? 'font-semibold' : 'font-medium')}>
            {props.conversation.title}
          </span>
          <span class="text-muted-foreground truncate text-xs">
            {unread() ? `Unread · ${detail()}` : detail()}
          </span>
        </span>
      </Link>
      <ConversationActions
        conversation={props.conversation}
        current={props.current}
        pinned={props.pinned}
        onTogglePin={props.onTogglePin}
      />
    </li>
  )
}
