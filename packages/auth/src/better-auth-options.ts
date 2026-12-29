import type { BetterAuthOptions } from 'better-auth'
import { APIError } from 'better-auth/api'

import { isLoopback, type BetterAuthConfig } from './config'
import type { AuthDelivery } from './delivery'

/**
 * Inputs shared by the runtime Better Auth service and the explicit schema
 * initializer. The schema initializer must describe the same tables the
 * runtime expects, so both build their options here.
 */
export type BetterAuthOptionSources = Readonly<{
  /**
   * The request header in which the host itself writes the caller's address, never one a caller can
   * set. Named by a hosted deployment, it turns the attempt limits on and is their only key.
   */
  clientAddressHeader?: string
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
  /** Told of each session that ended: signed out, revoked, or read after it expired. */
  sessionEnded?: SessionEndedHook
  /** Ends the application's own sign-ins of an account whose password was reset. */
  passwordReset?: PasswordResetHook
}>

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

/** Lets the application drop what it ties to one session. It must not throw: the session is gone. */
export type SessionEndedHook = (sessionId: string) => Promise<void>

/**
 * Runs after a reset link set a new password and Better Auth ended its own sessions, with the
 * Better Auth user id. A failure fails the request, so the person is not told that every device is
 * signed out when one may not be; asking for a new link runs it again.
 */
export type PasswordResetHook = (account: Readonly<{ subject: string }>) => Promise<void>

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
  clientAddressHeader,
  config,
  database,
  delivery,
  passwordHasher,
  sessionEnded,
  passwordReset,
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

  // A loopback deployment has one caller, so its attempts are not limited.
  const limitedBy = isLoopback(new URL(config.baseUrl).hostname) ? undefined : clientAddressHeader

  return {
    ...(limitedBy
      ? {
          // Better Auth turns its limits on by NODE_ENV, which a Worker does not have at runtime.
          // Its own rules allow three sign-ins in ten seconds and three emails a minute.
          rateLimit: {
            enabled: true,
            // Every page reads the session, and people behind one address share a limit.
            // Every sign-up sends an email, also one with a taken address.
            customRules: {
              '/get-session': false as const,
              '/sign-up/email': { max: 5, window: 60 },
            },
          },
        }
      : {}),
    advanced: {
      ...(limitedBy ? { ipAddress: { ipAddressHeaders: [limitedBy] } } : {}),
      // Better Auth skips its origin and callback-URL checks when NODE_ENV is `test`. Pin
      // them on so the tests exercise the same checks production runs.
      disableOriginCheck: false,
      // Better Auth checks the schema once per database handle, and every request builds its own
      // handle, so the check would introspect the catalog on every auth request: two of the four
      // statements of a session read. The deploy step migrates the schema before traffic.
      //
      // `joins` reads a session and its user in one statement (a left join) instead of two: every
      // cookie request reads its durable session, so the second statement was paid on each one.
      database: { joins: true, validateSchema: false },
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.secureCookies,
      },
      useSecureCookies: config.secureCookies,
    },
    baseURL: config.baseUrl,
    database,
    ...(limitedBy || sessionEnded
      ? {
          databaseHooks: {
            session: {
              // The address is for the limits only; it is not kept on the session row.
              ...(limitedBy
                ? { create: { before: async () => ({ data: { ipAddress: '' } }) } }
                : {}),
              ...(sessionEnded
                ? { delete: { after: ({ id }: { id: string }) => sessionEnded(id) } }
                : {}),
            },
          },
        }
      : {}),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      // Better Auth answers a sign-up with a taken address as if it had made an account, so nobody
      // can learn from it who has one. The page then says to check the inbox: this is what arrives.
      onExistingUserSignUp: ({ user }: { user: { email: string } }) =>
        delivery.sendExistingAccountNotice({ email: user.email }),
      ...(passwordHasher
        ? { password: { hash: passwordHasher.hash, verify: passwordHasher.verify } }
        : {}),
      requireEmailVerification: config.emailVerificationRequired,
      revokeSessionsOnPasswordReset: true,
      ...(passwordReset
        ? {
            onPasswordReset: ({ user }: { user: { id: string } }) =>
              passwordReset({ subject: user.id }),
          }
        : {}),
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
      // Every session read here is durable (adea#321). A signed session-data cookie cache cannot be
      // used: it outlives the durable row a sign-out or revocation deletes, so a replayed cookie
      // keeps reading workspaces for its whole maxAge, and because Better Auth re-issues that cookie
      // on every read it would stamp the session token into responses that must carry no credential.
      // The routes that authorize workspace access already bypass a cache (refreshSession), so a
      // cache here bought neither the hot path nor the contract.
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
