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

/**
 * Lets the worker keep the files this page loaded before it was in charge, and this app's main
 * pages, so they open without a network after one visit. Not where the person asked for less data.
 */
export async function keepPagesForOffline(preload: () => Promise<unknown>): Promise<void> {
  if (!('serviceWorker' in navigator) || usesLessData()) return
  await navigator.serviceWorker.ready
  // Ready comes before the worker takes this page over; what the page asks for until then passes it by.
  if (!navigator.serviceWorker.controller)
    await new Promise((resolve) =>
      navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true })
    )
  const loaded = performance
    .getEntriesByType('resource')
    .map(({ name }) => name)
    .filter((name) => new URL(name).pathname.startsWith('/start-assets/'))
  // The browser's own cache answers these; the worker sees them pass and keeps them.
  await Promise.allSettled(loaded.map((name) => fetch(name)))
  // Nobody asked for these pages, so one that does not arrive must not make the router load the page
  // on screen again, as it does for a page that a new release replaced.
  addEventListener('vite:preloadError', ignore)
  await preload().finally(() => removeEventListener('vite:preloadError', ignore))
  // Home's document is where every page opens from when its own was never visited. It is kept anew
  // each time: the files an old one names make room for newer ones.
  const home = await fetch('/home', { credentials: 'same-origin' })
  if (home.ok && !home.redirected)
    await (await caches.open(DOCUMENTS_CACHE)).put(`${location.origin}/home`, home)
}
