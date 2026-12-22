import { Link, useLocation } from '@tanstack/solid-router'
import { createSignal, For, onSettled, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import type { PromptLinkResult } from '@adea-ai/types/prompt-link'

import lazyComponent from '../lazy-component'
import { desktopPromptLinkUrl, watchPromptLinks } from '../../lib/prompt-link-host'

// A prompt link (adea#398) opened on the web: Octy has no new conversation composer, so the review
// hands the same draft to ADEA on this computer. Its chunk loads only when a link arrives.
const PromptLinkReview = lazyComponent(
  () =>
    import('@adea-ai/workspace-ui/prompt-link-review').then(
      ({ PromptLinkReview: Review }) => Review
    ),
  { ssr: false }
)
import { CircleUser, House, MessagesSquare, ShieldCheck, Users } from '@lucide/solid'
import { Toaster } from '@adea-ai/ui/components/ui/toast'

/**
 * Octy's frame. A phone gets the mockups' bottom tab bar; a wider window gets the
 * same destinations in a left rail, with the page in a readable column beside it.
 *
 * Destinations follow the Octy Mobile canvas: Today, Approvals, Chat, Team and Me. Machines sits
 * under Me as on the canvas ("Paired Macs").
 *
 * An open conversation fills the window instead: its own header and composer, no phone tab bar.
 */
const DESTINATIONS = [
  { to: '/today', label: 'Today', icon: House },
  { to: '/approvals', label: 'Approvals', icon: ShieldCheck },
  { to: '/chat', label: 'Chat', icon: MessagesSquare },
  { to: '/team', label: 'Team', icon: Users },
  { to: '/me', label: 'Me', icon: CircleUser },
] as const

/** An open conversation: `/chat/<workspace>/<conversation>`. */
const CONVERSATION_PATH = /^\/chat\/[^/]+\/[^/]+\/?$/

export function RemoteShell(props: { children: JSX.Element }) {
  const location = useLocation()
  const fill = () => CONVERSATION_PATH.test(location().pathname)
  const [promptLink, setPromptLink] = createSignal<PromptLinkResult>()
  onSettled(() => watchPromptLinks(window, (result) => setPromptLink(() => result)))
  return (
    <div class="bg-background text-foreground flex min-h-dvh">
      <Show when={promptLink()}>
        {(result) => (
          <PromptLinkReview
            result={result()}
            existingDraft=""
            onOpenInDesktop={() =>
              void desktopPromptLinkUrl(result()).then((url) => {
                if (url) window.location.assign(url)
              })
            }
            onClose={() => setPromptLink(undefined)}
          />
        )}
      </Show>
      <nav
        aria-label="Octy"
        class="border-sidebar-border bg-sidebar text-sidebar-foreground sticky top-0 hidden h-dvh w-56 shrink-0 flex-col gap-1 border-e px-3 py-4 md:flex"
      >
        <a href="/today" class="mb-4 flex items-center gap-2 px-2 text-base font-semibold">
          <img src="/brand/octy-face.webp" alt="" width="28" height="28" class="size-7" />
          Octy
        </a>
        <For each={DESTINATIONS}>
          {(destination) => (
            <Link
              to={destination.to}
              class="text-sidebar-muted-foreground hover:bg-surface-hover flex min-h-10 items-center gap-3 rounded-md px-3 text-sm font-medium"
              activeProps={{ class: 'bg-primary-subtle text-primary', 'aria-current': 'page' }}
            >
              <destination.icon class="size-4" aria-hidden="true" />
              {destination.label}
            </Link>
          )}
        </For>
      </nav>
      <div class="flex min-w-0 flex-1 flex-col">
        <Show
          when={!fill()}
          fallback={
            <main class="mx-auto flex h-dvh w-full max-w-3xl min-h-0 flex-col px-4 pt-3 pb-safe md:px-8 md:pt-6">
              {props.children}
            </main>
          }
        >
          <main class="mx-auto w-full max-w-3xl flex-1 px-4 pt-4 pb-24 md:px-8 md:pt-10 md:pb-10">
            {props.children}
          </main>
          <nav
            aria-label="Octy"
            class="border-border bg-background/95 fixed inset-x-0 bottom-0 z-10 flex pb-safe border-t backdrop-blur md:hidden"
          >
            <For each={DESTINATIONS}>
              {(destination) => (
                <Link
                  to={destination.to}
                  class="text-muted-foreground flex min-h-14 flex-1 flex-col items-center justify-center gap-1 text-xs font-medium"
                  activeProps={{ class: 'text-primary', 'aria-current': 'page' }}
                >
                  <destination.icon class="size-5" aria-hidden="true" />
                  {destination.label}
                </Link>
              )}
            </For>
          </nav>
        </Show>
      </div>
      {/* Page feedback floats here, below the page header so it never blocks the header's way back. */}
      <Toaster position="top-right" class="top-16" />
    </div>
  )
}

/** A page's title row: the heading, and at most one action on the right. */
export function RemotePageHeader(props: { title: string; action?: JSX.Element }) {
  return (
    <header class="mb-5 flex min-h-10 items-center gap-3">
      <h1 class="min-w-0 flex-1 truncate text-2xl font-semibold tracking-tight">{props.title}</h1>
      {props.action}
    </header>
  )
}

/** A small uppercase section label, as the mockups use above each list. */
export function RemoteSection(props: { title: string; count?: number; children: JSX.Element }) {
  return (
    <section class="mb-6 flex flex-col gap-2">
      <h2 class="text-muted-foreground flex items-center justify-between font-mono text-xs font-semibold tracking-widest uppercase">
        {props.title}
        {props.count !== undefined ? <span>{props.count}</span> : null}
      </h2>
      {props.children}
    </section>
  )
}
