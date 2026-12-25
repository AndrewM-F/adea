// Web links that leave the desktop window. Neither of the window's renderers opens a popup:
// Electrobun cancels `target="_blank"` and `window.open` and reports a `new-window-open` event,
// but that event does not say which frame asked, so the shell cannot tell the app's own links
// from an embedded page's. The top document hands its links to the shell's external-link
// command instead (`shell_open_external`, which opens only plain credential-free http(s) and mail
// links).
// Frames are out of reach by construction: their clicks never reach this document, and their
// `window.open` is their own window's.
import { openExternalUrl } from './desktop-bridge'

type LinkWindow = Pick<Window, 'addEventListener' | 'open'> & {
  location: Pick<Location, 'href' | 'origin'>
}

/** The link to hand to the system browser or mail program, or null when the window keeps it. */
export function externalLinkTarget(href: string, base: Pick<Location, 'href' | 'origin'>) {
  let url: URL
  try {
    url = new URL(href, base.href)
  } catch {
    return null
  }
  if (url.protocol === 'mailto:') return url.href
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username !== '' || url.password !== '') return null
  // The app's own loopback origin never goes to a browser: its documents carry the launch
  // bootstrap.
  if (url.origin === base.origin) return null
  return url.href
}

/** A web address on another origin, one with a user name in it included. */
function leavesOrigin(href: string, base: Pick<Location, 'href' | 'origin'>): boolean {
  try {
    const url = new URL(href, base.href)
    return /^https?:$/.test(url.protocol) && url.origin !== base.origin
  } catch {
    return false
  }
}

function anchorOf(event: Event): HTMLAnchorElement | null {
  for (const node of event.composedPath()) {
    const element = node as Partial<HTMLAnchorElement> & { tagName?: string }
    if (typeof element.tagName === 'string' && element.tagName.toUpperCase() === 'A')
      return typeof element.href === 'string' ? (element as HTMLAnchorElement) : null
  }
  return null
}

/**
 * Sends the top document's links to other origins to the system browser through the shell: new
 * windows (`target="_blank"`, and `window.open`), and same-window links too, `download` ones
 * included (a browser ignores `download` on another origin and opens the address instead). The app's
 * window has the shell's bridges, so it never follows a link off its own origin; one the shell
 * would refuse (a user name in the address) opens nothing. Links on that origin and links the page already handled are left alone.
 */
export function startExternalLinkHandoff(
  target: LinkWindow = window,
  open: (url: string) => Promise<void> = openExternalUrl
): void {
  const handOff = (url: string) => void open(url).catch(() => {})
  target.addEventListener('click', (event) => {
    const mouse = event as MouseEvent
    if (mouse.defaultPrevented || mouse.button !== 0) return
    const anchor = anchorOf(mouse)
    if (!anchor) return
    const url = externalLinkTarget(anchor.href, target.location)
    if (url === null) {
      if (leavesOrigin(anchor.href, target.location)) mouse.preventDefault()
      return
    }
    mouse.preventDefault()
    handOff(url)
  })
  const sameWindowOpen = target.open.bind(target)
  target.open = (url?: string | URL, name?: string, features?: string) => {
    // A named or same-window open keeps its own behaviour; only new windows are handed off.
    if (name !== undefined && name !== '' && name !== '_blank')
      return sameWindowOpen(url, name, features)
    const external = url === undefined ? null : externalLinkTarget(String(url), target.location)
    if (external !== null) handOff(external)
    // Neither renderer returns a window for a popup; callers already treat null as opened.
    return null
  }
}
