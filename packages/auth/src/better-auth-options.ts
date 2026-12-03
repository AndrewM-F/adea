import type { BetterAuthOptions } from 'better-auth'
import { APIError } from 'better-auth/api'

import type { BetterAuthConfig } from './config'
import type { AuthDelivery } from './delivery'

/**
 * Inputs shared by the runtime Better Auth service and the explicit schema
 * initializer. The schema initializer must describe the same tables the
 * runtime expects, so both build their options here.
 */
export type BetterAuthOptionSources = Readonly<{
  /**
   * Takes back the application side of an account before Better Auth deletes its user, sessions
   * and credentials. Omitted, account deletion stays switched off and `/delete-user` answers 404.
   */
  accountDeletion?: AccountDeletionHook
  config: BetterAuthConfig
  database: NonNullable<BetterAuthOptions['database']>
  delivery: AuthDelivery
  /**
   * Hashes and checks account passwords somewhere other than the calling request. Omitted, Better
   * Auth hashes in process (scrypt, about 65 ms of CPU), which alone exceeds the 10 ms per-request
   * CPU limit of a Worker on Workers Free (adea#292). Any implementation must produce and accept
   * Better Auth's own `salt:key` scrypt format so existing hashes keep working.
   */
  passwordHasher?: PasswordHasher
}>

/** How long a session read may be served from the signed session-data cookie (adea#292). */
const SESSION_COOKIE_CACHE_SECONDS = 5 * 60

/** Better Auth's `emailAndPassword.password` pair. */
export type PasswordHasher = Readonly<{
  hash(password: string): Promise<string>
  verify(input: { hash: string; password: string }): Promise<boolean>
}>

/** Why the application refused to delete an account. Nothing has been changed. */
export type AccountDeletionRefusalNotice = Readonly<{ code: string; message: string }>

/**
 * Runs before Better Auth deletes the account, with the Better Auth user id (the `better-auth`
 * identity subject). It either finishes the application side and returns null, or refuses without
 * changing anything; a refusal stops the deletion with HTTP 409.
 */
export type AccountDeletionHook = (
  account: Readonly<{ subject: string }>
) => Promise<AccountDeletionRefusalNotice | null>

/**
 * The Better Auth options for the self-hosted service. Kept free of any
 * server-only import so the schema-initialization CLI can use the identical
 * options without the React Server export condition.
 *
 * Email/password and (optional) Google OAuth are enabled; email verification
 * and password reset delegate to the injected, provider-neutral delivery so no
 * transport is baked in. CSRF and origin checking stay enabled (Better Auth's
 * defaults are not disabled) and secure HTTP-only cookies are forced from
 * configuration.
 */
export function createBetterAuthOptions({
  accountDeletion,
  config,
  database,
  delivery,
  passwordHasher,
}: BetterAuthOptionSources): BetterAuthOptions {
  const sendVerificationEmail = async (data: {
    token: string
    url: string
    user: { email: string }
  }) => {
    await delivery.sendVerificationEmail({
      email: data.user.email,
      token: data.token,
      url: data.url,
    })
  }
  const sendResetPassword = async (data: {
    token: string
    url: string
    user: { email: string }
  }) => {
    await delivery.sendPasswordReset({
      email: data.user.email,
      token: data.token,
      url: data.url,
    })
  }

  return {
    advanced: {
      // Better Auth skips its origin and callback-URL checks when NODE_ENV is `test`. Pin
      // them on so the tests exercise the same checks production runs.
      disableOriginCheck: false,
      // Better Auth checks the schema once per database handle, and every request builds its own
      // handle, so the check would introspect the catalog on every auth request: two of the four
      // statements of a session read. The deploy step migrates the schema before traffic.
      database: { validateSchema: false },
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.secureCookies,
      },
      useSecureCookies: config.secureCookies,
    },
    baseURL: config.baseUrl,
    database,
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      ...(passwordHasher
        ? { password: { hash: passwordHasher.hash, verify: passwordHasher.verify } }
        : {}),
      requireEmailVerification: config.emailVerificationRequired,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword,
    },
    emailVerification: {
      autoSignInAfterVerification: true,
      // An unverified account that signs in with the right password gets a fresh link at once, so
      // the check-email view never waits on a manual send.
      sendOnSignIn: config.emailVerificationRequired,
      sendOnSignUp: config.emailVerificationRequired,
      sendVerificationEmail,
    },
    ...(config.google
      ? {
          socialProviders: {
            google: {
              clientId: config.google.clientId,
              clientSecret: config.google.clientSecret,
            },
          },
        }
      : {}),
    secret: config.secret,
    session: {
      expiresIn: config.sessionExpiresInSeconds,
      updateAge: config.sessionUpdateAgeSeconds,
      // A signed, short-lived copy of the session in a cookie answers most session reads without
      // the auth database (adea#292): that read cost every API request its own Postgres connection
      // and about 6 sequential round trips, and about a third of the request's CPU on Workers Free.
      // Signing out clears it at once on that browser; a session revoked elsewhere stays readable
      // here for at most `maxAge`. Anything that grants new standing (provisioning a principal,
      // issuing a desktop session) re-reads the durable row with `refreshSession` instead.
      cookieCache: { enabled: true, maxAge: SESSION_COOKIE_CACHE_SECONDS },
    },
    // Better Auth only understands HTTP(S) origins. The custom `adea://`
    // callback stays owned by the desktop broker and is validated separately.
    trustedOrigins: config.trustedOrigins.filter((origin) => origin.startsWith('http')),
    ...(accountDeletion
      ? {
          user: {
            deleteUser: {
              // The request path requires the account password on every delete (see
              // handleBetterAuthRequest), so a stolen or idle session alone cannot delete.
              enabled: true,
              beforeDelete: async (user: { id: string }) => {
                const refusal = await accountDeletion({ subject: user.id })
                if (refusal) throw new APIError('CONFLICT', refusal)
              },
            },
          },
        }
      : {}),
  }
}
