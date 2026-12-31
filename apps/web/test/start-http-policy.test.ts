import { describe, it } from 'bun:test'
import assert from 'node:assert/strict'

import {
  documentGate,
  ENTRY_ACCESS_HEADER,
  failure,
  finalizeDynamicResponse,
  remoteDocumentPolicy,
  rootDocumentPolicy,
  sessionUnavailableDocument,
  stripEntryAccessHeader,
  withEntryAccess,
} from '../src/start/http-policy.ts'
import { isRemoteDocumentPath, REMOTE_SECTIONS } from '../src/lib/remote-navigation.ts'

const origin = 'https://adea-start.test'
const request = (path = '/', options: RequestInit = {}) => new Request(`${origin}${path}`, options)

function noStore(response: Response) {
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.match(response.headers.get('x-robots-tag'), /noindex/)
}
describe('dynamic response policy', () => {
  it('marks every dynamic response private and unindexed', async () => {
    for (const response of [
      await finalizeDynamicResponse(
        new Response('ok', { headers: { 'Content-Type': 'text/plain' } }),
        request()
      ),
      await finalizeDynamicResponse(
        Response.json({ access: 'allowed' }),
        request('/api/web-entry')
      ),
      await finalizeDynamicResponse(
        new Response('<!doctype html><html>workspace</html>', {
          headers: { 'Content-Type': 'text/html' },
        }),
        request('/')
      ),
    ]) {
      noStore(response)
    }
  })
  it('preserves status, status text and body while adding the policy headers', async () => {
    const response = await finalizeDynamicResponse(
      Response.json({ code: 'workspace_unavailable' }, { status: 401, statusText: 'Unauthorized' }),
      request('/api/workspaces/bootstrap', { method: 'POST' })
    )
    assert.equal(response.status, 401)
    assert.equal(response.statusText, 'Unauthorized')
    assert.deepEqual(await response.json(), { code: 'workspace_unavailable' })
  })
  it('does not buffer a streaming body', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('first'))
        controller.close()
      },
    })
    const response = await finalizeDynamicResponse(new Response(stream), request('/api/events'))
    assert.equal(await response.text(), 'first')
  })
  // adea#292: copying every dynamic response into a new one cost Worker CPU on each request.
  it('sets the policy headers on a response the Worker built and returns it as it is', async () => {
    const built = Response.json({ members: [] }, { headers: { 'X-Route': 'members' } })
    const response = await finalizeDynamicResponse(built, request('/api/v1/workspaces/w/members'))
    assert.equal(response, built)
    noStore(response)
    assert.equal(response.headers.get('x-route'), 'members')
    assert.deepEqual(await response.json(), { members: [] })
  })
  it('copies a response whose headers cannot change, as one from fetch', async () => {
    const upstream = new Response('proxied', { status: 202, statusText: 'Accepted' })
    const frozen = new Headers(upstream.headers)
    Object.defineProperty(frozen, 'set', {
      value: () => {
        throw new TypeError("Can't modify immutable headers.")
      },
    })
    Object.defineProperty(upstream, 'headers', { value: frozen })
    const response = await finalizeDynamicResponse(upstream, request('/api/proxy'))
    assert.notEqual(response, upstream)
    noStore(response)
    assert.equal(response.status, 202)
    assert.equal(response.statusText, 'Accepted')
    assert.equal(await response.text(), 'proxied')
  })
  it('answers HEAD with no body', async () => {
    const response = await finalizeDynamicResponse(
      new Response('body', { headers: { 'Content-Type': 'text/plain' } }),
      request('/', { method: 'HEAD' })
    )
    noStore(response)
    assert.equal(response.body, null)
  })
  it('rejects root mutations with the migration-era 405 contract', () => {
    const rejected = rootDocumentPolicy(request('/', { method: 'POST' }))
    assert.ok(rejected)
    assert.equal(rejected.status, 405)
    assert.equal(rejected.headers.get('allow'), 'GET, HEAD')
    noStore(rejected)
    assert.equal(rootDocumentPolicy(request('/', { method: 'GET' })), null)
    assert.equal(rootDocumentPolicy(request('/', { method: 'HEAD' })), null)
    assert.equal(rootDocumentPolicy(request('/other', { method: 'POST' })), null)
  })
  it('rejects unsupported root PHP scripts before the document renderer', async () => {
    for (const path of ['/wp-login.php', '/xmlrpc.php', '/wp-login.php?probe=synthetic']) {
      for (const method of ['GET', 'HEAD', 'POST']) {
        const response = rootDocumentPolicy(request(path, { method }))
        assert.ok(response)
        assert.equal(response.status, 404)
        noStore(response)
        assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8')
        assert.equal(await response.text(), method === 'HEAD' ? '' : 'Not found')
      }
    }
  })
  it('keeps API paths, auth return targets and other document paths on their existing handlers', () => {
    for (const path of [
      '/',
      '/?view=chat&returnTo=/wp-login.php',
      '/auth/sign-in?returnTo=/xmlrpc.php',
      '/invite/synthetic-token',
      '/api/v1/account/summary',
      '/api/v1/workspaces/synthetic/files/wp-login.php',
      '/wp-login.php/child',
      '/other',
    ]) {
      assert.equal(rootDocumentPolicy(request(path)), null)
    }
  })
  it('returns no body for HEAD while keeping the status and headers', async () => {
    const response = await finalizeDynamicResponse(
      new Response('body', { status: 200, headers: { 'Content-Type': 'text/html' } }),
      request('/', { method: 'HEAD' })
    )
    assert.equal(response.status, 200)
    assert.equal(await response.text(), '')
    noStore(response)
  })
  it('never echoes request details in a failure body', () => {
    const response = failure(503, 'Workspace entry is temporarily unavailable')
    assert.equal(response.status, 503)
    noStore(response)
  })
})
const redirectFor = (url: string) => {
  const { pathname, search } = new URL(url)
  if (pathname !== '/' && !isRemoteDocumentPath(pathname)) return null
  return `/auth/sign-in?returnTo=${encodeURIComponent(`${pathname}${search}`)}`
}

describe('entry-gate redirect target', () => {
  it('carries the requested search into sign-in so deep links survive', () => {
    const deep = redirectFor('https://adea.test/?view=chat&scene=home')
    assert.ok(deep)
    const target = new URL(deep, 'https://adea.test').searchParams.get('returnTo')
    assert.equal(target, '/?view=chat&scene=home')
    // A bare root still round-trips to the workspace root.
    const bare = redirectFor('https://adea.test/')
    assert.equal(new URL(bare!, 'https://adea.test').searchParams.get('returnTo'), '/')
    // Round-trip through the sign-in page's validator keeps the search intact.
    const parsed = new URLSearchParams(new URL(deep, 'https://adea.test').search)
    assert.equal(parsed.get('returnTo'), '/?view=chat&scene=home')
  })
  it('returns a remote page to itself after sign-in', () => {
    const target = redirectFor('https://adea.test/machines?focus=1')
    assert.equal(
      new URL(target!, 'https://adea.test').searchParams.get('returnTo'),
      '/machines?focus=1'
    )
    assert.equal(redirectFor('https://adea.test/auth/sign-in'), null)
  })
})

describe('remote access documents', () => {
  it('covers each section and everything below it', () => {
    assert.deepEqual(
      [...REMOTE_SECTIONS],
      ['/home', '/approvals', '/agents', '/tasks', '/machines', '/dev', '/connections', '/settings']
    )
    for (const path of REMOTE_SECTIONS) {
      assert.equal(isRemoteDocumentPath(path), true)
      assert.equal(isRemoteDocumentPath(`${path}/`), true)
      assert.equal(isRemoteDocumentPath(`${path}/deeper/page`), true)
    }
    for (const path of ['/', '/homes', '/api/home', '/agentsx/a/b', '/auth/sign-in', '/invite'])
      assert.equal(isRemoteDocumentPath(path), false)
  })
  it('takes GET and HEAD only on Octy pages', () => {
    for (const path of ['/home', '/agents/wsp_1/chn_1']) {
      assert.equal(remoteDocumentPolicy(request(path)), null)
      assert.equal(remoteDocumentPolicy(request(path, { method: 'HEAD' })), null)
      const posted = remoteDocumentPolicy(request(path, { method: 'POST' }))
      assert.equal(posted?.status, 405)
      assert.equal(posted?.headers.get('allow'), 'GET, HEAD')
      noStore(posted!)
    }
    for (const path of ['/', '/api/workspaces', '/auth/sign-in'])
      assert.equal(remoteDocumentPolicy(request(path, { method: 'POST' })), null)
  })
  it('gates every page on octy.ink, so a signed-out visitor never sees a 404', () => {
    for (const path of [
      '/',
      '/home',
      '/agents/wsp_1/chn_1',
      '/not-a-page',
      '/settings/deep/link',
      '/guest/more',
    ])
      assert.equal(documentGate(path, false), 'octy')
  })
  it('leaves sign-in, callbacks, invitations, the API, framework endpoints and files open', () => {
    for (const path of [
      '/auth/sign-in',
      '/auth/desktop/complete',
      '/auth/reset-password',
      '/invite',
      '/invite/synthetic-token',
      '/guest',
      // The router opens the same page for these, and its policy already covers them.
      '/guest/',
      '/GUEST',
      '/api',
      '/api/workspaces',
      '/api/v1/pi-relay/connect',
      '/_serverFn/abc',
      '/.well-known/security.txt',
      '/icon.svg',
      '/start-assets/index-abc12345.js',
      '/wp-login.php',
    ])
      for (const lane of [false, true]) assert.equal(documentGate(path, lane), null)
  })
  it('keeps the desktop workspace at the root only in local development', () => {
    assert.equal(documentGate('/', true), 'workspace')
    assert.equal(documentGate('/home', true), 'octy')
    assert.equal(documentGate('/not-a-page', true), null)
  })
})

it('resets the reserved entry decision before forwarding a trusted decision', async () => {
  const incoming = request('/api/workspaces', {
    method: 'POST',
    body: '{}',
    headers: { 'content-type': 'application/json', [ENTRY_ACCESS_HEADER]: 'allowed' },
  })
  const cleaned = stripEntryAccessHeader(incoming)
  assert.equal(cleaned.headers.has(ENTRY_ACCESS_HEADER), false)
  assert.equal(stripEntryAccessHeader(cleaned), cleaned)
  const forwarded = withEntryAccess(cleaned, 'denied')
  assert.equal(forwarded.headers.get(ENTRY_ACCESS_HEADER), 'denied')
  assert.equal(forwarded.headers.get('content-type'), 'application/json')
  assert.equal(await forwarded.text(), '{}')
})

describe('the page for a session that could not be read', () => {
  it('says so without signing anyone out, is never stored, and runs no script', async () => {
    const page = sessionUnavailableDocument(request('/home'), ['a=1; Path=/', 'b=2; Path=/'])
    assert.equal(page.status, 503)
    assert.equal(page.headers.get('location'), null)
    assert.equal(page.headers.get('retry-after'), '30')
    assert.deepEqual(page.headers.getSetCookie(), ['a=1; Path=/', 'b=2; Path=/'])
    assert.match(page.headers.get('content-security-policy') ?? '', /^default-src 'none'/)
    noStore(page)
    assert.match(await page.text(), /This doesn't sign you out/)
  })
  it('answers a HEAD request with the same status and no body', async () => {
    const head = sessionUnavailableDocument(request('/home', { method: 'HEAD' }))
    assert.equal(head.status, 503)
    assert.equal(await head.text(), '')
  })
})
