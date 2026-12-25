declare const __ADEA_DESKTOP_CLOUD_ORIGIN__: string

/** Set only in the desktop client, whose build has no Octy page to keep anything offline. */
const desktopClient =
  typeof __ADEA_DESKTOP_CLOUD_ORIGIN__ !== 'undefined' && __ADEA_DESKTOP_CLOUD_ORIGIN__ !== ''

/**
 * After signing out or deleting the account: Octy may have kept some of it in this browser. A
 * failure never keeps the sign-out back.
 */
export async function clearOctyAccount(): Promise<void> {
  if (desktopClient) return
  await import('./offline/account')
    .then(({ clearOfflineAccount }) => clearOfflineAccount())
    .catch(() => undefined)
}
