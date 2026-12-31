import { createEffect, onSettled, untrack } from 'solid-js'
import { useLocation, useNavigate, useRouter } from '@tanstack/solid-router'
import { dismissNotice, notifyInfo, notifyWarning } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'

import { refreshGlance } from '../../../lib/native/glance'
import { onOpened, onReceivedInForeground, onTokenChange } from '../../../lib/native/push'
import { deepLinkPath } from '../../../lib/native/shell'
import {
  accountSettled,
  confirmOfflineAccount,
  onAccountChange,
  scheduleOfflineWarmup,
  startServiceWorker,
} from '../../../lib/offline/account'
import { offlineStore, outboxChanges } from '../../../lib/offline/current'
import { onReconnect } from '../../../lib/offline/refetch'
import { isOffline, offlineStatus, savedAtLabel } from '../../../lib/offline/status'
import { noteNoticeArrived } from '../../../lib/push/arrived'
import {
  adoptPushAddress,
  openNotice,
  renewPushDevice,
  staleNoticeCopy,
} from '../../../lib/push/client'
import { tryServer } from '../../../lib/remote-client'
import { conversationAt } from '../../../lib/remote-navigation'
import { taskCounts } from '../../../lib/remote-tasks'
import { useRemoteShell } from '../shell/remote-shell-context'

const OFFLINE_TOAST = 'octy-offline'
const UNSENT_TOAST = 'octy-unsent'

/** The pages kept for offline use, besides the one already on screen. */
const OFFLINE_ROUTES = ['/agents', '/tasks', '/machines', '/connections', '/settings'] as const

/** Coming back to Octy asks who is signed in no more often than this. */
const ACCOUNT_CHECK_MS = 60_000

/** Whether `to` itself is on screen. A page under it (one conversation, one setting) is another file. */
const onRoute = (to: string, pathname: string) =>
  (pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname) === to

async function settleAccount(first = false) {
  const signedIn = await (first ? accountSettled() : confirmOfflineAccount()).catch(() => undefined)
  if (signedIn) await renewPushDevice(signedIn).catch(() => undefined)
}

/** Unsent messages go out from their own conversation; these are the ones not open now. */
async function unsentElsewhere() {
  const kept = await offlineStore()
    .unsent()
    .catch(() => [])
  const open = conversationAt(window.location.pathname)
  return kept.filter(({ channelId }) => channelId !== open?.channelId)
}

/**
 * What runs behind every page (adea#431, adea#432): the background worker, who the kept data belongs
 * to, notifications that were opened, and the word that Octy is offline.
 */
export function RemoteBackground() {
  const router = useRouter()
  const navigate = useNavigate()
  const { setNavBadge } = useRemoteShell()
  const location = useLocation()
  // Home shows what a notification was about, so it carries no mark of its own.
  const markHome = () => {
    if (window.location.pathname !== '/home') setNavBadge('home', true)
  }
  /** No banner shows while Octy is on screen, so the page reads what it was about. */
  const noticeArrived = () => {
    markHome()
    noteNoticeArrived()
  }
  createEffect(
    () => location().pathname === '/home',
    (home) => {
      if (home) setNavBadge('home', false)
    }
  )
  const go = (href: string) => void navigate({ href })

  async function followNotice(noticeId: string) {
    try {
      const opened = await openNotice(noticeId)
      const stale = staleNoticeCopy(opened)
      if (stale) notifyInfo(stale, { key: 'octy-notice' })
      go(opened.href)
    } catch {
      notifyWarning("Couldn't open that notification", { key: 'octy-notice' })
    }
  }

  /** What the worker asked Home to open: a notification, or a page with no document of its own. */
  function followStart() {
    const { origin, search: asked } = window.location
    const search = new URLSearchParams(asked)
    const notice = search.get('notice')
    const page = search.get('open')
    if (window.location.pathname !== '/home' || (!notice && !page)) return
    const path = page && !notice ? deepLinkPath(new URL(page, origin).href, origin) : null
    // Replaced once: a push right after a replace leaves the asking address behind it, and Back
    // would open the page again.
    void navigate({ href: path ?? '/home', replace: true })
    if (notice) void followNotice(notice)
  }

  createEffect(
    () => [location().pathname, outboxChanges()],
    () => {
      void unsentElsewhere().then((elsewhere) => {
        if (elsewhere.length === 0) dismissNotice(UNSENT_TOAST)
      })
    }
  )

  async function pointToUnsent() {
    const elsewhere = await unsentElsewhere()
    const [first] = elsewhere
    if (!first) return
    notifyInfo(
      elsewhere.length === 1 ? '1 message is waiting' : `${elsewhere.length} messages are waiting`,
      {
        key: UNSENT_TOAST,
        description: 'Open the conversation to send it.',
        persistent: true,
        action: () => (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              dismissNotice(UNSENT_TOAST)
              go(
                `/agents/${encodeURIComponent(first.workspaceId)}/${encodeURIComponent(first.channelId)}`
              )
            }}
          >
            Open
          </Button>
        ),
      }
    )
  }

  onSettled(() => {
    const events = new AbortController()
    const { signal } = events
    followStart()
    void settleAccount(true).then(pointToUnsent)
    let stopOfflineWarmup: (() => void) | undefined
    void startServiceWorker().then((registration) => {
      if (!registration || signal.aborted) return
      stopOfflineWarmup = scheduleOfflineWarmup(
        () => {
          // The current page is already loaded; the other route trees wait for idle.
          const pathname = window.location.pathname
          return Promise.all(
            OFFLINE_ROUTES.filter((to) => !onRoute(to, pathname)).map((to) =>
              router.preloadRoute({ to })
            )
          )
        },
        {
          signal,
          // Home is the offline fallback document, not an optional route.
          preloadCore: () =>
            onRoute('/home', window.location.pathname)
              ? Promise.resolve()
              : router.preloadRoute({ to: '/home' }),
        }
      )
    })
    let checkedAt = Date.now()
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.visibilityState !== 'visible' || Date.now() - checkedAt < ACCOUNT_CHECK_MS)
          return
        checkedAt = Date.now()
        void settleAccount()
      },
      { signal }
    )
    window.addEventListener('online', tryServer, { signal })
    window.addEventListener('offline', tryServer, { signal })
    navigator.serviceWorker?.addEventListener(
      'message',
      ({ data }: MessageEvent<{ type?: string; noticeId?: string } | null>) => {
        if (data?.type === 'octy-notice' && data.noticeId) void followNotice(data.noticeId)
        else if (data?.type === 'octy-push') noticeArrived()
        else if (data?.type === 'octy-push-renew') void settleAccount()
      },
      { signal }
    )
    const stops = [
      onAccountChange(() => void settleAccount()),
      onOpened(({ noticeId }) => void followNotice(noticeId)),
      onReceivedInForeground(noticeArrived),
      onTokenChange((device) => void adoptPushAddress(device).catch(() => undefined)),
    ]
    return () => {
      events.abort()
      stopOfflineWarmup?.()
      for (const stop of stops) stop()
    }
  })

  // The phone's widget and ongoing notification follow what this page just learned.
  createEffect(taskCounts, (counts) => {
    if (counts !== undefined) void refreshGlance()
  })

  onReconnect(() => void settleAccount().then(pointToUnsent))

  // Said once: it covers the page's own controls, and StaleLine stays for as long as this lasts.
  createEffect(isOffline, (offline) => {
    if (!offline) return dismissNotice(OFFLINE_TOAST)
    const { savedAt } = untrack(offlineStatus)
    notifyWarning("You're offline", {
      key: OFFLINE_TOAST,
      ...(savedAt === undefined
        ? {}
        : { description: `Showing what we had at ${savedAtLabel(savedAt)}.` }),
    })
  })

  return null
}
