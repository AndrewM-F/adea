// Starting a desktop sign-in hands the authorize URL to the shell, which opens it in the system
// browser. When the browser does not open (no default browser, no handler, the opener exits
// non-zero), the shell answers `browser_open_failed`. The attempt is still good: the callback comes
// back through adea://auth/callback whichever way the page was opened, so the window shows the
// link to copy instead of waiting for a browser that never appeared.

/** The shell's typed answer when the system browser did not take the link. */
export const DESKTOP_BROWSER_OPEN_FAILED = 'browser_open_failed'

export const DESKTOP_SIGN_IN_LINK_MESSAGE =
  'Your browser didn’t open. Copy the sign-in link and open it in your browser. ADEA reopens on its own.'

/** What a sign-in that could not start says. The attempt is kept in the system keyring, or not at all. */
export function desktopSignInStartFailureMessage(error: unknown): string {
  return error instanceof Error && error.message.startsWith('credential store unavailable')
    ? 'ADEA couldn’t use your system keyring to sign in. Set up or unlock it, then restart ADEA.'
    : 'Couldn’t open sign-in. Nothing changed.'
}

export type DesktopSignInStart = { opened: true } | { opened: false; link: string }

/**
 * Asks the shell to open `authorizationUrl`. Resolves `{ opened: false, link }` when the browser
 * did not open, so the caller can offer the link; any other refusal rejects as before.
 */
export async function startDesktopBrowserSignIn(
  authorizationUrl: string,
  invoke: (command: string, args: Record<string, unknown>) => Promise<unknown>,
  log: (line: string) => void = (line) => console.warn(line)
): Promise<DesktopSignInStart> {
  try {
    await invoke('desktop_auth_start', { authorizationUrl })
    return { opened: true }
  } catch (error) {
    if (error instanceof Error && error.message === DESKTOP_BROWSER_OPEN_FAILED) {
      log('[desktop-sign-in] the system browser did not open; offering the sign-in link to copy')
      return { opened: false, link: authorizationUrl }
    }
    throw error
  }
}
