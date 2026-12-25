import { join } from 'node:path'
import {
  CLIENT_ASSET_MANIFEST_FILE,
  createClientAssetVerificationCache,
  loadClientAssetManifest,
  serveClient,
} from '@adea-ai/app-framework/client-assets'

/**
 * The private Agent Sim pack is never part of the public client, but a stale
 * pack may linger in a developer's client tree. The shared server refuses these
 * paths, in every encoding and case, before it touches the disk.
 */
const deniedClientPaths = ['/assets/agent-sim'] as const

/**
 * Successful digest checks kept per client root. The client has roughly 300
 * hashed files; the framework default (256) would evict and re-hash some of
 * them on every launch.
 */
const VERIFICATION_CACHE_ENTRIES = 1024

type ClientCachePolicy = {
  immutableAssets: Promise<ReadonlyMap<string, string>>
  verificationCache: ReturnType<typeof createClientAssetVerificationCache>
}

const policies = new Map<string, ClientCachePolicy>()

/**
 * The build's `client-assets-manifest.json` is read once per client root. A
 * missing or malformed manifest disables immutable caching (every file is then
 * `no-store`) without affecting what is served. The framework still checks each
 * listed file against its SHA-256 before marking it immutable, so a client tree
 * rebuilt in place under a running shell is never pinned in the webview cache.
 */
function cachePolicy(clientRoot: string): ClientCachePolicy {
  let policy = policies.get(clientRoot)
  if (!policy) {
    policy = {
      immutableAssets: loadClientAssetManifest(join(clientRoot, CLIENT_ASSET_MANIFEST_FILE)),
      verificationCache: createClientAssetVerificationCache(VERIFICATION_CACHE_ENTRIES),
    }
    policies.set(clientRoot, policy)
  }
  return policy
}

/** Serve the bundled single UI with Adea's private-asset and cache policy. */
export async function serveDesktopClient(
  request: Request,
  clientRoot: string,
  transformHtml?: (html: string, request: Request) => string
): Promise<Response> {
  const policy = cachePolicy(clientRoot)
  return serveClient(request, {
    root: clientRoot,
    deniedPaths: deniedClientPaths,
    transformHtml,
    // Documents are still read whole so the bridge can be injected (and stay
    // `no-store`); every other file streams instead of being buffered.
    streamAssets: true,
    immutableAssets: await policy.immutableAssets,
    verificationCache: policy.verificationCache,
  })
}

/** Folders that hold only the client's own built files, the same for every launch. */
const STATIC_CLIENT_PATH = /^\/(?:assets|fonts|themes)\/[\w./-]+\.(?:js|css|woff2?|ttf|wasm)$/

/** The script a document sent during the boot waits for (createBootClient). */
export const BOOT_LAUNCH_PATH = '/__adea/launch.js'

/**
 * Serves the window while the shell is still starting. The browser engine asks for its first
 * document long before the credential stores, the updater and the Dev Runtime host are ready, and
 * none of them has a say in the client's built files, so holding those back only made the window
 * start loading them later.
 *
 * The first document goes out whole, so the engine opens its page, fetches the client and compiles
 * it while the boot runs. The values only the finished shell knows (`launchScript`: the one-time
 * launch bootstrap and the sign-in callback) follow in a script at the end of its head, which the
 * page stops at, ahead of the bridge and the app's own scripts, until `ready` resolves.
 *
 * That script is as private as the inline one it replaces: its address carries a random id that
 * only a document load of the app window receives, and only that window's origin may load it.
 */
export function createBootClient(options: {
  clientRoot: string
  ready: Promise<void>
  /** Whether this document load is the app window's own (it may hold the launch bootstrap). */
  isWindowDocument: (request: Request) => boolean
  launchScript: () => string
}): (request: Request) => Promise<Response | undefined> {
  const { clientRoot, ready } = options
  // One script per document sent, made once: the bootstrap in it is single-use.
  const launches = new Map<string, Promise<string>>()
  return async (request) => {
    if (request.method !== 'GET') return undefined
    const url = new URL(request.url)
    const dest = request.headers.get('sec-fetch-dest')
    if (url.pathname === BOOT_LAUNCH_PATH) {
      const script = launches.get(url.searchParams.get('document') ?? '')
      const allowed = dest === 'script' && request.headers.get('sec-fetch-site') === 'same-origin'
      if (!script || !allowed)
        return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } })
      return new Response(await script, {
        headers: { 'content-type': 'text/javascript', 'cache-control': 'no-store' },
      })
    }
    if (STATIC_CLIENT_PATH.test(url.pathname))
      return dest === 'iframe' || dest === 'frame'
        ? undefined
        : await serveDesktopClient(request, clientRoot)
    if (url.pathname !== '/' || url.search || !options.isWindowDocument(request)) return undefined
    return serveDesktopClient(request, clientRoot, (html) => {
      const id = crypto.randomUUID()
      launches.set(id, ready.then(options.launchScript))
      return insertHeadScripts(
        html,
        `<script src="${BOOT_LAUNCH_PATH}?document=${id}"></script><script src="/__adea/bridge.js"></script>`
      )
    })
  }
}

/**
 * Adds the shell's own scripts to a served document, last in its `<head>`. Solid hydrates the
 * prerendered document shell by walking `<head>` from its first child, so a node put ahead of
 * the server-rendered ones breaks that walk and the window renders nothing. At the end of the
 * head they are still classic scripts that run before `<body>`, and with it the app's module
 * script, is parsed. A document without a closing head tag gets them first in the head.
 */
export function insertHeadScripts(html: string, scripts: string): string {
  // Replacer functions: a string replacement would expand `$'`, `$&` and the like in the scripts.
  return html.includes('</head>')
    ? html.replace('</head>', () => `${HEAD_ORDER_SCRIPT}${scripts}</head>`)
    : html.replace('<head>', () => `<head>${scripts}`)
}

/**
 * The webview puts nodes of its own ahead of the server-rendered head as well, and Solid's
 * hydration then starts on those instead of the server's first head node (`<!--$-->`), throws on
 * a null `nextSibling`, and the window stays blank:
 * - CEF: Electrobun's response filter inserts its preload `<script>` straight after the opening
 *   head tag, and the preload prepends its `<style>` elements while the head is being parsed.
 * - WKWebView and WebView2 (the native renderers): the preload is a document-start user script, which runs
 *   before there is a head. It defers its `<style>` elements to `DOMContentLoaded` and puts them
 *   first in the head then, after this script has run. Hydration starts later still, once the
 *   router has loaded its route chunks, so the window stayed black and the client never reached
 *   its first desktop call.
 *
 * This script runs at the end of the head, before the app's module script. It moves everything
 * ahead of that first node to the end of the head, where hydration does not look, and does it
 * again on `DOMContentLoaded`: its listener is added after the preload's, so it runs after them.
 * The preload has already run and its styles apply wherever they sit.
 */
export const HEAD_ORDER_SCRIPT =
  '<script>(function(){var d=document,h=d.head,m=h&&h.firstChild;' +
  "while(m&&!(m.nodeType===8&&m.data==='$'))m=m.nextSibling;" +
  'if(!m)return;' +
  'function o(){if(m.parentNode===h)while(h.firstChild!==m)h.appendChild(h.firstChild)}' +
  "o();d.addEventListener('DOMContentLoaded',o,{once:true})})()</script>"
