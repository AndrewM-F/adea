import { useLocation, useNavigate } from '@tanstack/solid-router'
import { createEffect, createMemo, createSignal, onSettled, Show } from 'solid-js'
import { followDeviceTimeZone } from '@adea-ai/state/device-time-zone'
import { type JSX } from '@solidjs/web'
import type { PromptLinkResult } from '@adea-ai/types/prompt-link'

import { X } from '@lucide/solid'
import { ThemeProvider } from '@adea-ai/app-framework/appearance-host'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from '@adea-ai/ui/components/ui/sheet'
import { Toaster } from '@adea-ai/ui/components/ui/toast'

import lazyComponent from '../lazy-component'
import { createAsyncResource } from '@adea-ai/state/async-resource'
import {
  closePromptLinkReview,
  desktopPromptLinkUrl,
  watchPromptLinks,
} from '../../lib/prompt-link-host'
import { loadRemoteConversations } from '../../lib/remote-chat'
import {
  conversationAt,
  readLastConversation,
  remoteDestinationFor,
  remoteSettingsPath,
  writeLastConversation,
  type RemoteDestinationId,
} from '../../lib/remote-navigation'
import { noteRemotePage } from '../../lib/remote-back'
import { pollWhileVisible } from '../../lib/remote-dev-watch'
import { NEW_ROAM_SESSION, roamSessionAt } from '../../lib/remote-roam-conversations'
import { readRemoteProfile } from '../../lib/remote-profile'
import { useTasksWaiting } from '../../lib/remote-tasks'
import { watchVisibleViewport } from '../../lib/remote-viewport'
import { THEME_STYLESHEETS } from '../../lib/theme-stylesheets'
import { onReconnect } from '../../lib/offline/refetch'
import { RemoteBackground } from './offline/remote-background'
import { StaleLine } from './offline/stale-line'
import { ConversationList } from './shell/conversation-list'
import { RemoteBottomNav, RemoteRail } from './shell/remote-nav'
import {
  RemoteShellContext,
  type RemotePageChrome,
  type RemoteShellApi,
} from './shell/remote-shell-context'
import { RemoteTopBar } from './shell/remote-top-bar'

// A prompt link (adea#398) opened on the web: Octy has no new conversation composer, so the review
// hands the same draft to ADEA on this computer. Its chunk loads only when a link arrives.
const PromptLinkReview = lazyComponent(
  () =>
    import('@adea-ai/workspace-ui/prompt-link-review').then(
      ({ PromptLinkReview: Review }) => Review
    ),
  { ssr: false, dismiss: (props) => props.onClose() }
)

const CONVERSATIONS_REFRESH_MS = 60_000

/** Where the rail lists the conversations, so the drawer has no button. */
const RAIL_QUERY = '(min-width: 1024px)'

/**
 * Octy's frame (#423). Home, Tasks and Machines read across the account; Agents holds one
 * conversation. The conversations drawer opens over any of them and leads to Agents.
 *
 * Phones get the floating bottom bar, tablets an icon rail, and a wide window a labelled rail that
 * lists the conversations. The pages, routes and state are the same in all three, in a browser and
 * in the installed app.
 */
function ShellFrame(props: { children: JSX.Element }) {
  const location = useLocation()
  const navigate = useNavigate()
  const [promptLink, setPromptLink] = createSignal<PromptLinkResult>()
  onSettled(() => watchPromptLinks(window, (result) => setPromptLink(() => result)))
  // Styles read this on <html>, which also holds the dialogs and messages drawn outside this frame.
  onSettled(() => {
    const page = document.documentElement
    page.dataset['octyPage'] = ''
    return () => delete page.dataset['octyPage']
  })

  const [conversations, { refetch }] = createAsyncResource(loadRemoteConversations)
  const [profile, { refetch: refetchProfile }] = createAsyncResource(readRemoteProfile)
  onReconnect(() => {
    refetch()
    refetchProfile()
  })
  // One made or renamed elsewhere shows up here too.
  pollWhileVisible(refetch, () => conversations.loading, CONVERSATIONS_REFRESH_MS)
  const accountName = () => profile.latest?.displayName || profile.latest?.email || 'Account'
  const [drawerOpen, setDrawerOpen] = createSignal(false)
  const [keyboardOpen, setKeyboardOpen] = createSignal(false)
  onSettled(() => watchVisibleViewport(setKeyboardOpen))
  onSettled(followDeviceTimeZone)
  const [marked, setMarked] = createSignal<Partial<Record<RemoteDestinationId, boolean>>>({})
  const tasksWaiting = useTasksWaiting()
  // A waiting task marks both the page it is on and Home, which lists it.
  const badges = () => ({
    ...marked(),
    home: marked().home || tasksWaiting(),
    tasks: marked().tasks || tasksWaiting(),
  })
  const [page, setPage] = createSignal<RemotePageChrome | undefined>(undefined, {
    // A page names itself while it is set up, inside its own scope.
    ownedWrite: true,
  })

  createEffect(
    () => [location().state, location().pathname] as const,
    ([state, pathname]) => {
      noteRemotePage(state, pathname)
      // Going elsewhere, by Back as well, closes the drawer that lay over the page.
      setDrawerOpen(false)
    }
  )
  // A wide window lists the conversations in its rail.
  onSettled(() => {
    const wide = window.matchMedia(RAIL_QUERY)
    const close = () => {
      if (wide.matches) setDrawerOpen(false)
    }
    wide.addEventListener('change', close)
    return () => wide.removeEventListener('change', close)
  })
  // Shared surfaces link to a section of the desktop's Settings by hash.
  createEffect(
    () => remoteSettingsPath(location().hash),
    (to) => {
      if (to) void navigate({ to, replace: true })
    }
  )

  const [lastConversation, setLastConversation] = createSignal(readLastConversation())
  createEffect(
    () => conversationAt(location().pathname),
    (conversation) => {
      // One that is not made yet is nothing to come back to.
      if (!conversation || roamSessionAt(conversation.channelId)?.session === NEW_ROAM_SESSION)
        return
      setLastConversation(conversation)
      writeLastConversation(conversation)
    }
  )

  const shell: RemoteShellApi = {
    openConversations: () => {
      refetch()
      setDrawerOpen(true)
    },
    conversations,
    refetchConversations: refetch,
    lastConversation,
    forgetConversation: () => {
      setLastConversation(undefined)
      writeLastConversation(undefined)
    },
    // A block body: pages call this from an effect, where a returned value is read as a cleanup.
    setNavBadge: (id, on) => {
      setMarked((current) => ({ ...current, [id]: on }))
    },
    showPage: (chrome) => {
      setPage(() => chrome)
      return () => setPage((current) => (current === chrome ? undefined : current))
    },
  }

  const current = createMemo(() => remoteDestinationFor(location().pathname))
  const fill = () => page()?.layout === 'fill' || page()?.immersive === true
  // A page opened from another has its way back instead; the keyboard needs the bar's room.
  const showNav = () => !page()?.back && !page()?.immersive && !keyboardOpen()

  return (
    <RemoteShellContext value={shell}>
      <RemoteBackground />
      <div data-octy-shell="" class="bg-background text-foreground flex min-h-dvh">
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
              onClose={() => {
                closePromptLinkReview()
                setPromptLink(undefined)
              }}
            />
          )}
        </Show>
        <RemoteRail current={current()} lastConversation={lastConversation()} badges={badges()} />
        <div
          class={cn('flex min-w-0 flex-1 flex-col', {
            'h-(--octy-viewport)': fill(),
            // The floating bar covers the page's end, so the page ends above it.
            'max-md:pb-24': showNav(),
            'max-md:pb-safe': !showNav(),
          })}
        >
          <RemoteTopBar
            page={page()}
            accountName={accountName()}
            onOpenConversations={shell.openConversations}
          />
          <StaleLine />
          {props.children}
        </div>
        <Show when={showNav()}>
          <RemoteBottomNav
            current={current()}
            lastConversation={lastConversation()}
            badges={badges()}
          />
        </Show>
        <Sheet open={drawerOpen()} onOpenChange={setDrawerOpen}>
          <SheetContent side="start" closeButton={false}>
            {/* The sheet reaches the screen's edges, so its content keeps clear of a notch. */}
            <div class="shrink-0 pt-safe" />
            <SheetHeader>
              <div class="flex items-center justify-between gap-2">
                <SheetTitle>Conversations</SheetTitle>
                <ActionButton
                  variant="ghost"
                  size="icon-sm"
                  touchTarget="comfortable"
                  class="-me-8"
                  aria-label="Close conversations"
                  tooltip="Close"
                  onClick={() => setDrawerOpen(false)}
                >
                  <X aria-hidden="true" />
                </ActionButton>
              </div>
            </SheetHeader>
            <SheetBody class="flex flex-col">
              <div class="flex min-h-0 flex-1 flex-col pb-safe">
                <ConversationList onOpen={() => setDrawerOpen(false)} />
              </div>
            </SheetBody>
          </SheetContent>
        </Sheet>
        {/* Page feedback floats here, below the top bar so it never blocks the way back, and clear
            of the bottom bar and the rail, which large text would have it reach. */}
        <Toaster
          position="top-right"
          class="top-16 max-md:bottom-28 md:left-16 md:ms-auto md:w-auto lg:left-64"
        />
      </div>
    </RemoteShellContext>
  )
}

/** The frame with its theme, so an app left open follows the device from light to dark. */
export function RemoteShell(props: { children: JSX.Element }) {
  return (
    <ThemeProvider {...THEME_STYLESHEETS}>
      <ShellFrame>{props.children}</ShellFrame>
    </ThemeProvider>
  )
}
