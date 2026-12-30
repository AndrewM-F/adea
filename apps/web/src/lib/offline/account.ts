import {
  accountStorageIsFor,
  claimAccountStorage,
  signOutAccountStorage,
} from '@adea-ai/workspace-ui/account-storage'

import { DOCUMENTS_CACHE } from '../../service-worker/shell'
import { usesLessData } from '../data-use'
import { forgetPushDevice } from '../push/client'
import { remoteUserId } from '../remote-client'
import { clearGlance } from '../native/glance'
import { nativeShell } from '../native/shell'
import { offlineStore } from './current'
import { readSignedIn, type SignedIn } from './session'

type AccountChanges = Pick<BroadcastChannel, 'addEventListener' | 'close'> & {
  postMessage(message: unknown, transfer: readonly never[]): void
}
const accountChanges = (): AccountChanges | undefined =>
  typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel('octy-account')

/** Tells Octy's other tabs that who is signed in may have changed, so each asks the server. */
function announceAccountChange(): void {
  const channel = accountChanges()
  channel?.postMessage('changed', [])
  channel?.close()
}

/** Runs `listener` when another tab signed in or out. Answers with how to stop. */
export function onAccountChange(listener: () => void): () => void {
  const channel = accountChanges()
  channel?.addEventListener('message', listener)
  return () => channel?.close()
}

/** This page signed out itself and is about to go: its own word to other tabs is not for it. */
let leaving = false

/** The sign-in this browser's storage was last claimed for: its account id, then its Adea user id. */
const CLAIMED_KEY = 'octy:claimed-for'

/**
 * Makes this browser's machine approvals and other kept state this person's, deleting another's.
 * The workspace app names people by their Adea user id, so that one is asked for the first time.
 */
async function claimBrowser(owner: string): Promise<void> {
  const [claimedOwner, claimedUser] = (localStorage.getItem(CLAIMED_KEY) ?? '').split(' ')
  if (claimedOwner === owner && claimedUser && accountStorageIsFor(claimedUser)) return
  const userId = await remoteUserId()
  if (!userId) throw new Error('This browser could not be checked')
  await claimAccountStorage(userId)
  localStorage.setItem(CLAIMED_KEY, `${owner} ${userId}`)
}

function removeOctyKeys() {
  for (const storage of [localStorage, sessionStorage])
    for (const key of Object.keys(storage)) if (key.startsWith('octy:')) storage.removeItem(key)
}

/**
 * Opens what is kept here for the person who is signed in, and for them alone. Another person's is
 * deleted, with this browser's approval for their machines. A page that shows someone else loads
 * again, since everything it holds is theirs. Nothing changes while the server cannot be reached.
 */
export async function confirmOfflineAccount(): Promise<SignedIn | null | undefined> {
  const signedIn = await readSignedIn()
  if (leaving) return null
  if (signedIn === undefined) return undefined
  const found = await offlineStore()
    .confirm(signedIn?.owner ?? null)
    .catch(() => undefined)
  if (found === 'other-page') {
    // Signed out: the server sends this page to sign in. Another person: this page may not be theirs.
    if (signedIn === null) window.location.reload()
    else window.location.replace('/home')
    return new Promise(() => undefined)
  }
  if (signedIn === null) {
    void clearGlance()
    return null
  }
  if (found === 'replaced') {
    removeOctyKeys()
    await clearGlance()
  }
  await claimBrowser(signedIn.owner)
  if (found === 'replaced' || found === 'new') announceAccountChange()
  if (found === 'replaced') {
    // This page already read the other person's layout and pins.
    window.location.reload()
    return new Promise(() => undefined)
  }
  return signedIn
}

let settled: ReturnType<typeof confirmOfflineAccount> | undefined

/**
 * Resolves once this page knows whose browser storage it has, so no machine is reached with the
 * keys of whoever used this browser before. The first one asks; without a network it still settles.
 */
export function accountSettled(): ReturnType<typeof confirmOfflineAccount> {
  settled ??= confirmOfflineAccount()
  settled.catch(() => (settled = undefined))
  return settled
}

/**
 * After signing out: nothing of the account stays in this browser. The server stopped sending
 * notifications here when the sign-in ended. Each part is on its own, so one that fails never keeps
 * the others back.
 */
export async function clearOfflineAccount(): Promise<void> {
  leaving = true
  const caches = globalThis.caches
  await Promise.allSettled([
    clearGlance(),
    forgetPushDevice(),
    offlineStore().purge(),
    caches
      ?.keys()
      .then((names) =>
        Promise.all(
          names
            .filter((name) => name.startsWith('octy-documents'))
            .map((name) => caches.delete(name))
        )
      ),
  ])
  signOutAccountStorage()
  removeOctyKeys()
  announceAccountChange()
}

/** Starts the background worker, where the browser has one. The page works the same without it. */
export async function startServiceWorker(): Promise<ServiceWorkerRegistration | undefined> {
  if (!('serviceWorker' in navigator) || nativeShell()?.supported === false) return undefined
  try {
    return await navigator.serviceWorker.register('/octy-sw.js')
  } catch (error) {
    console.warn('[octy] The background worker did not start', error)
    return undefined
  }
}

const ignore = (event: Event) => event.preventDefault()

/** Warmup options shared by the immediate and idle-scheduled passes. */
export type OfflineWarmupOptions = Readonly<{ signal?: AbortSignal }>

/** The current page's own files are worth keeping even if the person leaves soon. */
const CURRENT_IDLE_TIMEOUT_MS = 2_000
const CURRENT_FALLBACK_MS = 1_000
/** Other route trees and Home's document can wait for a quieter moment. */
const DEFERRED_IDLE_TIMEOUT_MS = 5_000
const DEFERRED_FALLBACK_MS = 2_000

function canKeepPages(): boolean {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator && !usesLessData()
}

/** Resolves once the worker controls this page, or false when it cannot or we were cancelled. */
async function whenControlled(signal?: AbortSignal): Promise<boolean> {
  if (!canKeepPages() || signal?.aborted) return false
  try {
    await navigator.serviceWorker.ready
  } catch {
    return false
  }
  if (signal?.aborted) return false
  if (navigator.serviceWorker.controller) return true
  return new Promise<boolean>((resolve) => {
    const finish = (controlled: boolean) => {
      navigator.serviceWorker.removeEventListener('controllerchange', onChange)
      signal?.removeEventListener('abort', onAbort)
      resolve(controlled)
    }
    const onChange = () => finish(true)
    const onAbort = () => finish(false)
    // Ready comes before the worker takes this page over; requests until then pass it by.
    navigator.serviceWorker.addEventListener('controllerchange', onChange, { once: true })
    signal?.addEventListener('abort', onAbort, { once: true })
    if (navigator.serviceWorker.controller) finish(true)
  })
}

/** Lets the worker keep the files this page already loaded, so a reload works without a network. */
async function keepLoadedFiles(signal?: AbortSignal): Promise<void> {
  if (
    signal?.aborted ||
    typeof performance === 'undefined' ||
    typeof performance.getEntriesByType !== 'function'
  )
    return
  const loaded = performance
    .getEntriesByType('resource')
    .map(({ name }) => name)
    .filter((name) => new URL(name).pathname.startsWith('/start-assets/'))
  // The browser's own cache answers these; the worker sees them pass and keeps them.
  await Promise.allSettled(loaded.map((name) => (signal ? fetch(name, { signal }) : fetch(name))))
}

/** Preloads the app's other pages and refreshes Home's document. */
async function keepPreloadedPages(
  preload: () => Promise<unknown>,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) return
  const events = typeof globalThis.addEventListener === 'function' ? globalThis : undefined
  const stopListening = () => events?.removeEventListener('vite:preloadError', ignore)
  // Nobody asked for these pages, so one that does not arrive must not make the router load the page
  // on screen again, as it does for a page that a new release replaced.
  events?.addEventListener('vite:preloadError', ignore)
  signal?.addEventListener('abort', stopListening, { once: true })
  try {
    // A missing optional page must not keep Home from opening offline either.
    await preload().catch(() => undefined)
  } finally {
    signal?.removeEventListener('abort', stopListening)
    stopListening()
  }
  if (signal?.aborted || typeof fetch !== 'function' || typeof location === 'undefined') return
  // Home's document is where every page opens from when its own was never visited. It is kept anew
  // each time: the files an old one names make room for newer ones.
  const home = await fetch('/home', {
    credentials: 'same-origin',
    ...(signal ? { signal } : {}),
  })
  if (home.ok && !home.redirected && typeof caches !== 'undefined')
    await (await caches.open(DOCUMENTS_CACHE)).put(`${location.origin}/home`, home)
}

/**
 * Lets the worker keep the files this page loaded before it was in charge, and this app's main
 * pages, so they open without a network after one visit. Not where the person asked for less data.
 */
export async function keepPagesForOffline(
  preload: () => Promise<unknown>,
  options: OfflineWarmupOptions = {}
): Promise<void> {
  if (!(await whenControlled(options.signal))) return
  await keepLoadedFiles(options.signal)
  if (options.signal?.aborted) return
  await keepPreloadedPages(preload, options.signal)
}

/** Runs `work` at the browser's next idle moment, after paint, or after a bounded fallback. */
function scheduleIdle(work: () => void, timeout: number, fallbackMs: number): () => void {
  let active = true
  const run = () => {
    if (!active) return
    active = false
    work()
  }
  const idle = globalThis.requestIdleCallback
  if (typeof idle === 'function') {
    const handle = idle(run, { timeout })
    return () => {
      active = false
      globalThis.cancelIdleCallback?.(handle)
    }
  }
  if (typeof globalThis.setTimeout === 'function') {
    const handle = globalThis.setTimeout(run, fallbackMs)
    return () => {
      active = false
      globalThis.clearTimeout(handle)
    }
  }
  // No scheduler at all (non-window runtime): a microtask still lets the caller take the cleanup.
  void Promise.resolve().then(run)
  return () => {
    active = false
  }
}

/**
 * Warms offline pages without competing with first paint: once the worker controls the page, the
 * files this page already loaded are kept at the first idle moment; other route trees and Home's
 * document wait for a later idle slot. Registration still starts immediately. Returns a cleanup
 * that cancels pending idle work and in-flight requests.
 */
export function scheduleOfflineWarmup(
  preload: () => Promise<unknown>,
  options: OfflineWarmupOptions = {}
): () => void {
  if (!canKeepPages() || options.signal?.aborted) return () => undefined
  const life = new AbortController()
  let stopped = false
  let cancelCurrent: (() => void) | undefined
  let cancelDeferred: (() => void) | undefined
  const stop = () => {
    if (stopped) return
    stopped = true
    life.abort()
    cancelCurrent?.()
    cancelDeferred?.()
    cancelCurrent = cancelDeferred = undefined
    options.signal?.removeEventListener('abort', stop)
  }
  options.signal?.addEventListener('abort', stop, { once: true })
  void whenControlled(life.signal)
    .then((controlled) => {
      if (!controlled || stopped || life.signal.aborted) return
      const queueDeferred = () => {
        if (stopped || life.signal.aborted) return
        cancelDeferred = scheduleIdle(
          () => {
            cancelDeferred = undefined
            if (stopped || life.signal.aborted) return
            void keepPreloadedPages(preload, life.signal).catch(() => undefined)
          },
          DEFERRED_IDLE_TIMEOUT_MS,
          DEFERRED_FALLBACK_MS
        )
      }
      cancelCurrent = scheduleIdle(
        () => {
          cancelCurrent = undefined
          if (stopped || life.signal.aborted) return
          void keepLoadedFiles(life.signal).catch(() => undefined)
          queueDeferred()
        },
        CURRENT_IDLE_TIMEOUT_MS,
        CURRENT_FALLBACK_MS
      )
    })
    .catch(() => undefined)
  return stop
}
