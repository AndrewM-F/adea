/**
 * Octy's service worker (adea#431, adea#432), served at `/octy-sw.js` by `start/service-worker.ts`.
 * It opens Octy's pages without a network and shows notifications while Octy is closed. It keeps no
 * private data: a push arrives empty, and what it was about is asked for with the person's session.
 */
import { openDatabase } from '../lib/offline/database'
import { OFFLINE_DATABASE, OFFLINE_LOCK, OFFLINE_STORES } from '../lib/offline/names'
import {
  forgetPushDeviceRecord,
  readPushDeviceRecord,
  readShownNotices,
  writeShownNotices,
} from '../lib/push/device-record'
import { isRemoteDocumentPath } from '../lib/remote-navigation'
import { noticesToShow, pendingAnswer, type PendingAnswer } from './notices'
import { answerDocument, answerFile, DOCUMENTS_CACHE, FILES_CACHE, shellRoute } from './shell'

/** The worker's global, as far as this file uses it: the DOM types the app compiles with lack it. */
type WorkerEvent = Event & { waitUntil(work: Promise<unknown>): void }
type WindowClient = {
  url: string
  focused: boolean
  visibilityState: string
  focus(): Promise<unknown>
  postMessage(message: unknown, transfer: readonly never[]): void
}
type WorkerScope = {
  location: { origin: string }
  caches: CacheStorage
  registration: ServiceWorkerRegistration
  clients: {
    claim(): Promise<void>
    matchAll(options: { type: 'window'; includeUncontrolled: true }): Promise<WindowClient[]>
    openWindow(url: string): Promise<unknown>
  }
  skipWaiting(): Promise<void>
  addEventListener(
    type: 'install' | 'activate' | 'push',
    listener: (event: WorkerEvent) => void
  ): void
  addEventListener(type: 'pushsubscriptionchange', listener: (event: WorkerEvent) => void): void
  addEventListener(
    type: 'fetch',
    listener: (
      event: WorkerEvent & { request: Request; respondWith(answer: Promise<Response>): void }
    ) => void
  ): void
  addEventListener(
    type: 'notificationclick',
    listener: (event: WorkerEvent & { notification: Notification }) => void
  ): void
}

const worker = globalThis as unknown as WorkerScope
const origin = worker.location.origin
const environment = {
  caches: worker.caches,
  fetch: (request: Request) => fetch(request),
  origin,
}

worker.addEventListener('install', (event) => event.waitUntil(worker.skipWaiting()))

worker.addEventListener('activate', (event) =>
  event.waitUntil(
    (async () => {
      const current = [FILES_CACHE, DOCUMENTS_CACHE]
      for (const name of await worker.caches.keys())
        if (name.startsWith('octy-') && !current.includes(name)) await worker.caches.delete(name)
      await worker.clients.claim()
    })()
  )
)

worker.addEventListener('fetch', (event) => {
  const route = shellRoute(event.request, origin)
  if (route === null) return
  if (route === 'sign-in') {
    // Someone may be about to sign in as another person: what is kept opens again only once the
    // server has said who it is.
    event.waitUntil(
      openDatabase(OFFLINE_DATABASE, OFFLINE_STORES)
        .put('meta', OFFLINE_LOCK, true)
        .catch(() => undefined)
    )
    return
  }
  event.respondWith(
    route === 'document'
      ? answerDocument(environment, event.request)
      : answerFile(environment, event.request, route)
  )
})

async function readPending(): Promise<PendingAnswer> {
  const device = await readPushDeviceRecord()
  if (!device) return { state: 'unregistered' }
  try {
    const answer = await fetch(
      `/api/v1/account/push/devices/${encodeURIComponent(device.deviceId)}/notices`,
      { credentials: 'same-origin', headers: { accept: 'application/json' } }
    )
    return pendingAnswer(answer.status, await answer.json().catch(() => null))
  } catch {
    return { state: 'unknown' }
  }
}

/** Safari ends a subscription whose pushes show nothing, even while the page is on screen. */
const mustAlwaysShow = /^((?!chrome|android).)*safari/i.test(navigator.userAgent)

async function onPush() {
  const answer = await readPending()
  const windows = await worker.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const watching = windows.filter(
    (client) => client.focused && client.visibilityState === 'visible'
  )
  // Octy is on screen: the page shows it in place, and a banner would only repeat it.
  for (const client of watching) client.postMessage({ type: 'octy-push' }, [])
  const shown = await readShownNotices()
  const notices = noticesToShow(answer, shown, Date.now())
  const ids = notices.flatMap(({ id }) => (id === null ? [] : [id]))
  // Forget first, so nothing below brings the record back.
  if (answer.state === 'unregistered') {
    const subscription = await worker.registration.pushManager.getSubscription()
    await subscription?.unsubscribe()
    await forgetPushDeviceRecord()
  } else if (ids.length > 0) await writeShownNotices([...shown, ...ids])
  if (watching.length > 0 && !mustAlwaysShow) return
  await Promise.all(
    notices.map(({ id, body }) =>
      worker.registration.showNotification('Octy', {
        body,
        tag: id ?? 'octy',
        icon: '/icons/octy-192.png',
        data: { noticeId: id },
      })
    )
  )
}

worker.addEventListener('push', (event) => event.waitUntil(onPush()))

/** A window on one of Octy's pages, which can follow a notification: sign-in and account pages cannot. */
const showsOcty = (url: string) => {
  const at = new URL(url)
  return at.origin === origin && isRemoteDocumentPath(at.pathname)
}

worker.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const data = event.notification.data as { noticeId?: unknown } | null
  const noticeId = typeof data?.noticeId === 'string' ? data.noticeId : null
  const page = noticeId ? `/home?notice=${encodeURIComponent(noticeId)}` : '/home'
  event.waitUntil(
    (async () => {
      const windows = await worker.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      })
      const open = windows.find((client) => showsOcty(client.url))
      if (!open) return worker.clients.openWindow(page)
      await open.focus()
      if (noticeId) open.postMessage({ type: 'octy-notice', noticeId }, [])
    })()
  )
})

// The browser replaced the subscription. An open page registers the new one now; otherwise Octy does
// the next time it opens.
worker.addEventListener('pushsubscriptionchange', (event) =>
  event.waitUntil(
    worker.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((windows) => windows[0]?.postMessage({ type: 'octy-push-renew' }, []))
  )
)
