// The renderer starts a desktop sign-in with the callback the hosting shell names
// (`window.__ADEA_DESKTOP_AUTH_CALLBACK__`). Only the two desktop callbacks are
// honoured; anything else falls back to the installed app's `adea://` callback.
import { expect, test } from 'bun:test'

import { desktopAuthCallbackUri } from '../src/lib/desktop-runtime'

test('uses the callback the shell names when it is a desktop callback', () => {
  expect(desktopAuthCallbackUri('adea://auth/callback')).toBe('adea://auth/callback')
  expect(desktopAuthCallbackUri('adea-dev://auth/callback')).toBe('adea-dev://auth/callback')
})

test('falls back to adea:// for a missing or untrusted callback', () => {
  for (const value of [
    undefined,
    null,
    '',
    'https://evil.example/auth/callback',
    'adea-dev://auth/callback?code=x',
    'adea-dev://evil/callback',
    { toString: () => 'adea-dev://auth/callback' },
  ]) {
    expect(desktopAuthCallbackUri(value)).toBe('adea://auth/callback')
  }
})
