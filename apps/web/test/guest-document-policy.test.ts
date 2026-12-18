// The guest link page (#409) answers with its own strict CSP: a fresh nonce on every script the
// server rendered, nothing framed, nothing sent anywhere but this origin.
import { describe, expect, test } from 'bun:test'

import {
  guestContentSecurityPolicy,
  guestDocumentPolicy,
  guestOriginRequest,
  isGuestDocumentPath,
  withoutCookies,
} from '../src/start/http-policy.ts'

const page = () =>
  new Response(
    '<!doctype html><html><head><script>window.__ADEA_INITIAL_HASH__ ??= location.hash</script>' +
      '<script type="module" src="/assets/client.js"></script></head><body></body></html>',
    { headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': '160' } }
  )

describe('the guest page policy', () => {
  test('puts the nonce on every rendered script and sends a strict CSP', async () => {
    const answered = guestDocumentPolicy(page(), new Request('https://octy.test/guest'), 'n0nce')
    const html = await answered.text()
    expect(html.match(/<script[^>]* nonce="n0nce"/g)).toHaveLength(2)
    expect(answered.headers.get('content-length')).toBeNull()
    const csp = answered.headers.get('content-security-policy')!
    expect(csp).toBe(guestContentSecurityPolicy('n0nce'))
    for (const directive of [
      "default-src 'none'",
      "script-src 'self' 'nonce-n0nce'",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "object-src 'none'",
    ])
      expect(csp).toContain(directive)
    expect(csp).not.toMatch(/script-src[^;]*unsafe/)
    expect(answered.headers.get('x-frame-options')).toBe('DENY')
    expect(answered.headers.get('referrer-policy')).toBe('no-referrer')
  })

  test('covers every path the router renders as the guest page', async () => {
    // The router matches without regard to case or trailing slashes, so these all render the page.
    for (const path of ['/guest', '/guest/', '/GUEST', '/Guest//']) {
      expect(isGuestDocumentPath(path)).toBe(true)
      const answered = guestDocumentPolicy(page(), new Request(`https://octy.test${path}`), 'n0nce')
      expect(answered.headers.get('content-security-policy')).toBe(
        guestContentSecurityPolicy('n0nce')
      )
      expect(answered.headers.get('x-frame-options')).toBe('DENY')
      expect((await answered.text()).match(/<script[^>]* nonce="n0nce"/g)).toHaveLength(2)
    }
    for (const path of ['/guests', '/guest/x', '/x/guest', '/gues%74', '/'])
      expect(isGuestDocumentPath(path)).toBe(false)
  })

  test('a fresh nonce on every answer', () => {
    const one = guestDocumentPolicy(page(), new Request('https://octy.test/guest'))
    const two = guestDocumentPolicy(page(), new Request('https://octy.test/guest'))
    expect(one.headers.get('content-security-policy')).not.toBe(
      two.headers.get('content-security-policy')
    )
  })

  test('leaves every other answer alone', () => {
    const other = page()
    expect(guestDocumentPolicy(other, new Request('https://octy.test/today'))).toBe(other)
    const post = page()
    expect(
      guestDocumentPolicy(post, new Request('https://octy.test/guest', { method: 'POST' }))
    ).toBe(post)
    const json = Response.json({})
    expect(guestDocumentPolicy(json, new Request('https://octy.test/guest'))).toBe(json)
  })
})

const GUEST = 'https://guest.octy.test'
const at = (url: string, headers: Record<string, string> = {}) => new Request(url, { headers })

describe('the cookieless guest origin (#409 F4)', () => {
  test('is off until configured, and leaves every other host alone', () => {
    expect(guestOriginRequest(at('https://guest.octy.test/api/v1/me'), undefined)).toBeNull()
    expect(guestOriginRequest(at('https://octy.test/api/v1/me'), GUEST)).toBeNull()
  })

  test('serves the guest page, its two routes and files there, never with a cookie', () => {
    for (const path of [
      '/guest',
      '/GUEST/',
      '/api/guest-shares/open',
      '/api/guest-shares/feedback',
      '/assets/client.js',
      '/_serverFn/x',
    ]) {
      const passed = guestOriginRequest(at(`${GUEST}${path}`, { cookie: 'session=abc' }), GUEST)
      expect(passed).toBeInstanceOf(Request)
      expect((passed as Request).headers.get('cookie')).toBeNull()
    }
  })

  test('keeps a guest call’s body when it drops the cookie', async () => {
    const passed = guestOriginRequest(
      new Request(`${GUEST}/api/guest-shares/open`, {
        method: 'POST',
        headers: { cookie: 'session=abc', 'content-type': 'application/json' },
        body: '{"shareId":"x"}',
      }),
      GUEST
    ) as Request
    expect(passed.headers.get('cookie')).toBeNull()
    expect(passed.method).toBe('POST')
    expect(await passed.text()).toBe('{"shareId":"x"}')
  })

  test('answers 404 for every authenticated route and page', async () => {
    for (const path of [
      '/',
      '/today',
      '/auth/sign-in',
      '/api/v1/workspaces/w/channels/c/guest-shares',
      '/api/guest-shares/open/x',
      '/invite',
    ]) {
      const refused = guestOriginRequest(at(`${GUEST}${path}`), GUEST)
      expect(refused).toBeInstanceOf(Response)
      expect((refused as Response).status).toBe(404)
    }
  })

  test('drops any cookie an answer would set there', () => {
    const answered = withoutCookies(
      new Response('ok', { headers: { 'set-cookie': 'a=b', 'content-type': 'text/plain' } })
    )
    expect(answered.headers.get('set-cookie')).toBeNull()
    expect(answered.headers.get('content-type')).toBe('text/plain')
  })
})
