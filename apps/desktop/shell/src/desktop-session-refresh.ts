// The signed-in session's refresh, done by the shell for every window. A refresh rotates the
// session's credential on Adea and the previous one stops working at once, so it must be saved
// whatever happens to the page that asked. Done from a window, a reload or relaunch that landed
// between Adea's answer and the save (the dev server reloads the page as the app starts), or a
// second window refreshing the same credential at the same time, left the store holding a
// credential Adea had already retired: the next start was refused and the window signed out,
// although the shell had just logged "found a saved sign-in". Here one refresh runs at a time, its
// answer is saved by the process that outlives the page, and a window that presents a credential
// the store has since replaced gets the replacement instead of a refusal. When Adea's answer is lost
// on the way, the next try sends the same retry key and gets that answer.
import {
  DESKTOP_REFRESH_RETRY_HEADER,
  decodeDesktopSession,
  desktopSessionRefusalFromBody,
  type DesktopSession,
  type DesktopSessionRefusal,
} from '@adea-ai/auth/desktop'

import { cloudFetch } from './cloud-fetch'
import { readSettledCredential } from './desktop-auth-store'

export type DesktopSessionRefreshResult =
  | Readonly<{ status: 'authenticated'; session: DesktopSession }>
  | Readonly<{ status: 'offline' }>
  /** Adea refused the session for good (`reason`, or `refused` from a server too old to say). */
  | Readonly<{ status: 'refused'; reason: DesktopSessionRefusal | 'refused' }>

/**
 * A session this shell refreshed this recently is handed out again as it is: a page reload or a
 * second window starting does not rotate it again.
 */
const DESKTOP_SESSION_REUSE_MS = 10 * 60_000
/** The same when Adea has just refused a request made with it: windows refused together share one. */
const DESKTOP_SESSION_REFUSED_REUSE_MS = 30_000

export function createDesktopSessionRefresher(options: {
  cloudOrigin: string | undefined
  shellOrigin: string
  load(): DesktopSession | null
  save(session: DesktopSession): void | Promise<void>
  /** Waits for the store's queued writes, where it has any (Linux, Windows). */
  flushed?: () => Promise<void>
  /**
   * This computer's secret for refreshing `session`, the same after a restart. Throws when the
   * credential store cannot be read: the refresh is then sent without one.
   */
  retryKey?: (session: DesktopSession) => string
  fetchImpl?: typeof fetch
  now?: () => number
  reuseMs?: number
}) {
  const now = options.now ?? Date.now
  const reuseMs = options.reuseMs ?? DESKTOP_SESSION_REUSE_MS
  const doFetch = cloudFetch(options.fetchImpl)
  let inFlight: Promise<DesktopSessionRefreshResult> | undefined
  let refreshed: Readonly<{ sessionId: string; credential: string; at: number }> | undefined

  const stored = (): DesktopSession | null => decodeDesktopSession(options.load())

  /**
   * What the store holds once its queued writes have landed. `undefined` when it could not be
   * read, which is not proof of a sign-out.
   */
  async function settledSession(): Promise<DesktopSession | null | undefined> {
    try {
      return await readSettledCredential(options.flushed, stored)
    } catch {
      return undefined
    }
  }

  async function refreshStored(refused: boolean): Promise<DesktopSessionRefreshResult> {
    const current = stored()
    // Nothing readable in the store now (a sign-out meanwhile, or a keyring hiccup): unchecked.
    if (!current) return { status: 'offline' }
    if (Date.parse(current.expiresAt) <= now()) return { status: 'refused', reason: 'expired' }
    if (
      refreshed &&
      refreshed.sessionId === current.sessionId &&
      refreshed.credential === current.credential &&
      now() - refreshed.at < (refused ? DESKTOP_SESSION_REFUSED_REUSE_MS : reuseMs)
    )
      return { status: 'authenticated', session: current }
    if (!options.cloudOrigin) return { status: 'offline' }
    let retryKey: string | undefined
    try {
      retryKey = options.retryKey?.(current)
    } catch {
      // Refreshed without one: only a lost answer needs it.
    }
    let response: Response
    try {
      response = await doFetch(new URL('/api/auth/desktop/refresh', options.cloudOrigin), {
        method: 'POST',
        cache: 'no-store',
        headers: {
          authorization: `Desktop ${current.credential}`,
          origin: options.shellOrigin,
          'x-adea-desktop-session': current.sessionId,
          ...(retryKey ? { [DESKTOP_REFRESH_RETRY_HEADER]: retryKey } : {}),
        },
      })
    } catch {
      return { status: 'offline' }
    }
    if (response.ok) {
      const next = decodeDesktopSession(await response.json().catch(() => null))
      if (!next) return { status: 'offline' }
      // A sign-out or another sign-in while Adea answered stands: the answer is not saved over it.
      const kept = await settledSession()
      if (kept === null) return { status: 'offline' }
      if (kept && kept.credential !== current.credential) return replacement(kept)
      // Adea has retired the old credential: the new one is the answer even if the store refused
      // it, and the window saves it again (persistSession).
      try {
        await options.save(next)
      } catch {
        // The answer stands without the save.
      }
      refreshed = { sessionId: next.sessionId, credential: next.credential, at: now() }
      return { status: 'authenticated', session: next }
    }
    // Only a 401 naming a refusal ends the session. A 5xx (a Worker over its CPU limit), a 403 or
    // 404 from a proxy, or a gateway's page say nothing about it.
    const refusal =
      response.status === 401
        ? desktopSessionRefusalFromBody(await response.json().catch(() => null))
        : undefined
    if (!refusal) return { status: 'offline' }
    // Refused. A newer credential saved meanwhile (a sign-in, another refresh) is still good.
    const after = stored()
    if (after && after.credential !== current.credential) return replacement(after)
    return { status: 'refused', reason: refusal }
  }

  function replacement(session: DesktopSession): DesktopSessionRefreshResult {
    return Date.parse(session.expiresAt) > now()
      ? { status: 'authenticated', session }
      : { status: 'refused', reason: 'expired' }
  }

  return {
    /**
     * Refreshes the saved session for a window that loaded `presented` from the store. When the
     * store already holds a newer credential for it (another window or an earlier page load
     * refreshed it), that one is the answer and nothing is rotated. `refused`: Adea has refused a
     * request made with it since, so a refresh made minutes ago no longer answers for it.
     */
    refresh(presented: unknown, refused = false): Promise<DesktopSessionRefreshResult> {
      const asked = decodeDesktopSession(presented)
      if (!asked) return Promise.resolve({ status: 'refused', reason: 'invalid' })
      let current: DesktopSession | null
      try {
        current = stored()
      } catch {
        return Promise.resolve({ status: 'offline' })
      }
      if (current && current.credential !== asked.credential) {
        return Promise.resolve(replacement(current))
      }
      inFlight ??= refreshStored(refused)
        .catch((): DesktopSessionRefreshResult => ({ status: 'offline' }))
        .finally(() => {
          inFlight = undefined
        })
      return inFlight
    },
  }
}
