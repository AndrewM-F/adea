// The signed-in account's own settings (adea#430): where it is signed in, and signing one of those
// out. Machines that run work are a different list, approved by their own keys (see remote-machines).
import type { AuthSignIn } from '@adea-ai/auth/client'

import { clearOfflineAccount } from './offline/account'
import { RemoteSignedOutError } from './remote-machines'

export type SignIn = AuthSignIn

async function authClient() {
  const { createAuthClientAdapter } = await import('@adea-ai/auth/client')
  return createAuthClientAdapter()
}

/** Every browser and app signed in to the account, this one first. */
export async function loadSignIns(): Promise<readonly SignIn[]> {
  const client = await authClient()
  if ((await client.readSession()) === null) throw new RemoteSignedOutError('Signed out')
  return client.listSignIns()
}

/** Ends another browser's sign-in. */
export async function signOutDevice(id: string): Promise<void> {
  await (await authClient()).revokeSession(id)
}

/**
 * Signs this browser out and leaves nothing of the account behind. Throws, with everything still in
 * place, when the server did not end the sign-in.
 */
export async function signOutHere(): Promise<void> {
  await (await authClient()).signOut()
  await clearOfflineAccount()
  window.location.assign('/auth/sign-in?returnTo=%2Fhome')
}

const BROWSERS: readonly (readonly [RegExp, string])[] = [
  [/OctyShell\//, 'Octy'],
  [/\bEdgA?\//, 'Edge'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
]
const SYSTEMS: readonly (readonly [RegExp, string])[] = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/Windows/, 'Windows'],
  [/Macintosh/, 'Mac'],
  [/Linux/, 'Linux'],
]

/** What a person calls a browser: "Safari on iPhone". The user agent is a claim, not a proof. */
export function signInName(userAgent = ''): Readonly<{ label: string; mobile: boolean }> {
  const named = (names: typeof BROWSERS) => names.find(([match]) => match.test(userAgent))?.[1]
  const browser = named(BROWSERS)
  const system = named(SYSTEMS)
  return {
    label: browser && system ? `${browser} on ${system}` : (browser ?? system ?? 'Unknown browser'),
    mobile: /iPhone|iPad|Android/.test(userAgent),
  }
}
