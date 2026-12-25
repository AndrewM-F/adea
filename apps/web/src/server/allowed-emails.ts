import type { RuntimeEnvironment } from './effect/runtime-config'
import { runtimeEnvironment } from './effect/runtime-config'

/**
 * Optional account allowlist. When ADEA_ALLOWED_EMAILS is set to a
 * comma-separated list, only sessions for those email addresses may resolve a
 * workspace principal and guest (temporary) sessions are disabled. Unset or
 * empty restores the default open behavior.
 *
 * Applies to EVERY session kind, browser and desktop alike, and is checked at
 * RESOLVE time rather than only at issuance: a desktop session records the
 * provider email, so tightening this list stops already-issued device sessions
 * immediately. A session with no email on record is denied while the allowlist
 * is configured, so a record predating the email column cannot be a way past it.
 *
 * Read per call: on Workers the environment is request-scoped, and keeping the
 * read inside the functions makes dashboard edits take effect on the next
 * request without a redeploy.
 */
function rawAllowlist(environment: RuntimeEnvironment): string[] {
  return (environment.ADEA_ALLOWED_EMAILS ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
}

/** The allowlist for an explicit environment: the callers that hold a RuntimeConfig pass theirs. */
export function emailAllowlistConfiguredIn(environment: RuntimeEnvironment): boolean {
  return rawAllowlist(environment).length > 0
}

/** The allowlisted emails, normalized, or null when no allowlist is configured. */
export function allowedEmailsIn(environment: RuntimeEnvironment): readonly string[] | null {
  const emails = rawAllowlist(environment)
  return emails.length > 0 ? emails : null
}

export function isAllowedEmailIn(
  email: string | null | undefined,
  environment: RuntimeEnvironment
): boolean {
  if (!emailAllowlistConfiguredIn(environment)) return true
  if (!email) return false
  return rawAllowlist(environment).includes(email.trim().toLowerCase())
}

export function emailAllowlistConfigured(): boolean {
  return emailAllowlistConfiguredIn(runtimeEnvironment())
}

export function isAllowedEmail(email: string | null | undefined): boolean {
  return isAllowedEmailIn(email, runtimeEnvironment())
}
