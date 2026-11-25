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
 * The webview puts nodes of its own ahead of the server-rendered head as well: Electrobun's CEF
 * response filter inserts its preload `<script>` straight after the opening head tag, and the
 * preload prepends its `<style>` elements. Hydration then starts on those instead of the
 * server's first head node (`<!--$-->`), throws on a null `nextSibling`, and the window stays
 * blank. This script runs at the end of the head, once those nodes exist and before the app's
 * module script: it moves everything ahead of that first node to the end of the head, where
 * hydration does not look. The preload has already run and its styles apply wherever they sit.
 */
export const HEAD_ORDER_SCRIPT =
  '<script>(function(){var h=document.head,m=h&&h.firstChild;' +
  "while(m&&!(m.nodeType===8&&m.data==='$'))m=m.nextSibling;" +
  'if(m)while(h.firstChild!==m)h.appendChild(h.firstChild)})()</script>'
