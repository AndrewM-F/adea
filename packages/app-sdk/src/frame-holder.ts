/**
 * The page around an untrusted frame. A page's own policy never limits where that page navigates
 * itself; the policy of the page that holds it does (`frame-src`). So untrusted content runs in
 * a second frame inside this one, whose policy names the only addresses that frame may show.
 * Agent widgets (workspace-ui roam/widget-frame.ts) and downloaded apps (`appFrameHolder`) use it.
 */
import { FRAME_BOOT_MESSAGE } from './frame-protocol'

/** An app's frame, both of them: scripts and forms, and an origin of its own. */
export const APP_FRAME_SANDBOX = 'allow-scripts allow-forms'

/**
 * The holder's document, for an iframe's `srcdoc`. `script` is ours and runs with
 * `hold(title, fill)`, which adds the inner frame once `fill` gave it its content.
 */
export function frameHolder(
  input: Readonly<{ policy: string; sandbox: string; script: string; colorScheme?: string }>
): string {
  const scheme = input.colorScheme ? ` style="color-scheme:${checkScheme(input.colorScheme)}"` : ''
  return `<!doctype html><html${scheme}><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${input.policy}"><meta http-equiv="x-dns-prefetch-control" content="off"><meta name="referrer" content="no-referrer"><style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;border:0;width:100%;height:100%}</style></head><body><script>(() => {
  const hold = (title, fill) => {
    const inner = document.createElement('iframe')
    inner.setAttribute('sandbox', '${input.sandbox}')
    inner.setAttribute('referrerpolicy', 'no-referrer')
    inner.title = title
    fill(inner)
    document.body.append(inner)
    return inner
  }${input.script}})()</script></body></html>`
}

/** A computed `color-scheme`, or `normal` for anything that isn't one. */
function checkScheme(value: string): string {
  return /^[a-z][a-z ]{0,39}$/.test(value) ? value : 'normal'
}

/** Tells the holder the window's colour scheme: a frame of another one is drawn opaque. */
export const FRAME_SCHEME_MESSAGE = 'adea-app-frame-scheme'
/** The holder's word that the app's frame shows something other than the app's document. */
export const FRAME_LEFT_MESSAGE = 'adea-app-frame-left'

/** Text for a script inside HTML. */
const scriptText = (value: string) => JSON.stringify(value).replaceAll('<', String.raw`\u003c`)

/**
 * The holder of a downloaded app's frame document (`src`, absolute): that document is all the
 * inner frame may show. The holder passes the window's boot message, with its port, to the inner
 * frame once; afterwards the app and the window talk over the port alone.
 */
export function appFrameHolder(
  input: Readonly<{ src: string; title: string; colorScheme?: string }>
): string {
  const url = new URL(input.src)
  const address = `${url.origin}${url.pathname}`
  // The address goes into a policy, where these would end the source or the attribute.
  if (/[\s;,"'<>]/.test(address)) throw new Error('invalid frame address')
  return frameHolder({
    policy: `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src ${address}; base-uri 'none'; form-action 'none'`,
    sandbox: APP_FRAME_SANDBOX,
    ...(input.colorScheme ? { colorScheme: input.colorScheme } : {}),
    script: `
  let loads = 0
  let booted = false
  const inner = hold(${scriptText(input.title)}, (frame) => {
    frame.addEventListener('load', () => {
      if (++loads === 1) return
      frame.remove()
      parent.postMessage({ type: '${FRAME_LEFT_MESSAGE}' }, '*')
    })
    // An app may show its view on the full screen, as before this page was around it.
    frame.allow = 'fullscreen'
    frame.src = ${scriptText(url.href)}
  })
  addEventListener('message', (event) => {
    if (event.source !== parent || !event.data) return
    if (event.data.type === '${FRAME_SCHEME_MESSAGE}') document.documentElement.style.colorScheme = event.data.scheme
    else if (event.data.type === '${FRAME_BOOT_MESSAGE}' && !booted) {
      booted = true
      inner.contentWindow.postMessage(event.data, '*', [...event.ports])
    }
  })
  // Moved during the event, the focus stays with this page; an inner frame that had it before only
  // takes it again after a blur.
  addEventListener('focus', () => setTimeout(() => (inner.blur(), inner.focus())))
`,
  })
}
