import { ApiClientError } from '@adea-ai/api-client'

/**
 * What the desktop learns when it checks the account it was signed in to:
 * - `exists`: the session still resolves, so the account is still there;
 * - `signed_out`: the cloud no longer resolves that session, and this app signed out. The cloud
 *   does not say why: the account may be deleted, or its sign-in ended another way;
 * - `offline`: no answer, nothing changed;
 * - `stale`: this app moved to another account (or signed out) while checking, nothing changed.
 */
export type DesktopAccountCheck = 'exists' | 'offline' | 'signed_out' | 'stale'

/**
 * Shown once this app signs out after the check. A 401 cannot tell a deleted account from a
 * sign-in that ended another way, so the notice never claims the account was deleted.
 */
export const DESKTOP_ACCOUNT_SIGNED_OUT_NOTICE =
  'Signed out: the account was removed or its sign-in ended. Local data is safe.'

/**
 * Settings › Account › Delete account on the desktop (adea-ai/adea#1561). The desktop never deletes
 * the account itself: it opens the hosted delete-account page in the system browser, where the
 * person confirms with their password and Adea refuses rather than orphan a shared or team
 * workspace. Afterwards the desktop checks whether its session still resolves; once it does not,
 * this app signs out locally and keeps working on this computer without an account.
 */
export type DesktopAccountDeletion = Readonly<{
  /** Opens the hosted delete-account page in the system browser. */
  open(): Promise<void>
  /** Checks the session this app holds now; an ended one signs this app out. */
  check(): Promise<DesktopAccountCheck>
}>

type CheckedSession = Readonly<{ sessionId: string }>

export function createDesktopAccountDeletion<Session extends CheckedSession>(
  options: Readonly<{
    /** The hosted page on the desktop's cloud origin, read only when it is opened. */
    url(): string
    openExternal(url: string): Promise<void>
    /** The session this app holds now, if any. */
    session(): Session | undefined
    /**
     * An authenticated read made with exactly `session`, which never rotates it. A 401 means the
     * cloud no longer resolves that session.
     */
    probe(session: Session): Promise<unknown>
    /**
     * Signs this app out of `session` only while it still holds it; resolves whether it did. The
     * workspace on this computer stays.
     */
    signOutEnded(session: Session): Promise<boolean>
  }>
): DesktopAccountDeletion {
  return Object.freeze({
    open() {
      try {
        // Keep the native-Promise contract without an async wrapper allocation for a native promise.
        return Promise.resolve(options.openExternal(options.url()))
      } catch (error) {
        return Promise.reject(error)
      }
    },
    async check() {
      const checked = options.session()
      if (!checked) return 'stale'
      try {
        await options.probe(checked)
        return 'exists'
      } catch (error) {
        if (!(error instanceof ApiClientError) || error.status !== 401) return 'offline'
      }
      // A slow answer about one account must never sign out another that signed in since.
      if (options.session()?.sessionId !== checked.sessionId) return 'stale'
      return (await options.signOutEnded(checked)) ? 'signed_out' : 'stale'
    },
  })
}
