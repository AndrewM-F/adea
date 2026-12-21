// Why the app signed out on its own. A restore forgets a saved sign-in only when ADEA refused it
// for good (packages/auth/src/desktop.ts); the person did not press Sign out, so a toast says why,
// with Sign in beside it.
import type { DesktopSessionClearReason } from '@adea-ai/auth/desktop'

const ENDED: Partial<Record<DesktopSessionClearReason, string>> = {
  revoked: 'Signed out: this sign-in was ended on another device or the website.',
  expired: 'Signed out: your sign-in expired.',
  local_expiry: 'Signed out: your sign-in expired.',
  unknown: 'Signed out: ADEA no longer has this sign-in. The account may have been removed.',
  superseded: 'Signed out: a newer sign-in replaced this one.',
}

const FALLBACK = 'Signed out: ADEA refused the saved sign-in.'

/** The toast's sentence for a sign-out the person did not ask for; undefined for Sign out itself. */
export function desktopSessionEndedMessage(reason: DesktopSessionClearReason): string | undefined {
  if (reason === 'signed_out' || reason === 'account_check') return undefined
  return ENDED[reason] ?? FALLBACK
}
