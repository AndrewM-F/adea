// The signed-in session's refresh, done by the shell for every window. A refresh rotates the
// session's credential on Adea and the previous one stops working at once, so it must be saved
// whatever happens to the page that asked. Done from a window, a reload or relaunch that landed
// between Adea's answer and the save (the dev server reloads the page as the app starts), or a
// second window refreshing the same credential at the same time, left the store holding a
// credential Adea had already retired: the next start was refused and the window signed out,
// although the shell had just logged "found a saved sign-in". Here one refresh runs at a time, its
// answer is saved by the process that outlives the page, and a window that presents a credential
// the store has since replaced gets the replacement instead of a refusal.
import { decodeDesktopSession, type DesktopSession } from '@adea-ai/auth/desktop'

import { cloudFetch } from './cloud-fetch'

export type DesktopSessionRefreshResult =
  | Readonly<{ status: 'authenticated'; session: DesktopSession }>
  | Readonly<{ status: 'offline' }>
  | Readonly<{ status: 'refused' }>

/**
 * A session this shell refreshed this recently is handed out again as it is: a page reload or a
 * second window starting does not rotate it again.
 */
const DESKTOP_SESSION_REUSE_MS = 10 * 60_000

export function createDesktopSessionRefresher(options: {
  cloudOrigin: string | undefined
  shellOrigin: string
  load(): DesktopSession | null
  save(session: DesktopSession): void | Promise<void>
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

  async function refreshStored(): Promise<DesktopSessionRefreshResult> {
    const current = stored()
    if (!current) return { status: 'refused' }
    if (Date.parse(current.expiresAt) <= now()) return { status: 'refused' }
    if (
      refreshed &&
      refreshed.sessionId === current.sessionId &&
      refreshed.credential === current.credential &&
      now() - refreshed.at < reuseMs
    )
      return { status: 'authenticated', session: current }
    if (!options.cloudOrigin) return { status: 'offline' }
    let response: Response
    try {
      response = await doFetch(new URL('/api/auth/desktop/refresh', options.cloudOrigin), {
        method: 'POST',
        cache: 'no-store',
        headers: {
          authorization: `Desktop ${current.credential}`,
          origin: options.shellOrigin,
          'x-adea-desktop-session': current.sessionId,
        },
      })
    } catch {
      return { status: 'offline' }
    }
    if (response.status >= 500 || response.status === 408 || response.status === 429)
      return { status: 'offline' }
    if (response.ok) {
      const next = decodeDesktopSession(await response.json().catch(() => null))
      if (!next) return { status: 'offline' }
      await options.save(next)
      refreshed = { sessionId: next.sessionId, credential: next.credential, at: now() }
      return { status: 'authenticated', session: next }
    }
    // Refused. A newer credential saved meanwhile (a sign-in, another refresh) is still good.
    const after = stored()
    if (after && after.credential !== current.credential) return replacement(after)
    return { status: 'refused' }
  }

  function replacement(session: DesktopSession): DesktopSessionRefreshResult {
    return Date.parse(session.expiresAt) > now()
      ? { status: 'authenticated', session }
      : { status: 'refused' }
  }

  return {
    /**
     * Refreshes the saved session for a window that loaded `presented` from the store. When the
     * store already holds a newer credential for it (another window or an earlier page load
     * refreshed it), that one is the answer and nothing is rotated.
     */
    refresh(presented: unknown): Promise<DesktopSessionRefreshResult> {
      const asked = decodeDesktopSession(presented)
      if (!asked) return Promise.resolve({ status: 'refused' })
      let current: DesktopSession | null
      try {
        current = stored()
      } catch {
        return Promise.resolve({ status: 'offline' })
      }
      if (current && current.credential !== asked.credential) {
        return Promise.resolve(replacement(current))
      }
      inFlight ??= refreshStored()
        .catch((): DesktopSessionRefreshResult => ({ status: 'offline' }))
        .finally(() => {
          inFlight = undefined
        })
      return inFlight
    },
  }
}
