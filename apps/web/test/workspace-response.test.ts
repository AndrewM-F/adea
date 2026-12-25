import { describe, expect, test } from 'bun:test'

import {
  agentRevisionConflictResponse,
  projectConflictResponse,
  workspaceInvalidRequestResponse,
  readsSealedText,
  workspaceJsonResponse,
  workspaceStoredJsonResponse,
  workspaceStreamResponse,
  workspaceUnavailableResponse,
} from '../src/server/workspace-response'

const resolution = {
  clearTemporaryCredential: false,
  createdCredential: `adea_tmp_${'a'.repeat(43)}`,
  expiresAt: new Date('2030-01-01T00:00:00.000Z'),
  principal: { kind: 'user' as const, userId: 'temporary-user' },
  sessionRotated: false,
  temporary: true,
}

describe('workspace response credentials', () => {
  test('sets an HttpOnly browser cookie but returns no desktop cookie', () => {
    const browser = workspaceJsonResponse(
      { ok: true },
      resolution,
      new Request('http://localhost/api/workspaces/bootstrap', { method: 'POST' })
    )
    expect(browser.headers.get('set-cookie')).toContain('agent_hq_temporary_session=adea_tmp_')
    expect(browser.headers.get('set-cookie')).toContain('HttpOnly')
    expect(browser.headers.get('set-cookie')).not.toContain('Secure')

    const hosted = workspaceJsonResponse(
      { ok: true },
      resolution,
      new Request('https://app.example.test/api/workspaces/bootstrap', { method: 'POST' })
    )
    expect(hosted.headers.get('set-cookie')).toEndWith('; Secure')

    const desktop = workspaceJsonResponse(
      { ok: true },
      resolution,
      new Request('http://localhost/api/workspaces/bootstrap', {
        headers: {
          origin: 'http://127.0.0.1:1420',
          'x-adea-client': 'desktop',
        },
        method: 'POST',
      })
    )
    expect(desktop.headers.get('set-cookie')).toBeNull()
    expect(desktop.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:1420')
  })
})

const asking = (accept?: string) =>
  new Request('http://localhost/api/v1/workspaces/w/tasks', {
    headers: accept ? { accept } : {},
  })

describe('sealed names', () => {
  const task = '33333333-3333-4333-8333-333333333333'
  const title = `adea-sealed:1:task-title:${task}:1:${'n'.repeat(16)}:Y2FuYXJ5`

  test('go as stored to a client that opens them, and as placeholders to an older one', async () => {
    const answer = (accept?: string) =>
      workspaceJsonResponse({ task: { id: task, title } }, resolution, asking(accept), {
        status: 201,
        headers: { 'cache-control': 'no-store' },
      })
    const current = answer('application/json;adea-sealed-text=1')
    expect(await current.json()).toEqual({ task: { id: task, title } })
    for (const accept of [
      undefined,
      '*/*',
      'application/json',
      'application/json;adea-sealed-text=10',
    ]) {
      const older = answer(accept)
      expect(older.status).toBe(201)
      expect(older.headers.get('cache-control')).toBe('no-store')
      expect(older.headers.get('content-type')).toContain('application/json')
      expect(await older.json()).toEqual({ task: { id: task, title: 'Private task' } })
    }
    expect(readsSealedText(asking('text/html, application/json; adea-sealed-text=1'))).toBe(true)
  })

  test('stay sealed in an export, whoever downloads it', async () => {
    const response = workspaceStoredJsonResponse({ title }, resolution, asking('application/json'))
    expect(await response.json()).toEqual({ title })
  })
})

function desktopRequest(): Request {
  return new Request('http://localhost/api/marketplace/catalog', {
    headers: { origin: 'http://127.0.0.1:4789', 'x-adea-client': 'desktop' },
    method: 'POST',
  })
}

describe('workspace streamed responses', () => {
  test('forwards chunks while the upstream body is still open', async () => {
    // The catalog is tens of megabytes. If this helper ever buffers the body
    // (for example by awaiting `upstream.text()` or `upstream.json()`), the
    // first chunk cannot arrive before the upstream closes, and the worker
    // holds the whole payload twice — which is what returned a Cloudflare
    // 1102 to a fresh client with no cached snapshot.
    let releaseSecondChunk: (() => void) | undefined
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"catalogId":'))
          return new Promise<void>((resolve) => {
            releaseSecondChunk = () => {
              controller.enqueue(new TextEncoder().encode('"catalog-1"}'))
              controller.close()
              resolve()
            }
          })
        },
      }),
      { headers: { 'content-type': 'application/json' } }
    )

    const streamed = workspaceStreamResponse(upstream, resolution, desktopRequest())
    expect(streamed.headers.get('content-type')).toContain('application/json')
    expect(streamed.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:4789')
    expect(streamed.headers.get('set-cookie')).toBeNull()

    const reader = streamed.body?.getReader()
    expect(reader).toBeDefined()
    const firstChunk = await Promise.race([
      reader!.read(),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 2_000)),
    ])
    expect(firstChunk).not.toBe('timeout')
    expect(
      new TextDecoder().decode((firstChunk as ReadableStreamReadResult<Uint8Array>).value)
    ).toBe('{"catalogId":')

    releaseSecondChunk?.()
    expect(new TextDecoder().decode((await reader!.read()).value)).toBe('"catalog-1"}')
  })

  test('passes an empty 304 revalidation through with its entity tag', () => {
    const streamed = workspaceStreamResponse(
      new Response(null, { status: 304 }),
      resolution,
      desktopRequest(),
      { headers: { etag: 'W/"a.b"', 'access-control-expose-headers': 'ETag' } }
    )
    expect(streamed.status).toBe(304)
    expect(streamed.body).toBeNull()
    expect(streamed.headers.get('etag')).toBe('W/"a.b"')
    expect(streamed.headers.get('access-control-expose-headers')).toBe('ETag')
  })

  test('keeps the headers that describe the unread body: encoding, entity tag and Vary', () => {
    const streamed = workspaceStreamResponse(
      new Response(Bun.gzipSync(new TextEncoder().encode('{}')), {
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          etag: 'W/"a.b"',
          vary: 'accept-encoding',
        },
      }),
      resolution,
      desktopRequest()
    )
    expect(streamed.headers.get('content-encoding')).toBe('gzip')
    expect(streamed.headers.get('etag')).toBe('W/"a.b"')
    expect(streamed.headers.get('vary')).toBe('accept-encoding, Origin')
  })

  test('preserves the upstream status so a rejected read still fails', async () => {
    const streamed = workspaceStreamResponse(
      new Response('{"code":"CONTROL_PLANE_UNAVAILABLE"}', {
        headers: { 'content-type': 'application/json' },
        status: 503,
      }),
      resolution,
      desktopRequest()
    )
    expect(streamed.status).toBe(503)
    expect(await streamed.text()).toBe('{"code":"CONTROL_PLANE_UNAVAILABLE"}')
  })
})

test('expires a discarded temporary browser credential without returning a replacement', () => {
  const response = workspaceJsonResponse(
    { ok: true },
    {
      clearTemporaryCredential: true,
      principal: resolution.principal,
      sessionRotated: false,
      temporary: true,
    },
    new Request('https://hq.example/api/workspaces')
  )
  const cookie = response.headers.get('set-cookie')
  expect(cookie).toStartWith('agent_hq_temporary_session=;')
  expect(cookie).toContain('Max-Age=0')
})

test('returns the workspace protocol errors with the desktop origin headers', async () => {
  for (const [response, status, code] of [
    [workspaceUnavailableResponse(desktopRequest()), 404, 'workspace_unavailable'],
    [workspaceInvalidRequestResponse(desktopRequest()), 400, 'invalid_request'],
    [agentRevisionConflictResponse(desktopRequest()), 409, 'AGENT_REVISION_CONFLICT'],
    [projectConflictResponse(desktopRequest()), 409, 'project_conflict'],
  ] as const) {
    expect(response.status).toBe(status)
    expect(await response.json()).toMatchObject({ code })
    expect(response.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:4789')
  }
})
