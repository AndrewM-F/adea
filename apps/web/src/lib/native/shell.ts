import { isRemoteDocumentPath, movedRemotePath } from '../remote-navigation'

/**
 * The Octy app's shell, as the web client sees it. The app names its bridge version in the user
 * agent (`apps/mobile/capacitor.config.ts`), so the client can tell what it may call before it calls
 * anything. A user agent can be faked, so nothing here grants access: the server decides that.
 */

/**
 * The oldest app this client still works in. Raise it only when every store carries a newer
 * `BRIDGE_VERSION` (`apps/mobile/src/channels.ts`); older apps then ask for an update.
 */
const MIN_BRIDGE_VERSION = 1

export type NativeShell = Readonly<{
  bridge: number
  channel: string
  push: boolean
  supported: boolean
}>

/** The app this page runs in, or nothing in a browser. */
export function nativeShell(
  userAgent: string = globalThis.navigator?.userAgent ?? ''
): NativeShell | undefined {
  const match = /\bOctyShell\/(\d{1,6}) \((dev|preview|production)(; push)?\)/.exec(userAgent)
  if (!match) return undefined
  const bridge = Number(match[1])
  return {
    bridge,
    channel: match[2]!,
    push: match[3] !== undefined,
    supported: bridge >= MIN_BRIDGE_VERSION,
  }
}

const APP_SCHEMES = new Set(['octy:', 'octy-preview:', 'octy-dev:'])

/**
 * The Octy page a link opens: `https://<this origin>/tasks/…`, or `octy://tasks/…` from another app.
 * Any app can send one, so only Octy's own pages open and never another origin, sign-in callback or
 * API path.
 */
export function deepLinkPath(link: string, origin: string): string | null {
  try {
    const url = new URL(link)
    const target = APP_SCHEMES.has(url.protocol)
      ? new URL(`/${url.host}${url.pathname}${url.search}${url.hash}`, origin)
      : url
    if (target.origin !== origin) return null
    const pathname = movedRemotePath(target.pathname) ?? target.pathname
    return isRemoteDocumentPath(pathname) ? `${pathname}${target.search}${target.hash}` : null
  } catch {
    return null
  }
}

/** What Android's back button does: it closes what is open, then goes back, then leaves the app. */
export function backAction(
  page: Readonly<{ overlayOpen: boolean; pathname: string; canGoBack: boolean }>
): 'close-overlay' | 'back' | 'leave' {
  if (page.overlayOpen) return 'close-overlay'
  // Before Home the history holds sign-in, which would only lead back here.
  return page.canGoBack && page.pathname !== '/home' ? 'back' : 'leave'
}
