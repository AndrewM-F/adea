import { createEffect, onSettled } from 'solid-js'
import { useLocation, useNavigate, useRouter } from '@tanstack/solid-router'
import { dismissNotice, notifyInfo, notifyWarning } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'

import { onOpened, onReceivedInForeground, onTokenChange } from '../../../lib/native/push'
import { deepLinkPath } from '../../../lib/native/shell'
import {
  accountSettled,
  confirmOfflineAccount,
  keepPagesForOffline,
  onAccountChange,
  startServiceWorker,
} from '../../../lib/offline/account'
import { offlineStore, outboxChanges } from '../../../lib/offline/current'
import { onReconnect } from '../../../lib/offline/refetch'
import { offlineStatus, savedAtLabel } from '../../../lib/offline/status'
import { noteNoticeArrived } from '../../../lib/push/arrived'
import {
  adoptPushAddress,
  openNotice,
  renewPushDevice,
  staleNoticeCopy,
} from '../../../lib/push/client'
import { remoteClient } from '../../../lib/remote-client'
import { conversationAt } from '../../../lib/remote-navigation'
import { useRemoteShell } from '../shell/remote-shell-context'

const OFFLINE_TOAST = 'octy-offline'
const UNSENT_TOAST = 'octy-unsent'

/** Any read tells whether the server is back; this one is the smallest every page needs. */
const tryServer = () =>
  void remoteClient()
    .listWorkspaces()
    .catch(() => undefined)

/** Coming back to Octy asks who is signed in no more often than this. */
const ACCOUNT_CHECK_MS = 60_000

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
    void startServiceWorker().then((registration) => {
      if (registration && !signal.aborted)
        return keepPagesForOffline(() =>
          Promise.all(
            (['/home', '/agents', '/tasks', '/machines', '/connections', '/settings'] as const).map(
              (to) => router.preloadRoute({ to })
            )
          )
        ).catch(() => undefined)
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
      for (const stop of stops) stop()
    }
  })

  onReconnect(() => void settleAccount().then(pointToUnsent))

  createEffect(offlineStatus, ({ offline, savedAt }) => {
    if (!offline) return dismissNotice(OFFLINE_TOAST)
    notifyWarning("You're offline", {
      key: OFFLINE_TOAST,
      persistent: true,
      ...(savedAt === undefined
        ? {}
        : { description: `Showing what we had at ${savedAtLabel(savedAt)}.` }),
      action: () => (
        <Button variant="outline" size="sm" onClick={tryServer}>
          Retry
        </Button>
      ),
    })
  })

  return null
}
