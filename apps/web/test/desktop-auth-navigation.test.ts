import { describe, expect, test } from 'bun:test'

import {
  canonicalDesktopAuthorizationUrl,
  createDesktopCompletionUrl,
  createDesktopSignInUrl,
  normalizeDesktopAuthorizationReturnTo,
  takeLinkError,
  parseDesktopCallbackFragment,
  withOpenedFragment,
} from '../src/lib/desktop-auth-navigation'

describe('desktop browser authentication navigation', () => {
  test('sends an unauthenticated authorization request through sign-in', () => {
    const request = new URL(
      'https://agent-hq.example/api/auth/desktop/authorize?state=state&nonce=nonce&code_challenge=challenge&code_challenge_method=S256&redirect_uri=agent-hq%3A%2F%2Fauth%2Fcallback'
    )

    const signIn = createDesktopSignInUrl(request)

    expect(signIn.origin).toBe(request.origin)
    expect(signIn.pathname).toBe('/auth/sign-in')
    expect(signIn.searchParams.get('returnTo')).toBe(`${request.pathname}${request.search}`)
  })

  test('accepts safe app and desktop authorization return targets', () => {
    expect(
      normalizeDesktopAuthorizationReturnTo('/api/auth/desktop/authorize?state=state&nonce=nonce')
    ).toBe('/api/auth/desktop/authorize?state=state&nonce=nonce')
    expect(normalizeDesktopAuthorizationReturnTo('/?scene=work')).toBe('/?scene=work')
    expect(normalizeDesktopAuthorizationReturnTo('https://evil.example/steal')).toBeNull()
    expect(normalizeDesktopAuthorizationReturnTo('//evil.example/steal')).toBeNull()
    expect(normalizeDesktopAuthorizationReturnTo('/api/auth/sign-out')).toBeNull()
    expect(normalizeDesktopAuthorizationReturnTo('/.//evil.example/steal')).toBeNull()
    expect(normalizeDesktopAuthorizationReturnTo('/a/..//evil.example/steal')).toBeNull()
  })

  test('refuses a return target whose dot segments resolve to another site', () => {
    for (const target of [
      '/.//evil.example/x',
      '/a/..//evil.example',
      '/.\\\\evil.example',
      '/%2e//evil.example',
    ])
      expect(normalizeDesktopAuthorizationReturnTo(target)).toBeNull()
  })

  test('takes the reason a dead verification link adds off its target', () => {
    const dead = new URL('https://octy.test/home?open=a&error=TOKEN_EXPIRED')
    expect(takeLinkError(dead)).toBe(true)
    expect(dead.search).toBe('?open=a')
    const own = new URL('https://octy.test/home?error=mine')
    expect(takeLinkError(own)).toBe(false)
    expect(own.search).toBe('?error=mine')
  })

  test('keeps the one-time desktop callback in a validated completion-page fragment', () => {
    const request = new URL('https://agent-hq.example/api/auth/desktop/authorize')
    const callback =
      'adea://auth/callback?code=one-time-code&nonce=nonce-value-12345&state=state-value-12345'

    const completion = createDesktopCompletionUrl(request, callback)

    expect(completion.origin).toBe(request.origin)
    expect(completion.pathname).toBe('/auth/desktop/complete')
    expect(completion.search).toBe('')
    expect(parseDesktopCallbackFragment(completion.hash)).toBe(callback)
    expect(parseDesktopCallbackFragment('#callback=https%3A%2F%2Fevil.example')).toBeNull()
    expect(
      parseDesktopCallbackFragment(
        '#callback=agent-hq%3A%2F%2Fauth%2Fcallback%3Fcode%3Done-time-code%26nonce%3Dnonce-value-12345%26state%3Dstate-value-12345&callback=duplicate'
      )
    ).toBeNull()
  })

  describe('requests that arrive on a legacy desktop origin', () => {
    // Every parameter an installed build sends; the route-level proof is in
    // test/integration/desktop-auth-legacy-origin.test.ts.
    const query =
      '?client=desktop&code_challenge=Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4&code_challenge_method=S256&nonce=nonce-value-abcdefgh&redirect_uri=adea%3A%2F%2Fauth%2Fcallback&response_type=code&state=state-value-abcdefgh'

    test('continue on the configured canonical origin with the same path and query', () => {
      const target = canonicalDesktopAuthorizationUrl(
        new URL(`https://adea.dev/api/auth/desktop/authorize${query}`),
        'https://octy.ink'
      )
      expect(target?.toString()).toBe(`https://octy.ink/api/auth/desktop/authorize${query}`)
    })

    test('stay put before the product moves, on the canonical origin, and elsewhere', () => {
      const legacy = new URL(`https://adea.dev/api/auth/desktop/authorize${query}`)
      expect(canonicalDesktopAuthorizationUrl(legacy, 'https://adea.dev')).toBeNull()
      expect(canonicalDesktopAuthorizationUrl(legacy, 'https://adea.dev/')).toBeNull()
      expect(
        canonicalDesktopAuthorizationUrl(
          new URL(`https://octy.ink/api/auth/desktop/authorize${query}`),
          'https://octy.ink'
        )
      ).toBeNull()
      expect(
        canonicalDesktopAuthorizationUrl(
          new URL(`https://evil.example/api/auth/desktop/authorize${query}`),
          'https://octy.ink'
        )
      ).toBeNull()
    })

    test('never follow a missing, malformed or non-HTTPS canonical origin', () => {
      const legacy = new URL(`https://adea.dev/api/auth/desktop/authorize${query}`)
      expect(canonicalDesktopAuthorizationUrl(legacy, undefined)).toBeNull()
      expect(canonicalDesktopAuthorizationUrl(legacy, '')).toBeNull()
      expect(canonicalDesktopAuthorizationUrl(legacy, 'not a url')).toBeNull()
      expect(canonicalDesktopAuthorizationUrl(legacy, 'http://octy.ink')).toBeNull()
    })
  })
})

test('denial browser handoff preserves attempt binding and rejects unbound variants', async () => {
  const { createDesktopErrorCompletionUrl } = await import('../src/lib/desktop-auth-navigation')
  const request = new URL(
    'https://adea.example/api/auth/desktop/authorize?nonce=nonce-value-12345&state=state-value-12345'
  )
  const completion = createDesktopErrorCompletionUrl(request, 'early_access')
  const callback = parseDesktopCallbackFragment(completion.hash)
  expect(callback).toBe(
    'adea://auth/callback?error=early_access&nonce=nonce-value-12345&state=state-value-12345'
  )
  expect(completion.search).toBe('')
  for (const url of [
    'adea://auth/callback?error=early_access',
    `${callback}&code=one-time-code`,
    `${callback}&state=duplicate`,
    callback!.replace('early_access', 'unknown'),
  ]) {
    expect(parseDesktopCallbackFragment(`#${new URLSearchParams({ callback: url })}`)).toBeNull()
  }
})

test('the live development app gets its sign-in back on its own adea-dev callback', async () => {
  const { createDesktopErrorCompletionUrl } = await import('../src/lib/desktop-auth-navigation')
  const callback =
    'adea-dev://auth/callback?code=one-time-code&nonce=nonce-value-12345&state=state-value-12345'
  const completion = createDesktopCompletionUrl(
    new URL('https://adea.example/api/auth/desktop/authorize'),
    callback
  )
  expect(parseDesktopCallbackFragment(completion.hash)).toBe(callback)

  const denial = createDesktopErrorCompletionUrl(
    new URL(
      'https://adea.example/api/auth/desktop/authorize?nonce=nonce-value-12345&redirect_uri=adea-dev%3A%2F%2Fauth%2Fcallback&state=state-value-12345'
    ),
    'early_access'
  )
  expect(parseDesktopCallbackFragment(denial.hash)).toBe(
    'adea-dev://auth/callback?error=early_access&nonce=nonce-value-12345&state=state-value-12345'
  )

  expect(
    parseDesktopCallbackFragment(
      `#${new URLSearchParams({ callback: callback.replace('adea-dev://', 'adea-evil://') })}`
    )
  ).toBeNull()
})

const win = (hash: string, initial?: string) => ({
  location: { hash },
  ...(initial === undefined ? {} : { __ADEA_INITIAL_HASH__: initial }),
})

test('sign-in continues with the fragment the page was opened with', () => {
  expect(withOpenedFragment('/machines/pair', win('#w=wsp_1'))).toBe('/machines/pair#w=wsp_1')
  expect(withOpenedFragment('/home', win('', '#prompt=hi'))).toBe('/home#prompt=hi')
  expect(withOpenedFragment('/home', win(''))).toBe('/home')
  expect(withOpenedFragment('/home#here', win('#other'))).toBe('/home#here')
  expect(withOpenedFragment('/api/auth/desktop', win('#other'))).toBe('/api/auth/desktop')
})
