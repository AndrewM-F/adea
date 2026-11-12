import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { proxyClientDevRequest, resolveClientDevOrigin } from '../shell/src/client-dev-proxy'

test('live mode is off without a dev URL', () => {
  expect(resolveClientDevOrigin(undefined, false)).toBeUndefined()
  expect(resolveClientDevOrigin('', false)).toBeUndefined()
})

test('only a bare loopback http origin is accepted', () => {
  expect(resolveClientDevOrigin('http://127.0.0.1:5179', false)).toBe('http://127.0.0.1:5179')
  expect(resolveClientDevOrigin('http://localhost:5179/', false)).toBe('http://localhost:5179')
  for (const value of [
    'https://127.0.0.1:5179',
    'http://example.com:5179',
    'http://127.0.0.1:5179/app',
    'http://user@127.0.0.1:5179',
  ])
    expect(() => resolveClientDevOrigin(value, false)).toThrow()
})

test('a release build refuses live mode', () => {
  expect(() => resolveClientDevOrigin('http://127.0.0.1:5179', true)).toThrow(/release/)
})

test('HTML is forwarded with the bridge injected; other assets pass through', async () => {
  const seen: string[] = []
  const fakeFetch = (async (input: URL, init?: RequestInit) => {
    seen.push(String(input))
    expect(new Headers(init?.headers).get('host')).toBeNull()
    const html = new URL(String(input)).pathname === '/'
    return new Response(html ? '<html><head></head></html>' : 'export {}', {
      headers: {
        'content-type': html ? 'text/html' : 'text/javascript',
        'content-length': '1',
      },
    })
  }) as typeof fetch
  const inject = (html: string) =>
    html.replace('<head>', '<head><script src="/__adea/bridge.js"></script>')
  const page = await proxyClientDevRequest(
    new Request('http://127.0.0.1:4799/?x=1'),
    'http://127.0.0.1:5179',
    inject,
    fakeFetch
  )
  expect(await page.text()).toContain('/__adea/bridge.js')
  expect(page.headers.get('content-length')).toBeNull()
  const script = await proxyClientDevRequest(
    new Request('http://127.0.0.1:4799/@vite/client'),
    'http://127.0.0.1:5179',
    inject,
    fakeFetch
  )
  expect(await script.text()).toBe('export {}')
  expect(seen).toEqual(['http://127.0.0.1:5179/?x=1', 'http://127.0.0.1:5179/@vite/client'])
})

test('an unreachable dev server answers 502', async () => {
  const failing = (async () => {
    throw new Error('refused')
  }) as unknown as typeof fetch
  const response = await proxyClientDevRequest(
    new Request('http://127.0.0.1:4799/'),
    'http://127.0.0.1:5179',
    (html) => html,
    failing
  )
  expect(response.status).toBe(502)
})

test('the live launcher uses the shell port the cloud trusts as the live desktop origin', () => {
  const root = join(import.meta.dir, '..', '..', '..')
  const launcher = readFileSync(join(root, 'apps/desktop/scripts/live.mjs'), 'utf8')
  const boundary = readFileSync(join(root, 'apps/web/src/server/desktop-workspace.ts'), 'utf8')
  const port = /ADEA_LIVE_SHELL_PORT \?\? (\d+)/.exec(launcher)?.[1]
  expect(port).toBe('4799')
  expect(boundary).toContain(`const LIVE_DESKTOP_ORIGIN = 'http://127.0.0.1:${port}'`)
})
