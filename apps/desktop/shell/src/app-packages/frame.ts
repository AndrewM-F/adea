/**
 * The document a downloaded app's views run in. Apps from the Adea catalog and the owner's own
 * folder run in the window; every other app (Community, third-party, a pasted link, a private
 * source) runs in a sandboxed frame: an opaque origin with no same-origin access to the window,
 * under a policy that lets it load Adea's runtime and its own files and reach only the hosts its
 * grants name. It reaches Adea only through the port the window hands it (App SDK
 * frame-protocol.ts), whose every call the window answers with the app's grant-checked host.
 */
import { createHmac, randomBytes } from 'node:crypto'

import type { AppPermissionGrant } from './manifest'
import { LOCAL_SOURCE_ID } from './sources'

/** How an installed app's views run: in the window, or in a sandboxed frame. */
export type AppRuntime = 'page' | 'frame'

const FRAME_SECRET = randomBytes(32)

/**
 * The served path of an app's frame document, beside its package files. It ends in a key for
 * this app and run, which only the window is told: the page that holds the frame has an opaque
 * origin, so `frame-ancestors` can't name it, and another app that framed this document could
 * run its own code under this app's grants.
 */
export function framePath(id: string): string {
  return `__frame/${createHmac('sha256', FRAME_SECRET).update(id).digest('hex')}`
}

const FRAME_BOOT_MESSAGE = 'adea-app-frame-boot'

/** Sources whose apps the owner trusts like Adea's own: the Adea catalog and local folders. */
const PAGE_SOURCES: ReadonlySet<string> = new Set(['adea', LOCAL_SOURCE_ID])

export function appRuntime(source: string): AppRuntime {
  return PAGE_SOURCES.has(source) ? 'page' : 'frame'
}

/** The hosts an app's `network:` grants name; `network:*` and `network:direct` are the sidecar's. */
function networkHosts(grants: readonly AppPermissionGrant[]): string[] {
  return grants.flatMap((grant) =>
    grant.startsWith('network:') && grant !== 'network:*' && grant !== 'network:direct'
      ? [grant.slice('network:'.length)]
      : []
  )
}

/**
 * The frame document's policy. Scripts: the bootstrap (by nonce) and Adea's own modules. Styles:
 * Adea's and the app's (components set inline styles, so inline styles too). Connections: the
 * app's own files and the hosts it was granted, nothing else of Adea's origin (the gateway, the
 * cloud proxy and the other apps stay out of reach). No forms post, no base is set, no plugin runs.
 */
function framePolicy(
  input: Readonly<{
    origin: string
    base: string
    grants: readonly AppPermissionGrant[]
    nonce: string
    allowLoopbackFrame?: boolean
  }>
): string {
  const own = `${input.origin}${input.base}`
  const hosts = networkHosts(input.grants)
  const web = hosts.map((host) => `https://${host}`)
  const sockets = hosts.map((host) => `wss://${host}`)
  const frameSources = [...web, ...(input.allowLoopbackFrame ? ['http://127.0.0.1:*'] : [])]
  const directives: Record<string, readonly string[]> = {
    'default-src': ["'none'"],
    'script-src': [`'nonce-${input.nonce}'`, input.origin],
    'style-src': [input.origin, "'unsafe-inline'"],
    'font-src': [input.origin, 'data:'],
    'img-src': [own, 'data:', 'blob:', ...web],
    'media-src': [own, 'data:', 'blob:', ...web],
    'connect-src': [own, ...web, ...sockets],
    'frame-src': frameSources.length > 0 ? frameSources : ["'none'"],
    'worker-src': ['blob:'],
    'form-action': ["'none'"],
    'base-uri': ["'none'"],
    'object-src': ["'none'"],
  }
  return Object.entries(directives)
    .map(([name, sources]) => `${name} ${sources.join(' ')}`)
    .join('; ')
}

/**
 * ADEA's colours under the names Tailwind gives a theme (`--color-border`), which apps' own styles
 * use. ADEA's theme is inlined, so only its short names (`--border`) exist at run time.
 */
const THEME_COLORS = [
  'background',
  'foreground',
  'border',
  'input',
  ...['card', 'popover', 'secondary', 'muted', 'accent', 'primary', 'destructive'].flatMap(pair),
  ...['success', 'warning', 'info'].flatMap(pair),
  ...['primary', 'destructive', 'success', 'warning', 'info'].map((name) => `${name}-subtle`),
  'primary-hover',
  'surface',
  ...['hover', 'active', 'sunken', 'raised', 'overlay'].map((name) => `surface-${name}`),
]

function pair(name: string): string[] {
  return [name, `${name}-foreground`]
}

/** In Tailwind's `theme` layer with no specificity, so an app that sets one itself wins. */
const THEME_COLOR_STYLE = `@layer theme{:where(:root){${THEME_COLORS.map(
  (name) => `--color-${name}:var(--${name})`
).join(';')}}}`

/**
 * The frame document: a bootstrap that waits for the window's boot message, checks that the
 * runtime it names is Adea's (same origin as this document's URL), and starts it with the port.
 */
function frameDocument(input: Readonly<{ origin: string; nonce: string }>): string {
  const bootstrap = `
const SHELL = ${JSON.stringify(input.origin)}
addEventListener('message', function boot(event) {
  if (event.source !== parent) return
  const data = event.data
  const port = event.ports && event.ports[0]
  if (!data || data.type !== ${JSON.stringify(FRAME_BOOT_MESSAGE)} || typeof data.runtime !== 'string' || !port) return
  let runtime
  try { runtime = new URL(data.runtime) } catch { return }
  if (runtime.origin !== SHELL) return
  removeEventListener('message', boot)
  import(runtime.href).then((module) => module.startAppFrame(port, data.init), (error) =>
    port.postMessage({ type: 'failed', message: String(error && error.message || error) }))
})`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style nonce="${input.nonce}">html,body,#app{height:100%;margin:0}body{background:transparent}#app{display:flex;flex-direction:column;min-height:0}${THEME_COLOR_STYLE}</style>
<script type="module" nonce="${input.nonce}">${bootstrap}
</script>
</head>
<body><div id="app"></div></body>
</html>
`
}

/** A frame document response for one app, with its own policy and a fresh nonce. */
export function frameResponse(
  input: Readonly<{
    origin: string
    base: string
    grants: readonly AppPermissionGrant[]
    allowLoopbackFrame?: boolean
  }>
): Response {
  const nonce = randomBytes(16).toString('base64')
  return new Response(frameDocument({ origin: input.origin, nonce }), {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': framePolicy({ ...input, nonce }),
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
    },
  })
}

/**
 * Lets an app's frame read Adea's modules, styles and fonts and its own files. The frame's origin
 * is opaque, so it fetches them with `Origin: null` and the browser needs this header to use them.
 * Documents never get it: a frame cannot read Adea's pages. Every answer says it varies by origin,
 * or the browser would hand the frame the copy Adea's own page cached without the header.
 */
export function allowOpaqueFrame(request: Request, response: Response): Response {
  if (request.method !== 'GET' && request.method !== 'HEAD') return response
  const type = response.headers.get('content-type') ?? ''
  if (type.startsWith('text/html')) return response
  const headers = new Headers(response.headers)
  headers.append('vary', 'origin')
  if (request.headers.get('origin') === 'null') headers.set('access-control-allow-origin', '*')
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/** A request for one of Adea's own pages from inside a frame (an app navigating it); refused. */
export function isFramedPageRequest(request: Request, pathname: string): boolean {
  const dest = request.headers.get('sec-fetch-dest')
  return (dest === 'iframe' || dest === 'frame') && !pathname.startsWith('/__apps/')
}
