/** The installed app's sign-in callback. */
const DESKTOP_CALLBACK_URI = 'adea://auth/callback'
/**
 * The live development app's sign-in callback (`bun run desktop:live`). It has
 * its own scheme so a sign-in started there returns there, not to an installed
 * Adea that also registers `adea://`.
 */
const DESKTOP_DEV_CALLBACK_URI = 'adea-dev://auth/callback'
const DESKTOP_CALLBACK_URIS = [DESKTOP_CALLBACK_URI, DESKTOP_DEV_CALLBACK_URI] as const
export type DesktopCallbackUri = (typeof DESKTOP_CALLBACK_URIS)[number]

/** Whether `value` is exactly one of the desktop callback targets. */
export function isDesktopCallbackUri(value: unknown): value is DesktopCallbackUri {
  return (DESKTOP_CALLBACK_URIS as readonly unknown[]).includes(value)
}
const DEFAULT_AUTHORIZATION_TTL_MS = 5 * 60 * 1_000
const BASE64_URL = /^[A-Za-z0-9_-]+$/u
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const FORBIDDEN_CALLBACK_PARAMETERS = [
  'access_token',
  'id_token',
  'refresh_token',
  'session',
  'session_token',
] as const

export type DesktopAuthorizationAttempt = {
  codeChallenge: string
  codeVerifier: string
  expiresAt: number
  nonce: string
  redirectUri: DesktopCallbackUri
  state: string
  used: boolean
}

export type DesktopAuthorizationExchange = Readonly<{
  code: string
  codeVerifier: string
  nonce: string
  redirectUri: DesktopCallbackUri
}>

export interface DesktopAuthorizationAttemptVault {
  clear(): Promise<void>
  load(): Promise<DesktopAuthorizationAttempt | null>
  save(attempt: DesktopAuthorizationAttempt): Promise<void>
}

function encodeUrlSafe(bytes: Uint8Array) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

function randomUrlSafe(crypto: Crypto, size = 32) {
  return encodeUrlSafe(crypto.getRandomValues(new Uint8Array(size)))
}

function constantTimeEqual(left: string, right: string) {
  const length = Math.max(left.length, right.length)
  let difference = left.length ^ right.length
  for (let index = 0; index < length; index += 1) {
    difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0)
  }
  return difference === 0
}

function assertCloudOrigin(value: string) {
  const url = new URL(value)
  const loopback =
    url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Desktop auth origin must not contain credentials, a path, query, or fragment')
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('Desktop auth origin must use HTTPS')
  }
  return url.origin
}

export async function createDesktopAuthorizationAttempt({
  crypto = globalThis.crypto,
  now = Date.now(),
  redirectUri = DESKTOP_CALLBACK_URI,
  ttlMs = DEFAULT_AUTHORIZATION_TTL_MS,
}: {
  crypto?: Crypto
  now?: number
  /** The callback the app that starts the sign-in receives. */
  redirectUri?: DesktopCallbackUri
  ttlMs?: number
} = {}): Promise<DesktopAuthorizationAttempt> {
  if (!crypto?.subtle) throw new Error('Web Crypto is required for desktop authentication')
  if (!isDesktopCallbackUri(redirectUri)) throw new Error('Desktop callback is not trusted')
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > DEFAULT_AUTHORIZATION_TTL_MS) {
    throw new Error('Desktop authorization TTL is invalid')
  }

  const codeVerifier = randomUrlSafe(crypto, 48)
  const challenge = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier))
  return {
    codeChallenge: encodeUrlSafe(new Uint8Array(challenge)),
    codeVerifier,
    expiresAt: now + ttlMs,
    nonce: randomUrlSafe(crypto),
    redirectUri,
    state: randomUrlSafe(crypto),
    used: false,
  }
}

export function createDesktopAuthorizationUrl(
  cloudOrigin: string,
  attempt: DesktopAuthorizationAttempt
) {
  const url = new URL('/api/auth/desktop/authorize', assertCloudOrigin(cloudOrigin))
  url.searchParams.set('client', 'desktop')
  url.searchParams.set('code_challenge', attempt.codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('nonce', attempt.nonce)
  url.searchParams.set('redirect_uri', attempt.redirectUri)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('state', attempt.state)
  return url.toString()
}

/** A verified denial ends only the matching pending authorization, never a session. */
export class DesktopAuthorizationDeniedError extends Error {
  constructor() {
    super('Desktop authorization denied: early_access')
    this.name = 'DesktopAuthorizationDeniedError'
  }
}

export function consumeDesktopAuthorizationCallback(
  attempt: DesktopAuthorizationAttempt,
  rawCallbackUrl: string,
  now = Date.now()
): DesktopAuthorizationExchange {
  if (attempt.used) throw new Error('Desktop authorization was already consumed')
  if (attempt.expiresAt <= now) throw new Error('Desktop authorization expired')

  const callback = new URL(rawCallbackUrl)
  if (
    !isDesktopCallbackUri(attempt.redirectUri) ||
    `${callback.protocol}//${callback.host}${callback.pathname}` !== attempt.redirectUri
  ) {
    throw new Error('Desktop authorization callback is not trusted')
  }
  if (FORBIDDEN_CALLBACK_PARAMETERS.some((parameter) => callback.searchParams.has(parameter))) {
    throw new Error('Desktop authorization callback must not contain credentials')
  }
  const parameterNames = [...callback.searchParams.keys()]
  if (new Set(parameterNames).size !== parameterNames.length) {
    throw new Error('Desktop authorization callback contains duplicate parameters')
  }

  const denial = callback.searchParams.get('error') === 'early_access'
  if (callback.searchParams.has('error')) {
    if (
      !denial ||
      callback.username ||
      callback.password ||
      callback.hash ||
      parameterNames.length !== 3 ||
      !parameterNames.every((name) => ['error', 'nonce', 'state'].includes(name))
    ) {
      throw new Error('Desktop authorization denial is invalid')
    }
  }
  const code = callback.searchParams.get('code') ?? ''
  const nonce = callback.searchParams.get('nonce') ?? ''
  const state = callback.searchParams.get('state') ?? ''
  if (!denial && (code.length < 8 || code.length > 512))
    throw new Error('Desktop authorization code is invalid')
  if (!constantTimeEqual(attempt.state, state))
    throw new Error('Desktop authorization state mismatch')
  if (!constantTimeEqual(attempt.nonce, nonce))
    throw new Error('Desktop authorization nonce mismatch')

  attempt.used = true
  if (denial) throw new DesktopAuthorizationDeniedError()
  return { code, codeVerifier: attempt.codeVerifier, nonce, redirectUri: attempt.redirectUri }
}

export function createDesktopAuthorizationManager({
  createAttempt = createDesktopAuthorizationAttempt,
  vault,
}: {
  createAttempt?: () => Promise<DesktopAuthorizationAttempt>
  vault: DesktopAuthorizationAttemptVault
}) {
  // Keep a callback's load/consume/clear indivisible relative to a new attempt.
  // A denial for A must never clear B saved while A was awaiting the vault.
  let pending: Promise<unknown> = Promise.resolve()
  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation)
    pending = result.catch(() => undefined)
    return result
  }
  return {
    begin: () =>
      serialize(async () => {
        const attempt = await createAttempt()
        await vault.save(attempt)
        return attempt
      }),
    cancel: () => serialize(() => vault.clear()),
    consume: (rawCallbackUrl: string, now = Date.now()) =>
      serialize(async () => {
        const attempt = await vault.load()
        if (!attempt) throw new Error('Desktop authorization attempt is unavailable')
        try {
          const exchange = consumeDesktopAuthorizationCallback(attempt, rawCallbackUrl, now)
          await vault.clear()
          return exchange
        } catch (error) {
          if (error instanceof DesktopAuthorizationDeniedError) await vault.clear()
          throw error
        }
      }),
  }
}

export type DesktopSession = Readonly<{
  credential: string
  expiresAt: string
  sessionId: string
}>

export type DesktopSessionExchangeInput = DesktopAuthorizationExchange

/** Carries a refresh's retry key: a secret only the device knows, 43 base64url characters. */
export const DESKTOP_REFRESH_RETRY_HEADER = 'x-adea-refresh-retry-key'

/**
 * Why Adea refused a desktop session, as its 401 answer says (`reason`). Each but
 * `untrusted_origin` is definitive: that credential can never work again, so the device signs out
 * and says why. An untrusted origin is the server's configuration, not the session's state.
 * - `invalid`: the request did not carry a well-formed session;
 * - `untrusted_origin`: the request came from an origin the desktop lane does not trust;
 * - `unknown`: no such session (the account was deleted, or the session never existed);
 * - `revoked`: signed out (on this device, another one, or the website);
 * - `expired`: the session reached its end;
 * - `superseded`: a newer credential replaced this one, and the refresh that made it is too old to
 *   answer again.
 */
export const DESKTOP_SESSION_REFUSALS = [
  'invalid',
  'untrusted_origin',
  'unknown',
  'revoked',
  'expired',
  'superseded',
] as const
export type DesktopSessionRefusal = (typeof DESKTOP_SESSION_REFUSALS)[number]

export function isDesktopSessionRefusal(value: unknown): value is DesktopSessionRefusal {
  return (DESKTOP_SESSION_REFUSALS as readonly unknown[]).includes(value)
}

/** A refusal that ends the sign-in. `untrusted_origin` says nothing about the session itself. */
export function endsDesktopSession(reason: DesktopSessionRefusal | 'refused'): boolean {
  return reason !== 'untrusted_origin'
}

/**
 * Why this device forgot its saved sign-in. Written to the shell log with every clear, so an
 * unexpected sign-out can be traced afterwards.
 * - a server refusal (`DesktopSessionRefusal`), or `refused` from a server too old to say why;
 * - `signed_out`: the person pressed Sign out;
 * - `stored_invalid`: the saved value was unreadable;
 * - `local_expiry`: the saved session's end date passed;
 * - `account_check`: Settings › Delete account found the session gone.
 */
export type DesktopSessionClearReason =
  | DesktopSessionRefusal
  | 'refused'
  | 'signed_out'
  | 'stored_invalid'
  | 'local_expiry'
  | 'account_check'

export const DESKTOP_SESSION_CLEAR_REASONS: readonly DesktopSessionClearReason[] = [
  ...DESKTOP_SESSION_REFUSALS,
  'refused',
  'signed_out',
  'stored_invalid',
  'local_expiry',
  'account_check',
]

/**
 * Adea refused the session for good (its 401 named a definitive reason). The only refresh failure
 * that signs the device out; every other failure keeps the session and tries again later.
 */
export class DesktopSessionRefusalError extends Error {
  constructor(readonly reason: DesktopSessionRefusal | 'refused') {
    super(`Desktop session was refused (${reason})`)
    this.name = 'DesktopSessionRefusalError'
  }
}

/**
 * The refusal a 401 body names: its `reason`, or `refused` for the exact answer of a server too old
 * to give one. Anything else (a proxy's or an access gateway's 401 page) is not a refusal.
 */
export function desktopSessionRefusalFromBody(
  body: unknown
): DesktopSessionRefusal | 'refused' | undefined {
  if (!body || typeof body !== 'object') return undefined
  const { error, reason } = body as { error?: unknown; reason?: unknown }
  if (isDesktopSessionRefusal(reason)) return reason
  return error === 'Desktop session is unavailable' ? 'refused' : undefined
}

export interface DesktopSessionVault {
  /** Forgets the saved session; `reason` goes to the shell log. */
  clear(reason?: DesktopSessionClearReason): Promise<void>
  load(): Promise<DesktopSession | null>
  save(session: DesktopSession): Promise<void>
}

export interface DesktopSessionBroker {
  exchange(input: DesktopSessionExchangeInput): Promise<DesktopSession>
  logout(session: DesktopSession): Promise<void>
  /** `refused`: Adea has just refused this credential, so an earlier answer is not reused. */
  refresh(session: DesktopSession, refused?: boolean): Promise<DesktopSession>
  revoke(session: DesktopSession): Promise<void>
}

function parseDesktopSession(value: unknown): DesktopSession {
  const session = decodeDesktopSession(value)
  if (!session) throw new Error('Desktop session response is invalid')
  return session
}

/**
 * Adea answered, but not about the session: a server failure, a timeout or rate limiting. Like a
 * network failure it says nothing about whether the stored session is still good, so a restore
 * keeps the session and reports offline rather than signing the device out.
 */
export class DesktopSessionUnavailableError extends Error {
  constructor(readonly status: number) {
    super('Desktop session service is unavailable')
    this.name = 'DesktopSessionUnavailableError'
  }
}

export function createDesktopHttpSessionBroker({
  cloudOrigin,
  fetch = globalThis.fetch,
  exchangeTimeoutMs = 30_000,
  retryKey,
}: {
  cloudOrigin: string
  fetch?: typeof globalThis.fetch
  /** How long finishing a sign-in waits for Adea before it counts as unreachable. */
  exchangeTimeoutMs?: number
  /** This device's secret for refreshing `session`, so a lost answer can be asked for again. */
  retryKey?: (session: DesktopSession) => string | undefined
}): DesktopSessionBroker {
  const origin = assertCloudOrigin(cloudOrigin)

  async function request(path: string, init: RequestInit) {
    const response = await fetch(new URL(path, origin), {
      ...init,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    })
    if (response.status >= 500 || response.status === 408 || response.status === 429)
      throw new DesktopSessionUnavailableError(response.status)
    if (!response.ok) throw new Error('Desktop session request failed')
    return response
  }

  // A session request fails for good only on a 401 that names a refusal. Any other answer (a
  // gateway's page, a 403 or 404 from a proxy, a body that is not a session) leaves it unchecked.
  async function authenticatedRequest(path: string, session: DesktopSession, key?: string) {
    const response = await fetch(new URL(path, origin), {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      headers: {
        authorization: `Desktop ${session.credential}`,
        'x-adea-desktop-session': session.sessionId,
        ...(key ? { [DESKTOP_REFRESH_RETRY_HEADER]: key } : {}),
      },
      method: 'POST',
    })
    if (response.status === 401) {
      const refusal = desktopSessionRefusalFromBody(await response.json().catch(() => null))
      if (refusal) throw new DesktopSessionRefusalError(refusal)
    }
    if (!response.ok) throw new DesktopSessionUnavailableError(response.status)
    if (response.status === 204) return null
    const body = await response.json().catch(() => null)
    if (!decodeDesktopSession(body)) throw new DesktopSessionUnavailableError(response.status)
    return parseDesktopSession(body)
  }

  return {
    async exchange(input) {
      const deadline = new AbortController()
      const timer = setTimeout(() => deadline.abort(), exchangeTimeoutMs)
      try {
        const response = await request('/api/auth/desktop/exchange', {
          body: JSON.stringify(input),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
          signal: deadline.signal,
        })
        return parseDesktopSession(await response.json())
      } catch (error) {
        // The same error as a server that cannot be reached at all.
        if (deadline.signal.aborted)
          throw new TypeError('Desktop session exchange timed out', { cause: error })
        throw error
      } finally {
        clearTimeout(timer)
      }
    },
    async logout(session) {
      await authenticatedRequest('/api/auth/desktop/logout', session)
    },
    async refresh(session) {
      const refreshed = await authenticatedRequest(
        '/api/auth/desktop/refresh',
        session,
        retryKey?.(session)
      )
      if (!refreshed) throw new DesktopSessionUnavailableError(204)
      return refreshed
    },
    async revoke(session) {
      await authenticatedRequest('/api/auth/desktop/revoke', session)
    },
  }
}

export type DesktopSessionState =
  | Readonly<{ session: DesktopSession; status: 'authenticated' }>
  /**
   * The saved sign-in could not be checked: Adea did not answer (`network_unavailable`), or the
   * credential store did not answer in time (`vault_unavailable`). Either way it is kept.
   */
  | Readonly<{ reason: 'network_unavailable' | 'vault_unavailable'; status: 'offline' }>
  /**
   * Signed out. `ended` says why when this restore forgot a saved sign-in: the window tells the
   * person, since they did not press Sign out.
   */
  | Readonly<{ ended?: DesktopSessionClearReason; status: 'unauthenticated' }>

/** Settles with `work`, or resolves once `timeoutMs` passed without an answer. */
async function waitAtMost(work: Promise<void>, timeoutMs: number): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timeout)
  }
}

export function createDesktopSessionManager({
  broker,
  vault,
  vaultLoadTimeoutMs = 1_500,
  logoutTimeoutMs = 5_000,
}: {
  broker: DesktopSessionBroker
  vault: DesktopSessionVault
  vaultLoadTimeoutMs?: number
  /** How long a sign-out waits for the cloud. The request itself is not cancelled. */
  logoutTimeoutMs?: number
}) {
  if (!Number.isFinite(vaultLoadTimeoutMs) || vaultLoadTimeoutMs <= 0) {
    throw new Error('Desktop session vault timeout is invalid')
  }
  let pending: Promise<void> = Promise.resolve()
  const vaultLoadTimedOut = Symbol('vault-load-timed-out')

  async function loadVaultForStartup() {
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        vault.load(),
        new Promise<typeof vaultLoadTimedOut>((resolve) => {
          timeout = setTimeout(() => resolve(vaultLoadTimedOut), vaultLoadTimeoutMs)
        }),
      ])
    } finally {
      if (timeout) clearTimeout(timeout)
    }
  }

  /** Forgets the saved sign-in during a restore, saying why. */
  async function forget(ended: DesktopSessionClearReason) {
    await vault.clear(ended).catch(() => undefined)
    return { ended, status: 'unauthenticated' as const }
  }

  async function refreshSaved(
    stored: DesktopSession,
    refused = false
  ): Promise<DesktopSessionState> {
    try {
      const session = await broker.refresh(stored, refused)
      await persistSession(session)
      return { session, status: 'authenticated' as const }
    } catch (error) {
      // Only Adea's own definitive refusal signs out. A timeout, a 5xx (a Worker over its CPU
      // limit), a proxy's page or any other surprise keeps the session for the next try.
      if (error instanceof DesktopSessionRefusalError && endsDesktopSession(error.reason))
        return forget(error.reason)
      return { reason: 'network_unavailable' as const, status: 'offline' as const }
    }
  }

  async function persistSession(session: DesktopSession) {
    await vault.save(session).catch(() => undefined)
  }

  function serialize<T>(operation: () => Promise<T>) {
    const result = pending.then(operation, operation)
    pending = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  return {
    completeSignIn(input: DesktopSessionExchangeInput): Promise<DesktopSessionState> {
      return serialize(async () => {
        const session = await broker.exchange(input)
        await persistSession(session)
        return { session, status: 'authenticated' as const }
      })
    },
    restore(): Promise<DesktopSessionState> {
      return serialize(async () => {
        let value: unknown
        try {
          value = await loadVaultForStartup()
        } catch {
          // The credential store did not answer: that says nothing about the sign-in. Keep it.
          return { reason: 'vault_unavailable' as const, status: 'offline' as const }
        }
        // A slow credential store says nothing about the sign-in: keep it and try again later,
        // rather than opening signed out (a relaunch while the shell is still busy booting).
        if (value === vaultLoadTimedOut)
          return { reason: 'vault_unavailable' as const, status: 'offline' as const }
        if (!value) return { status: 'unauthenticated' as const }
        const stored = decodeDesktopSession(value)
        if (!stored) return forget('stored_invalid')
        if (Date.parse(stored.expiresAt) <= Date.now()) return forget('local_expiry')
        return refreshSaved(stored)
      })
    },
    /**
     * Checks a sign-in while the app is open, after Adea refused one of its requests. A credential
     * the vault has since replaced (another window refreshed it, or signed in again) is the answer
     * as it is; the refused one is refreshed, and forgotten only when Adea refuses that for good.
     * An empty vault with a refused credential is a sign-in that has already ended.
     */
    recheck(refused: DesktopSession): Promise<DesktopSessionState> {
      return serialize(async () => {
        let value: unknown
        try {
          value = await loadVaultForStartup()
        } catch {
          return { reason: 'vault_unavailable' as const, status: 'offline' as const }
        }
        if (value === vaultLoadTimedOut)
          return { reason: 'vault_unavailable' as const, status: 'offline' as const }
        const stored = decodeDesktopSession(value)
        if (!stored) return { ended: 'refused' as const, status: 'unauthenticated' as const }
        if (stored.sessionId !== refused.sessionId || stored.credential !== refused.credential)
          return { session: stored, status: 'authenticated' as const }
        return refreshSaved(stored, true)
      })
    },
    revoke(): Promise<void> {
      return serialize(async () => {
        const stored = await vault.load()
        try {
          if (stored) await broker.revoke(stored)
        } finally {
          await vault.clear('signed_out')
        }
      })
    },
    /**
     * Forgets a session the cloud no longer resolves, but only while the vault still holds that
     * session: a check that started for one account never clears another that signed in since.
     * No logout request is sent, because the session is already gone. Resolves whether it cleared.
     */
    forgetEndedSession(sessionId: string): Promise<boolean> {
      return serialize(async () => {
        const stored = await vault.load()
        if (stored?.sessionId !== sessionId) return false
        await vault.clear('account_check')
        return true
      })
    },
    /**
     * Forgets the sign-in on this computer first, then tells the cloud. A connection that never
     * answers must not keep the account here: closing the app during the wait would leave it
     * signed in, and the wait would hold up the next sign-in. `current` is the session the window
     * holds, ended with the cloud when the vault cannot say what it saved.
     */
    signOut(current?: DesktopSession): Promise<void> {
      return serialize(async () => {
        let stored: DesktopSession | null = current ?? null
        try {
          stored = await vault.load()
        } finally {
          try {
            await vault.clear('signed_out')
          } finally {
            if (stored) await waitAtMost(broker.logout(stored), logoutTimeoutMs)
          }
        }
      })
    },
  }
}

/**
 * Validated codecs for the three operating-system credential-store entries
 * (docs/specs/desktop-auth.md, "Vault entries"). The shell's keychain adapter
 * and any client vault wrapper share these so a value is validated identically
 * on read and on write: a malformed entry is absent for reads and refused for
 * saves. The session id keeps the runtime UUID rule (`SESSION_ID`), not the
 * looser prose in the spec table.
 */
const TEMPORARY_WORKSPACE_CREDENTIAL = /^adea_tmp_[A-Za-z0-9_-]{43}$/u

function isBoundedBase64Url(value: unknown, min: number, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.length >= min &&
    value.length <= max &&
    BASE64_URL.test(value)
  )
}

/** Returns the validated pending attempt, or `null` when the stored value is absent/malformed. */
export function decodeDesktopAuthorizationAttempt(
  value: unknown
): DesktopAuthorizationAttempt | null {
  if (!value || typeof value !== 'object') return null
  const candidate = value as Partial<DesktopAuthorizationAttempt>
  if (!isBoundedBase64Url(candidate.codeChallenge, 43, 128)) return null
  if (!isBoundedBase64Url(candidate.codeVerifier, 43, 128)) return null
  if (!isBoundedBase64Url(candidate.nonce, 16, 512)) return null
  if (!isBoundedBase64Url(candidate.state, 16, 512)) return null
  if (!isDesktopCallbackUri(candidate.redirectUri)) return null
  if (
    typeof candidate.expiresAt !== 'number' ||
    !Number.isFinite(candidate.expiresAt) ||
    candidate.expiresAt <= 0
  )
    return null
  if (candidate.used !== false) return null
  return {
    codeChallenge: candidate.codeChallenge,
    codeVerifier: candidate.codeVerifier,
    expiresAt: candidate.expiresAt,
    nonce: candidate.nonce,
    redirectUri: candidate.redirectUri,
    state: candidate.state,
    used: false,
  }
}

/** Validation on write: refuses to serialize a malformed attempt. */
export function encodeDesktopAuthorizationAttempt(value: unknown): string {
  const attempt = decodeDesktopAuthorizationAttempt(value)
  if (!attempt) throw new Error('Desktop authorization attempt is invalid')
  return JSON.stringify(attempt)
}

/** Returns the validated session, or `null` when the stored value is absent/malformed. */
export function decodeDesktopSession(value: unknown): DesktopSession | null {
  if (!value || typeof value !== 'object') return null
  const candidate = value as Partial<DesktopSession>
  const expiresAt =
    typeof candidate.expiresAt === 'string' ? new Date(candidate.expiresAt) : undefined
  if (
    typeof candidate.credential !== 'string' ||
    candidate.credential.length < 32 ||
    candidate.credential.length > 512 ||
    !BASE64_URL.test(candidate.credential)
  )
    return null
  if (typeof candidate.sessionId !== 'string' || !SESSION_ID.test(candidate.sessionId)) return null
  if (!expiresAt || Number.isNaN(expiresAt.valueOf())) return null
  return Object.freeze({
    credential: candidate.credential,
    expiresAt: expiresAt.toISOString(),
    sessionId: candidate.sessionId,
  })
}

/** Validation on write: refuses to serialize a malformed session. */
export function encodeDesktopSession(value: unknown): string {
  const session = decodeDesktopSession(value)
  if (!session) throw new Error('Desktop session is invalid')
  return JSON.stringify(session)
}

/** Returns the validated guest credential, or `null` when the stored value is absent/malformed. */
export function decodeTemporaryWorkspaceCredential(value: unknown): string | null {
  return typeof value === 'string' && TEMPORARY_WORKSPACE_CREDENTIAL.test(value) ? value : null
}

/** Validation on write: refuses to serialize a malformed guest credential. */
export function encodeTemporaryWorkspaceCredential(value: unknown): string {
  const credential = decodeTemporaryWorkspaceCredential(value)
  if (!credential) throw new Error('Temporary workspace credential is invalid')
  return credential
}

export { DESKTOP_CALLBACK_URI, DESKTOP_CALLBACK_URIS, DESKTOP_DEV_CALLBACK_URI }
