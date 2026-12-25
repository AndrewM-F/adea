import { isRemoteDocumentPath } from '../lib/remote-navigation'

/**
 * Octy's pages without a network (adea#432). Only two things are kept here, and neither is private:
 * the app's own files, and its documents, which the server sends as an empty frame. Answers from
 * the API are never kept by the worker; the page keeps those sealed (`lib/offline`).
 */
export const FILES_CACHE = 'octy-files-v1'
export const DOCUMENTS_CACHE = 'octy-documents-v1'

/** Files that never change under their name. */
const HASHED_FILE = /^\/(?:start-assets|themes)\//
/** Files that may change: shown from the cache only when the network does not answer. */
const PLAIN_FILE =
  /^\/(?:fonts|icons|assets|brand|home)\/|^\/(?:manifest\.webmanifest|icon\.svg|favicon\.ico)$/

const FILES_LIMIT = 600
const DOCUMENTS_LIMIT = 40

type Request_ = Readonly<{ method: string; mode: string; url: string }>

export type ShellRoute = 'document' | 'hashed-file' | 'plain-file' | 'sign-in' | null

/** What the worker does with a request; `null` leaves it to the browser. */
export function shellRoute(request: Request_, origin: string): ShellRoute {
  if (request.method !== 'GET') return null
  const url = new URL(request.url)
  if (url.origin !== origin) return null
  if (request.mode === 'navigate') {
    if (url.pathname === '/auth/sign-in') return 'sign-in'
    return url.pathname === '/' || isRemoteDocumentPath(url.pathname) ? 'document' : null
  }
  if (HASHED_FILE.test(url.pathname)) return 'hashed-file'
  return PLAIN_FILE.test(url.pathname) ? 'plain-file' : null
}

type Environment = Readonly<{
  caches: Pick<CacheStorage, 'open'>
  fetch: (request: Request) => Promise<Response>
  origin: string
}>

/** A page's own document, kept by path: its query and fragment are read in the page. */
const documentKey = (url: URL) => `${url.origin}${url.pathname}`

/** Kept files this worker answered with: the open version uses them, however long ago they were kept. */
const inUse = new Set<string>()

/** The oldest go first: a cache lists its entries in the order they were added. */
async function trim(cache: Cache, limit: number) {
  const keys = await cache.keys()
  const spare = keys.filter((key) => !inUse.has(key.url))
  await Promise.all(
    spare.slice(0, Math.max(0, keys.length - limit)).map((key) => cache.delete(key))
  )
}

async function keep(environment: Environment, name: string, key: string, response: Response) {
  try {
    const cache = await environment.caches.open(name)
    await cache.delete(key)
    await cache.put(key, response)
    await trim(cache, name === FILES_CACHE ? FILES_LIMIT : DOCUMENTS_LIMIT)
  } catch {
    // A full disk keeps what it already had.
  }
}

/** A complete answer from this page itself. A sign-in redirect is another page's document. */
const keepable = (response: Response) =>
  response.status === 200 && !response.redirected && response.type === 'basic'

export async function answerFile(
  environment: Environment,
  request: Request,
  route: 'hashed-file' | 'plain-file'
): Promise<Response> {
  const cache = await environment.caches.open(FILES_CACHE)
  if (route === 'hashed-file') {
    const kept = await cache.match(request.url)
    if (kept) {
      inUse.add(request.url)
      return kept
    }
  }
  try {
    const response = await environment.fetch(request)
    if (keepable(response)) await keep(environment, FILES_CACHE, request.url, response.clone())
    return response
  } catch (error) {
    const kept = await cache.match(request.url)
    if (kept) return kept
    throw error
  }
}

/**
 * A page: from the network when there is one. Without it, the page's own kept document, else Home's,
 * which then opens the page asked for.
 */
export async function answerDocument(
  environment: Environment,
  request: Request
): Promise<Response> {
  const url = new URL(request.url)
  try {
    const response = await environment.fetch(request)
    if (
      keepable(response) &&
      response.headers.get('content-type')?.startsWith('text/html') &&
      url.pathname !== '/'
    )
      await keep(environment, DOCUMENTS_CACHE, documentKey(url), response.clone())
    return response
  } catch {
    const cache = await environment.caches.open(DOCUMENTS_CACHE)
    const kept = url.pathname === '/' ? undefined : await cache.match(documentKey(url))
    if (kept) return kept
    if (url.pathname !== '/home' && (await cache.match(`${url.origin}/home`)))
      return Response.redirect(
        url.pathname === '/'
          ? `${url.origin}/home`
          : `${url.origin}/home?open=${encodeURIComponent(url.pathname + url.search)}`,
        302
      )
    return offlineDocument()
  }
}

/** Nothing was kept yet, so there is no app to show. Plain and self-contained. */
function offlineDocument(): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline | Octy</title><style>:root{color-scheme:light dark}body{font:16px system-ui,sans-serif;display:grid;place-content:center;gap:12px;min-height:100dvh;margin:0;text-align:center}h1{font-size:18px;margin:0}a{min-height:44px;line-height:44px}</style></head><body><h1>You're offline</h1><a href="">Try again</a></body></html>`,
    {
      status: 503,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    }
  )
}
