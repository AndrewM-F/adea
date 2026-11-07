// The desktop authorization protocol as the desktop shell speaks it: the
// routes, the PKCE material, the authorize and exchange requests and the
// session the client accepts. Shared by the built-Worker qualification and the
// deployed fresh-account runbook, with no qualification machinery attached.

import { createHash, randomBytes } from 'node:crypto'

/** The route the built Worker serves for a desktop authorization request. */
export const DESKTOP_AUTHORIZE_PATH = '/api/auth/desktop/authorize'

/** The route the built Worker serves for a desktop authorization exchange. */
export const DESKTOP_EXCHANGE_PATH = '/api/auth/desktop/exchange'

/** The redirect the desktop contract names, and the only one the routes accept. */
export const DESKTOP_CALLBACK_URI = 'adea://auth/callback'

/** The path the authorize route sends a completed request to. */
export const DESKTOP_COMPLETION_PATH = '/auth/desktop/complete'

/** The origin the desktop shell sends, and one the routes trust. */
export const DESKTOP_TRUSTED_ORIGIN = 'http://127.0.0.1:4789'

/** An origin no desktop request may come from. */
export const HOSTILE_ORIGIN = 'https://hostile.example.test'

/** One request the qualification makes against the built Worker. */
export type BuiltWorkerRequest = {
  readonly method: 'GET' | 'POST' | 'OPTIONS'
  readonly path: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string
}

function base64url(bytes: Buffer): string {
  return bytes.toString('base64url')
}

/** A fresh PKCE verifier and the challenge that names it. */
export function desktopPkcePair(): { readonly verifier: string; readonly challenge: string } {
  const verifier = base64url(randomBytes(48))
  return {
    verifier,
    challenge: createHash('sha256').update(verifier).digest('base64url'),
  }
}

/** A fresh bounded nonce and state, as the desktop contract requires. */
export function desktopNonceAndState(): { readonly nonce: string; readonly state: string } {
  return { nonce: base64url(randomBytes(24)), state: base64url(randomBytes(24)) }
}

/** The authorize request the desktop shell sends. */
export function desktopAuthorizePath(input: {
  readonly challenge: string
  readonly nonce: string
  readonly state: string
  readonly extra?: string
}): string {
  const url = new URL(DESKTOP_AUTHORIZE_PATH, 'https://desktop.invalid')
  url.searchParams.set('client', 'desktop')
  url.searchParams.set('code_challenge', input.challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('nonce', input.nonce)
  url.searchParams.set('redirect_uri', DESKTOP_CALLBACK_URI)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('state', input.state)
  if (input.extra) url.searchParams.set(input.extra, 'unexpected')
  return `${url.pathname}${url.search}`
}

/**
 * The authorization code the built Worker issued, read out of the completion
 * fragment the authorize route redirects to.
 *
 * The route sends the caller to the desktop completion page with the callback
 * in the fragment, so the code never travels in the query string.
 */
export function readIssuedAuthorizationCode(location: string): {
  readonly code: string
  readonly nonce: string
} {
  const fragment = location.split('#')[1] ?? ''
  const callback = new URLSearchParams(fragment).get('callback') ?? ''
  let parsed: URL
  try {
    parsed = new URL(callback)
  } catch {
    return { code: '', nonce: '' }
  }
  return {
    code: parsed.searchParams.get('code') ?? '',
    nonce: parsed.searchParams.get('nonce') ?? '',
  }
}

/** The exchange request the desktop shell sends. */
export function desktopExchangeRequest(input: {
  readonly code: string
  readonly verifier: string
  readonly nonce: string
  readonly origin: string
}): BuiltWorkerRequest {
  return {
    method: 'POST',
    path: DESKTOP_EXCHANGE_PATH,
    headers: {
      'content-type': 'application/json',
      origin: input.origin,
    },
    body: JSON.stringify({
      code: input.code,
      codeVerifier: input.verifier,
      nonce: input.nonce,
      redirectUri: DESKTOP_CALLBACK_URI,
    }),
  }
}

/**
 * The credential shape the real desktop client requires.
 *
 * The client's own patterns, mirrored here: the same base64url alphabet and
 * the same session id shape.
 */
const CLIENT_BASE64_URL = /^[A-Za-z0-9_-]+$/u
const CLIENT_SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu

/** The session the real desktop client reads out of an exchange response. */
export type ValidatedDesktopSession = {
  readonly credential: string
  readonly expiresAt: string
  readonly sessionId: string
}

/**
 * The session the real desktop client reads out of an exchange response.
 *
 * The client parses the complete JSON and requires a base64url credential of
 * 32 to 512 characters, a valid session id and a parseable expiry. A
 * truncated, a malformed or an incomplete answer is not a session, and the
 * qualification must not read one as the session the Worker issued.
 *
 * This is the client's contract, mirrored: the client's own parser is
 * private to the package, and the qualification has to judge the response the
 * same way the client will.
 */
export function readDesktopSession(body: string): ValidatedDesktopSession | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const candidate = parsed as Partial<ValidatedDesktopSession>
  const expiresAt = candidate.expiresAt ? new Date(candidate.expiresAt) : undefined
  if (
    typeof candidate.credential !== 'string' ||
    candidate.credential.length < 32 ||
    candidate.credential.length > 512 ||
    !CLIENT_BASE64_URL.test(candidate.credential) ||
    typeof candidate.sessionId !== 'string' ||
    !CLIENT_SESSION_ID.test(candidate.sessionId) ||
    !expiresAt ||
    Number.isNaN(expiresAt.valueOf())
  ) {
    return null
  }
  return {
    credential: candidate.credential,
    expiresAt: expiresAt.toISOString(),
    sessionId: candidate.sessionId,
  }
}
