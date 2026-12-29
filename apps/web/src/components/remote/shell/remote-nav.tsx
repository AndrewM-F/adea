import { For, Show } from 'solid-js'
import { Dynamic } from '@solidjs/web'
import { Link } from '@tanstack/solid-router'
import { House, MessageCircle, MonitorSmartphone, SquareCheck } from '@lucide/solid'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { DotBadge } from '@adea-ai/ui/components/ui/badge'

import {
  REMOTE_DESTINATIONS,
  type ConversationRef,
  type RemoteDestinationId,
} from '../../../lib/remote-navigation'
import { tapFeedback } from '../../../lib/native/bridge'
import { ConversationList } from './conversation-list'

const ICON = {
  home: House,
  agents: MessageCircle,
  tasks: SquareCheck,
  machines: MonitorSmartphone,
} as const satisfies Record<RemoteDestinationId, typeof House>

type NavProps = {
  current: RemoteDestinationId | undefined
  /** Agents goes straight back to the conversation last open. */
  lastConversation: ConversationRef | undefined
  badges: Readonly<Partial<Record<RemoteDestinationId, boolean>>>
}

/** The four links, shared by the bottom bar and the rail. */
function Destinations(props: NavProps & { class: string; activeClass: string; compact?: boolean }) {
  return (
    <For each={REMOTE_DESTINATIONS}>
      {(destination) => {
        const target = () =>
          destination.id === 'agents' && props.lastConversation
            ? `/agents/${encodeURIComponent(props.lastConversation.workspaceId)}/${encodeURIComponent(props.lastConversation.channelId)}`
            : destination.to
        const active = () => props.current === destination.id
        const waiting = () => props.badges[destination.id] === true
        return (
          <Link
            to={target()}
            aria-current={active() ? 'page' : undefined}
            aria-label={waiting() ? `${destination.label}, needs you` : destination.label}
            class={cn(props.class, { [props.activeClass]: active() })}
            onClick={tapFeedback}
          >
            <span class="relative shrink-0">
              <Dynamic component={ICON[destination.id]} class="size-5" aria-hidden="true" />
              <Show when={waiting()}>
                <DotBadge placement="corner" />
              </Show>
            </span>
            <span
              class={props.compact ? 'max-lg:hidden' : 'max-w-full truncate @max-[18rem]:hidden'}
            >
              {destination.label}
            </span>
          </Link>
        )
      }}
    </For>
  )
}

/** Phones: a floating bar over the page's end. Text too large for four labels leaves the icons. */
export function RemoteBottomNav(props: NavProps) {
  return (
    <nav
      aria-label="Octy"
      class="@container pointer-events-none fixed inset-x-0 bottom-0 z-10 px-4 pb-safe md:hidden"
    >
      <div class="border-border bg-popover pointer-events-auto mx-auto mb-2 flex h-16 max-w-md gap-0.5 rounded-full border p-1.5 shadow-lg">
        <Destinations
          current={props.current}
          lastConversation={props.lastConversation}
          badges={props.badges}
          class="text-muted-foreground flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-full text-xs font-medium"
          activeClass="bg-primary-subtle text-foreground [&_svg]:text-primary"
        />
      </div>
    </nav>
  )
}

/** Tablets: icons. From 1024px: labels, with the conversations below them. */
export function RemoteRail(props: NavProps) {
  return (
    <div class="border-sidebar-border bg-sidebar text-sidebar-foreground sticky top-0 hidden h-dvh w-16 shrink-0 flex-col gap-1 overflow-y-auto border-e px-2 pt-safe pb-safe md:flex lg:w-64 lg:px-3">
      {/* A short window with large text has the links closer together, so none falls off its end. */}
      <nav aria-label="Octy" class="flex min-h-0 flex-col gap-1 py-3 lg:shrink-0">
        <Link
          to="/home"
          aria-label="Octy"
          class="mb-3 flex h-8 shrink-0 items-center gap-2 px-2 font-semibold"
        >
          <img src="/brand/octy-face.webp" alt="" width="28" height="28" class="size-7" />
          <span class="max-lg:hidden">Octy</span>
        </Link>
        <Destinations
          compact
          current={props.current}
          lastConversation={props.lastConversation}
          badges={props.badges}
          class="text-sidebar-muted-foreground hover:bg-surface-hover flex h-11 min-h-6 items-center gap-3 rounded-md px-3 text-sm font-medium max-lg:justify-center"
          activeClass="bg-primary-subtle text-foreground [&_svg]:text-primary"
        />
      </nav>
      <section aria-label="Conversations" class="flex min-h-40 flex-1 flex-col pb-3 max-lg:hidden">
        <ConversationList />
      </section>
    </div>
  )
}
