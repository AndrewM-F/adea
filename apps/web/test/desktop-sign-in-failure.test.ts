import { describe, expect, test } from 'bun:test'

import {
  consumeDesktopAuthorizationCallback,
  createDesktopAuthorizationAttempt,
  createDesktopAuthorizationManager,
  createDesktopHttpSessionBroker,
  type DesktopAuthorizationAttempt,
} from '@adea-ai/auth/desktop'
import {
  desktopSignInFailure,
  desktopSignInFailureMessage,
  desktopSignInFailureNote,
  type DesktopSignInFailureReason,
} from '../src/lib/desktop-sign-in-failure'

const ORIGIN = 'https://adea.example'
const EXCHANGE = {
  code: 'one-time-code',
  codeVerifier: 'v'.repeat(64),
  nonce: 'n'.repeat(22),
  redirectUri: 'adea-dev://auth/callback' as const,
}

function callback(attempt: DesktopAuthorizationAttempt, overrides: Record<string, string> = {}) {
  const url = new URL(attempt.redirectUri)
  url.searchParams.set('code', 'one-time-code')
  url.searchParams.set('nonce', attempt.nonce)
  url.searchParams.set('state', attempt.state)
  for (const [name, value] of Object.entries(overrides)) url.searchParams.set(name, value)
  return url.toString()
}

/** The error the real auth code throws for `run`. */
async function thrown(run: () => unknown): Promise<unknown> {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected a failure')
}

function broker(answer: () => Response | Promise<Response>) {
  return createDesktopHttpSessionBroker({
    cloudOrigin: ORIGIN,
    fetch: (async () => answer()) as unknown as typeof fetch,
  })
}

describe('a desktop sign-in that did not finish', () => {
  test('a server error while finishing sign-in says so and keeps the status for the log', async () => {
    const error = await thrown(() =>
      broker(() => new Response('upstream failed', { status: 502 })).exchange(EXCHANGE)
    )
    const failure = desktopSignInFailure(error)
    expect(failure).toEqual({
      reason: 'server_unavailable',
      status: 502,
      message: 'ADEA’s server didn’t finish signing you in. Sign in again.',
    })
    expect(desktopSignInFailureNote(failure)).toEqual({ reason: 'server_unavailable', status: 502 })
  })

  test('a server that refuses the exchange, answers garbage or cannot be reached', async () => {
    const refused = await thrown(() =>
      broker(() => new Response('{}', { status: 400 })).exchange(EXCHANGE)
    )
    expect(desktopSignInFailure(refused).reason).toBe('server_refused')
    const garbage = await thrown(() =>
      broker(() => new Response('<html>', { status: 200 })).exchange(EXCHANGE)
    )
    expect(desktopSignInFailure(garbage).reason).toBe('session_invalid')
    const shapeless = await thrown(() =>
      broker(() => Response.json({ nope: true })).exchange(EXCHANGE)
    )
    expect(desktopSignInFailure(shapeless).reason).toBe('session_invalid')
    const unreachable = await thrown(() =>
      broker(() => {
        throw new TypeError('fetch failed')
      }).exchange(EXCHANGE)
    )
    expect(desktopSignInFailure(unreachable).reason).toBe('network_unavailable')
  })

  test('a link already used, expired or for another attempt', async () => {
    const attempt = await createDesktopAuthorizationAttempt({ redirectUri: EXCHANGE.redirectUri })
    const manager = createDesktopAuthorizationManager({
      vault: { load: async () => null, save: async () => {}, clear: async () => {} },
    })
    expect(
      desktopSignInFailure(await thrown(() => manager.consume(callback(attempt)))).reason
    ).toBe('link_used')
    expect(
      desktopSignInFailure(
        await thrown(() =>
          consumeDesktopAuthorizationCallback({ ...attempt, used: true }, callback(attempt))
        )
      ).reason
    ).toBe('link_used')
    expect(
      desktopSignInFailure(
        await thrown(() =>
          consumeDesktopAuthorizationCallback({ ...attempt, expiresAt: 0 }, callback(attempt))
        )
      ).reason
    ).toBe('link_expired')
    expect(
      desktopSignInFailure(
        await thrown(() =>
          consumeDesktopAuthorizationCallback(
            { ...attempt },
            callback(attempt, { state: 's'.repeat(43) })
          )
        )
      ).reason
    ).toBe('link_invalid')
    expect(desktopSignInFailureMessage('link_used')).toBe(
      'This sign-in link was already used. Click Sign in to get a new one.'
    )
  })

  test('an early-access denial keeps its sentence', async () => {
    const attempt = await createDesktopAuthorizationAttempt()
    const url = new URL(attempt.redirectUri)
    url.searchParams.set('error', 'early_access')
    url.searchParams.set('nonce', attempt.nonce)
    url.searchParams.set('state', attempt.state)
    const failure = desktopSignInFailure(
      await thrown(() => consumeDesktopAuthorizationCallback({ ...attempt }, url.toString()))
    )
    expect(failure).toEqual({ reason: 'early_access', message: 'ADEA is in early access.' })
  })

  test('anything else is unknown, and the note never carries an error’s text', () => {
    const failure = desktopSignInFailure(new Error('code=secret-code&state=abc'))
    expect(failure.reason).toBe('unknown')
    expect(JSON.stringify(desktopSignInFailureNote(failure))).toBe('{"reason":"unknown"}')
    expect(desktopSignInFailure('nope').reason).toBe('unknown')
    expect(desktopSignInFailure(new Error('Authentication failed')).reason).toBe(
      'not_authenticated'
    )
  })

  test('every sentence is short, names ADEA in caps and points at signing in', () => {
    const reasons: DesktopSignInFailureReason[] = [
      'early_access',
      'link_used',
      'link_expired',
      'link_invalid',
      'server_unavailable',
      'server_refused',
      'network_unavailable',
      'session_invalid',
      'not_authenticated',
      'unknown',
    ]
    for (const reason of reasons) {
      const message = desktopSignInFailureMessage(reason)
      expect(message).not.toMatch(/—|Adea\b|adea:\/\//u)
      if (reason !== 'early_access')
        expect(message).toMatch(/Sign in again\.$|Click Sign in to get a new one\.$/u)
    }
  })
})
