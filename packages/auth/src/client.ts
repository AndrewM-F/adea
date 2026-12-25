import { createAuthClient } from 'better-auth/client'

import {
  createAuthAdapter,
  type AuthAdapter,
  type AuthCredentials,
  type AuthRegistration,
} from './adapter'
import { createBetterAuthDriver } from './better-auth-driver'
import { AUTH_ERROR_CODES, AuthProviderError, providerError } from './errors'
import { normalizeProviderSession, type AuthResult, type ProviderSessionInput } from './session'

// The browser needs the failure-code mapper to explain a rejected sign-in,
// and the input normalizer so rejected input never gets submitted.
export { AUTH_ERROR_CODES, AuthProviderError, authErrorCode, type AuthErrorCode } from './errors'
export { normalizeEmail } from './normalize'

type AuthResponse<T> = Promise<{ data: T | null; error: unknown }>
type CredentialCallResult = Promise<{ data: unknown; error: unknown }>

export type VerificationEmailRequest = Readonly<{
  email: string
  callbackURL: string
}>

export type PasswordResetRequest = Readonly<{
  email: string
  /** Where the emailed link lands; Better Auth appends `?token=` or `?error=INVALID_TOKEN`. */
  redirectTo: string
}>

export type PasswordResetCompletion = Readonly<{
  newPassword: string
  token: string
}>

/** One browser or app signed in to the account, without anything that could be used to be it. */
export type AuthSignIn = Readonly<{
  id: string
  /** This browser's own session. */
  current: boolean
  userAgent?: string
  createdAt?: string
  lastActiveAt?: string
}>

export type AuthClientAdapter = AuthAdapter & {
  /** The session, or null when signed out. Throws when nobody could say, unlike `getSession`. */
  readSession(): Promise<AuthResult | null>
  /** Where the account is signed in, this browser first, then the most recently used. */
  listSignIns(): Promise<readonly AuthSignIn[]>
  resendVerificationEmail(input: VerificationEmailRequest): Promise<void>
  /** Asks for a reset link. It resolves the same way whether or not the address has an account. */
  requestPasswordReset(input: PasswordResetRequest): Promise<void>
  /** Sets a new password with the emailed token. The server revokes every existing session. */
  resetPassword(input: PasswordResetCompletion): Promise<void>
  /**
   * Deletes the signed-in account after checking its password. The server refuses with
   * `owns_workspaces` or `personal_workspace_shared` before changing anything, and with
   * `invalid_password` for a wrong password.
   */
  deleteAccount(input: AccountDeletionRequest): Promise<void>
}

export type AccountDeletionRequest = Readonly<{ password: string }>

type ListedSession = {
  id: string
  token: string
  userAgent?: string | null
  createdAt?: Date | string
  updatedAt?: Date | string
}

function isoTime(value: Date | string | undefined): string | undefined {
  const time = value === undefined ? Number.NaN : new Date(value).getTime()
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined
}

/** Names each field it passes on, so a session token or an address never leaves the adapter. */
function signIn(listed: ListedSession, currentId: string | undefined): AuthSignIn {
  const createdAt = isoTime(listed.createdAt)
  const lastActiveAt = isoTime(listed.updatedAt) ?? createdAt
  return {
    id: listed.id,
    current: listed.id === currentId,
    ...(listed.userAgent ? { userAgent: listed.userAgent } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(lastActiveAt ? { lastActiveAt } : {}),
  }
}

type CredentialPayload = {
  token?: unknown
  user?: { id?: string }
}

function readCredentialPayload(data: unknown): CredentialPayload {
  return data && typeof data === 'object' ? (data as CredentialPayload) : {}
}

/**
 * The subset of Better Auth's browser client this adapter uses.
 *
 * Pinned Better Auth 1.6.23's credential endpoints do not return a session:
 * `signIn.email` resolves to `{ data: { redirect, token, url, user }, error }`
 * and a verification-required `signUp.email` to `{ data: { token: null, user },
 * error }`. Only `getSession` resolves to `{ data: { session, user } }`. The
 * interface mirrors that split so the credential flows read the session the
 * call established instead of the credential payload. It is exported so tests
 * can supply the real response shapes without a network.
 */
export type BetterAuthBrowserClient = {
  getSession(options?: {
    query?: { disableCookieCache?: boolean; disableRefresh?: boolean }
  }): Promise<{ data: ProviderSessionInput | null; error: unknown }>
  listSessions(): AuthResponse<Array<ListedSession>>
  revokeSession(input: { token: string }): AuthResponse<unknown>
  sendVerificationEmail(input: { email: string; callbackURL?: string }): CredentialCallResult
  requestPasswordReset(input: { email: string; redirectTo?: string }): CredentialCallResult
  resetPassword(input: { newPassword: string; token?: string }): CredentialCallResult
  deleteUser(input: { password: string }): CredentialCallResult
  signIn: { email(credentials: AuthCredentials): CredentialCallResult }
  signUp: { email(registration: AuthRegistration): CredentialCallResult }
  signOut(): AuthResponse<unknown>
}

/** Runs a call whose only result is success; a provider error leaves as a sanitized code only. */
async function resultlessCall(request: () => CredentialCallResult): Promise<void> {
  try {
    const result = await request()
    if (result.error) throw providerError(result.error)
  } catch (error) {
    throw providerError(error)
  }
}

/**
 * The client talks to the app's same-origin `/api/auth/*` proxy, which serves
 * the self-hosted Better Auth handler. The implementation uses Better Auth.
 *
 * Pass a client to exercise the credential flows against Better Auth's real
 * response shapes; production callers use the default same-origin client.
 */
export function createAuthClientAdapter(
  // Without the default redirect plugin: it opens `callbackURL` as soon as a sign-in answers, before
  // the session is read, and drops the fragment (a pairing code) the caller navigates with.
  client: BetterAuthBrowserClient = createAuthClient({ disableDefaultFetchPlugins: true })
): AuthClientAdapter {
  // `signIn.email` / `signUp.email` return the credential payload, never a
  // session: `{ redirect, token, url, user }` on success and `{ token: null,
  // user }` for a verification-required signup. Returning the payload would
  // reach the shared normalizer without `session.id`/`expiresAt` and throw
  // "malformed session". Read the session the call established through
  // `getSession` — but only when the payload shows a session was issued.
  const credentialSession = async (
    call: () => CredentialCallResult
  ): Promise<{ data: ProviderSessionInput | null; error: unknown }> => {
    const result = await call()
    if (result.error) return { data: null, error: providerError(result.error) }
    const payload = readCredentialPayload(result.data)
    if (!payload.token) {
      // Verification-pending signup: the account was created but no session was
      // issued. Reading `getSession` here would return whatever account cookie
      // the browser already held — an unrelated, pre-existing session — so
      // surface the mailbox step instead.
      return { data: null, error: new AuthProviderError(AUTH_ERROR_CODES.emailNotVerified) }
    }
    const session = await client.getSession()
    if (session.error) return { data: null, error: session.error }
    if (!session.data) {
      return { data: null, error: new AuthProviderError(AUTH_ERROR_CODES.sessionNotFound) }
    }
    // Never hand back a session that does not belong to the account the
    // credential call just authenticated.
    const credentialSubject = payload.user?.id
    const sessionSubject = session.data.user?.id
    if (credentialSubject && sessionSubject && credentialSubject !== sessionSubject) {
      return { data: null, error: new AuthProviderError(AUTH_ERROR_CODES.sessionNotFound) }
    }
    return { data: session.data, error: null }
  }

  const adapter = createAuthAdapter(
    createBetterAuthDriver({
      getSession: (options) => client.getSession(options ? { query: options } : undefined),
      listSessions: () => client.listSessions(),
      revokeSession: ({ token }) => client.revokeSession({ token }),
      signInEmail: (credentials) => credentialSession(() => client.signIn.email(credentials)),
      signUpEmail: (registration) => credentialSession(() => client.signUp.email(registration)),
      signOut: () => client.signOut(),
    }),
    { provider: 'better-auth' }
  )

  return {
    ...adapter,
    readSession: async () => {
      const current = await client.getSession().catch((error: unknown) => {
        throw providerError(error)
      })
      if (current.error) throw providerError(current.error)
      try {
        return normalizeProviderSession(current.data, { provider: 'better-auth' })
      } catch {
        return null
      }
    },
    listSignIns: async () => {
      const [listed, current] = await Promise.all([client.listSessions(), client.getSession()])
      if (listed.error || !listed.data) throw providerError(listed.error)
      return listed.data
        .map((entry) => signIn(entry, current.data?.session?.id))
        .toSorted(
          (left, right) =>
            Number(right.current) - Number(left.current) ||
            (right.lastActiveAt ?? '').localeCompare(left.lastActiveAt ?? '')
        )
    },
    requestPasswordReset: (input) =>
      resultlessCall(() =>
        client.requestPasswordReset({ email: input.email, redirectTo: input.redirectTo })
      ),
    resetPassword: (input) =>
      resultlessCall(() =>
        client.resetPassword({ newPassword: input.newPassword, token: input.token })
      ),
    deleteAccount: (input) => resultlessCall(() => client.deleteUser({ password: input.password })),
    // Kept at the Better Auth client boundary: the provider-neutral credential adapter never needs
    // to know about verification email delivery, and this request carries no password or session.
    resendVerificationEmail: (input) =>
      resultlessCall(() =>
        client.sendVerificationEmail({ email: input.email, callbackURL: input.callbackURL })
      ),
  }
}
