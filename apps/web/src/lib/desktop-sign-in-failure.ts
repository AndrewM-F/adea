// Why a desktop sign-in did not finish after the browser handed the callback back.
//
// The callback can reach the app and still fail: the one-time link was already spent, the attempt
// expired, or the server did not answer the exchange. Each failure gets a short sentence for the
// person (a toast, and Settings › Account) and a reason code for the shell log. The code is one of
// the fixed names below, plus the HTTP status when the server answered; it never carries the
// callback, the code, the verifier or any other secret.
import {
  DesktopAuthorizationDeniedError,
  DesktopSessionUnavailableError,
} from '@adea-ai/auth/desktop'
import { DESKTOP_SIGN_IN_LINK_USED_MESSAGE } from './desktop-sign-in-wait'

export type DesktopSignInFailureReason =
  | 'early_access'
  | 'link_used'
  | 'link_expired'
  | 'link_invalid'
  | 'server_unavailable'
  | 'server_refused'
  | 'network_unavailable'
  | 'session_invalid'
  | 'not_authenticated'
  | 'unknown'

export type DesktopSignInFailure = Readonly<{
  reason: DesktopSignInFailureReason
  /** The HTTP status the server answered with, when it answered. */
  status?: number
  message: string
}>

const MESSAGES: Record<DesktopSignInFailureReason, string> = {
  early_access: 'ADEA is in early access.',
  link_used: DESKTOP_SIGN_IN_LINK_USED_MESSAGE,
  link_expired: 'Sign-in link expired. Sign in again.',
  link_invalid: 'That sign-in link doesn’t match this sign-in. Sign in again.',
  server_unavailable: 'ADEA’s server didn’t finish signing you in. Sign in again.',
  server_refused: 'ADEA’s server refused the sign-in. Sign in again.',
  network_unavailable: 'ADEA couldn’t reach its server to finish signing in. Sign in again.',
  session_invalid: 'ADEA’s server sent an answer it couldn’t read. Sign in again.',
  not_authenticated: 'Sign-in didn’t finish. Sign in again.',
  unknown: 'Sign-in didn’t finish. Sign in again.',
}

/** The sentence for a reason code. */
export function desktopSignInFailureMessage(reason: DesktopSignInFailureReason): string {
  return MESSAGES[reason]
}

// The errors packages/auth/src/desktop.ts throws while consuming the callback and exchanging it.
const BY_ERROR_MESSAGE: ReadonlyArray<readonly [string, DesktopSignInFailureReason]> = [
  ['Desktop authorization attempt is unavailable', 'link_used'],
  ['Desktop authorization was already consumed', 'link_used'],
  ['Desktop authorization expired', 'link_expired'],
  ['Desktop authorization callback is not trusted', 'link_invalid'],
  ['Desktop authorization callback must not contain credentials', 'link_invalid'],
  ['Desktop authorization callback contains duplicate parameters', 'link_invalid'],
  ['Desktop authorization denial is invalid', 'link_invalid'],
  ['Desktop authorization code is invalid', 'link_invalid'],
  ['Desktop authorization state mismatch', 'link_invalid'],
  ['Desktop authorization nonce mismatch', 'link_invalid'],
  ['Desktop session request failed', 'server_refused'],
  ['Desktop session response is invalid', 'session_invalid'],
  ['Authentication failed', 'not_authenticated'],
]

const failureOf = (reason: DesktopSignInFailureReason, status?: number): DesktopSignInFailure => ({
  reason,
  ...(status === undefined ? {} : { status }),
  message: MESSAGES[reason],
})

/** Classifies an error from consuming the callback or completing the sign-in. */
export function desktopSignInFailure(error: unknown): DesktopSignInFailure {
  if (error instanceof DesktopAuthorizationDeniedError) return failureOf('early_access')
  if (error instanceof DesktopSessionUnavailableError)
    return failureOf('server_unavailable', error.status)
  // fetch rejects with a TypeError when the server cannot be reached at all.
  if (error instanceof TypeError) return failureOf('network_unavailable')
  // A body that is not JSON: the server answered with something other than a session.
  if (error instanceof SyntaxError) return failureOf('session_invalid')
  if (error instanceof Error) {
    const known = BY_ERROR_MESSAGE.find(([message]) => message === error.message)
    if (known) return failureOf(known[1])
  }
  return failureOf('unknown')
}

/** The arguments `desktop_auth_note_failure` takes: the reason code and the status, nothing else. */
export function desktopSignInFailureNote(
  failure: DesktopSignInFailure
): Readonly<{ reason: DesktopSignInFailureReason; status?: number }> {
  return failure.status === undefined
    ? { reason: failure.reason }
    : { reason: failure.reason, status: failure.status }
}
