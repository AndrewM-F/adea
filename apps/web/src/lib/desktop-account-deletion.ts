import { ApiClientError } from '@adea-ai/api-client'

/** What the desktop learns when it asks whether its signed-in account still exists. */
export type DesktopAccountCheck = 'deleted' | 'exists' | 'offline'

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
  /** Asks the cloud whether this app's session still resolves; a gone account signs this app out. */
  check(): Promise<DesktopAccountCheck>
}>

export function createDesktopAccountDeletion(
  options: Readonly<{
    /** The hosted page on the desktop's cloud origin. */
    url: string
    openExternal(url: string): Promise<void>
    /**
     * An authenticated read that does not rotate the session. A 401 means the session no longer
     * resolves: the account was deleted, which signs out every place it was signed in.
     */
    probe(): Promise<unknown>
    /** Signs this app out locally; the workspace on this computer stays. */
    signOutLocally(): Promise<void>
  }>
): DesktopAccountDeletion {
  return Object.freeze({
    open: () => options.openExternal(options.url),
    async check() {
      try {
        await options.probe()
        return 'exists'
      } catch (error) {
        if (!(error instanceof ApiClientError) || error.status !== 401) return 'offline'
      }
      await options.signOutLocally()
      return 'deleted'
    },
  })
}
