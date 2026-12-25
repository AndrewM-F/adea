import { DESKTOP_CALLBACK_URI, isDesktopCallbackUri } from '@adea-ai/auth/desktop'

const DESKTOP_AUTHORIZATION_PATH = '/api/auth/desktop/authorize'
/**
 * Product origins that installed desktop builds still call. Release builds bake
 * the cloud origin in at build time, so a build shipped before the product moved
 * keeps sending its API calls, and opening the system browser, to the old host.
 */
const LEGACY_DESKTOP_CLOUD_ORIGINS: readonly string[] = ['https://adea.dev']

/**
 * Where a desktop authorization request that arrived on a legacy origin must
 * continue. The browser leg needs the sign-in page, the completion page and
 * their assets, which only the canonical product origin serves; the API calls
 * the shell proxies afterwards (exchange, refresh, logout, revoke) stay on the
 * legacy origin. Returns `null` when the request is already on the canonical
 * origin, is not on a legacy origin, or the canonical origin is unusable. The
 * target origin always comes from server configuration, never from the request.
 */
export function canonicalDesktopAuthorizationUrl(
  requestUrl: URL,
  canonicalBaseUrl: string | undefined,
  legacyOrigins: readonly string[] = LEGACY_DESKTOP_CLOUD_ORIGINS
) {
  if (!canonicalBaseUrl || !legacyOrigins.includes(requestUrl.origin)) return null
  let canonical: URL
  try {
    canonical = new URL(canonicalBaseUrl)
  } catch {
    return null
  }
  if (canonical.protocol !== 'https:' || canonical.origin === requestUrl.origin) return null
  return new URL(`${requestUrl.pathname}${requestUrl.search}`, canonical.origin)
}

export function createDesktopCompletionUrl(authorizationUrl: URL, callback: string) {
  const completionUrl = new URL('/auth/desktop/complete', authorizationUrl.origin)
  completionUrl.hash = new URLSearchParams({ callback }).toString()
  return completionUrl
}

export function createDesktopErrorCompletionUrl(authorizationUrl: URL, error: string) {
  // Back to the app that started the sign-in: the request's own callback,
  // which the authorize route has already checked is a desktop target.
  const redirectUri = authorizationUrl.searchParams.get('redirect_uri')
  const callback = new URL(isDesktopCallbackUri(redirectUri) ? redirectUri : DESKTOP_CALLBACK_URI)
  callback.searchParams.set('error', error)
  callback.searchParams.set('nonce', authorizationUrl.searchParams.get('nonce') ?? '')
  callback.searchParams.set('state', authorizationUrl.searchParams.get('state') ?? '')
  return createDesktopCompletionUrl(authorizationUrl, callback.toString())
}

export function parseDesktopCallbackFragment(fragment: string) {
  const fragmentParams = new URLSearchParams(
    fragment.startsWith('#') ? fragment.slice(1) : fragment
  )
  const fragmentKeys = [...fragmentParams.keys()]
  if (
    fragmentKeys.length !== 1 ||
    fragmentKeys[0] !== 'callback' ||
    fragmentParams.getAll('callback').length !== 1
  ) {
    return null
  }

  try {
    const callback = new URL(fragmentParams.get('callback') ?? '')
    if (!isDesktopCallbackUri(`${callback.protocol}//${callback.host}${callback.pathname}`)) {
      return null
    }
    if (callback.username || callback.password || callback.hash) return null

    const denial = callback.searchParams.get('error') === 'early_access'
    const expected = denial ? ['error', 'nonce', 'state'] : ['code', 'nonce', 'state']
    const parameterNames = [...callback.searchParams.keys()]
    if (
      parameterNames.length !== 3 ||
      new Set(parameterNames).size !== parameterNames.length ||
      !parameterNames.every((parameter) => expected.includes(parameter))
    ) {
      return null
    }

    const code = callback.searchParams.get('code') ?? ''
    const nonce = callback.searchParams.get('nonce') ?? ''
    const state = callback.searchParams.get('state') ?? ''
    if (
      (!denial && (code.length < 8 || code.length > 512)) ||
      nonce.length < 16 ||
      nonce.length > 512 ||
      state.length < 16 ||
      state.length > 512
    ) {
      return null
    }
    return callback.toString()
  } catch {
    return null
  }
}

/** Why Better Auth refused a verification link: it opens the link's own target with `?error=`. */
const LINK_ERRORS = new Set(['TOKEN_EXPIRED', 'INVALID_TOKEN', 'USER_NOT_FOUND'])

/** Removes a dead verification link's reason from the address it opened; true when it had one. */
export function takeLinkError(opened: URL): boolean {
  if (!LINK_ERRORS.has(opened.searchParams.get('error') ?? '')) return false
  opened.searchParams.delete('error')
  return true
}

export function createDesktopSignInUrl(authorizationUrl: URL) {
  const signInUrl = new URL('/auth/sign-in', authorizationUrl.origin)
  signInUrl.searchParams.set('returnTo', `${authorizationUrl.pathname}${authorizationUrl.search}`)
  return signInUrl
}

/**
 * Where sign-in continues, with the fragment the page was opened with. The worker sends a signed-out
 * visitor here and the browser carries the fragment along: a pairing code or a prompt link that the
 * server never sees.
 */
export function withOpenedFragment(
  returnTo: string,
  win: Readonly<{ location: Readonly<{ hash: string }> }> = window
): string {
  if (returnTo.startsWith('/api/') || returnTo.includes('#')) return returnTo
  const hash = (win as { __ADEA_INITIAL_HASH__?: string }).__ADEA_INITIAL_HASH__
  return `${returnTo}${hash ?? win.location.hash}`
}

export function normalizeDesktopAuthorizationReturnTo(value: string | null | undefined) {
  if (!value?.startsWith('/') || value.startsWith('//')) return null
  try {
    const target = new URL(value, 'https://agent-hq.invalid')
    // Dot segments can resolve to a path that itself starts with `//`, which names another host.
    if (target.origin !== 'https://agent-hq.invalid' || target.pathname.startsWith('//')) {
      return null
    }
    if (target.pathname.startsWith('/api/') && target.pathname !== DESKTOP_AUTHORIZATION_PATH)
      return null
    // Dot segments can resolve to `//host`, which a browser opens as another site.
    if (target.pathname.startsWith('//')) return null
    return `${target.pathname}${target.search}`
  } catch {
    return null
  }
}
