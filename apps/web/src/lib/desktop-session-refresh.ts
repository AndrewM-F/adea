import { decodeDesktopSession, type DesktopSessionBroker } from '@adea-ai/auth/desktop'

/**
 * The window's session broker with its refresh done by the shell (`desktop_user_session_refresh`),
 * which saves the rotated credential itself and shares one refresh among every window: a page that
 * reloads mid-refresh, or two windows starting together, no longer leave a retired credential in
 * the store and the app signed out on the next start. A shell without the command is refreshed
 * from the window as before.
 */
export function withShellSessionRefresh(
  broker: DesktopSessionBroker,
  refreshInShell: (session: unknown) => Promise<unknown>
): DesktopSessionBroker {
  return {
    ...broker,
    async refresh(session) {
      let answer: unknown
      try {
        answer = await refreshInShell(session)
      } catch {
        return broker.refresh(session)
      }
      const result = answer as { status?: unknown; session?: unknown } | null
      if (result?.status === 'authenticated') {
        const refreshed = decodeDesktopSession(result.session)
        if (refreshed) return refreshed
      }
      // The session manager keeps the sign-in through a TypeError (offline), and clears it on any
      // other failure.
      if (result?.status === 'refused') throw new Error('Desktop session was refused')
      throw new TypeError('Desktop session could not be refreshed now')
    },
  }
}
