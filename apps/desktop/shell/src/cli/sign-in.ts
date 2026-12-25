// Sign-in without a desktop: the same PKCE handoff the desktop app uses
// (docs/specs/desktop-auth.md), finished by pasting the return link instead of the OS handing an
// `adea://` URL to the app.
//
// The CLI makes the attempt (state, nonce, S256 verifier) and prints the authorize URL. The person
// opens it in any browser, signs in, and the completion page shows the `adea://auth/callback` link
// with the one-time code. Pasted back here, the link is checked against the attempt exactly as the
// desktop checks it, and the code is exchanged with the verifier only this process holds, so a
// copied link is useless anywhere else. The desktop session is kept in the CLI's secret store.
import {
  consumeDesktopAuthorizationCallback,
  createDesktopAuthorizationAttempt,
  createDesktopAuthorizationUrl,
  createDesktopHttpSessionBroker,
  decodeDesktopSession,
  DesktopSessionUnavailableError,
  encodeDesktopSession,
  type DesktopAuthorizationAttempt,
  type DesktopSession,
  type DesktopSessionBroker,
} from '@adea-ai/auth/desktop'

import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import type { VaultKeyStore } from '../dev-runtime/vault'
import { writeFileDurably } from '../durable-file'
import { deriveRefreshRetryKey, loadPiDeviceSeed } from '../pi-device/identity'
import { uncachedSecretStore } from './secret-store'

/** The origin the cloud's desktop lane trusts; the CLI presents it exactly as the desktop shell does. */
export const CLI_SHELL_ORIGIN = 'http://127.0.0.1:4789'

const CLI_SECRET_SERVICE = 'com.adea.cli'
const CLI_SESSION_ACCOUNT = 'desktop-user-session'

function loadCliSession(store: VaultKeyStore): DesktopSession | undefined {
  const raw = store.get(CLI_SECRET_SERVICE, CLI_SESSION_ACCOUNT)
  if (!raw) return undefined
  try {
    return decodeDesktopSession(JSON.parse(raw.toString('utf8'))) ?? undefined
  } catch {
    return undefined
  }
}

/** The stored session while it is unexpired; an expired one reads as signed out. */
export function liveCliSession(
  store: VaultKeyStore,
  now: number = Date.now()
): DesktopSession | undefined {
  const session = loadCliSession(store)
  return session && Date.parse(session.expiresAt) > now ? session : undefined
}

export function saveCliSession(store: VaultKeyStore, session: DesktopSession): void {
  const encoded = Buffer.from(encodeDesktopSession(session))
  store.set(CLI_SECRET_SERVICE, CLI_SESSION_ACCOUNT, encoded)
  if (!store.get(CLI_SECRET_SERVICE, CLI_SESSION_ACCOUNT)?.equals(encoded))
    throw new Error('the secret store did not keep the session')
}

function clearCliSession(store: VaultKeyStore): void {
  store.delete(CLI_SECRET_SERVICE, CLI_SESSION_ACCOUNT)
}

/**
 * The desktop session broker, presenting the desktop lane's headers. A browser adds `Origin`
 * itself; a terminal process has to say it.
 */
export function createCliSessionBroker(
  cloudOrigin: string,
  fetchImpl: typeof fetch = fetch,
  /** Holds this machine's seed: with it, a refresh whose answer was lost can be asked for again. */
  store?: VaultKeyStore
): DesktopSessionBroker {
  const withDesktopLane = ((input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    headers.set('origin', CLI_SHELL_ORIGIN)
    headers.set('x-adea-client', 'desktop')
    return fetchImpl(input, { ...init, headers })
  }) as typeof fetch
  return createDesktopHttpSessionBroker({
    cloudOrigin,
    fetch: withDesktopLane,
    retryKey: (session) => {
      try {
        return store && deriveRefreshRetryKey(loadPiDeviceSeed(store), session)
      } catch {
        // Refreshed without one: only a lost answer needs it.
        return undefined
      }
    },
  })
}

export type CliSignIn = Readonly<{
  attempt: DesktopAuthorizationAttempt
  authorizeUrl: string
  /** Checks the pasted return link against the attempt, exchanges it and keeps the session. */
  complete(pastedLink: string): Promise<DesktopSession>
}>

export async function beginCliSignIn(
  input: Readonly<{
    cloudOrigin: string
    store: VaultKeyStore
    broker?: DesktopSessionBroker
    now?: () => number
  }>
): Promise<CliSignIn> {
  return resumeCliSignIn(await createDesktopAuthorizationAttempt(), input)
}

/** The sign-in for an attempt made earlier (`adea login --begin`, then `--finish`). */
export function resumeCliSignIn(
  attempt: DesktopAuthorizationAttempt,
  input: Readonly<{
    cloudOrigin: string
    store: VaultKeyStore
    broker?: DesktopSessionBroker
    now?: () => number
  }>
): CliSignIn {
  const broker = input.broker ?? createCliSessionBroker(input.cloudOrigin)
  return {
    attempt,
    authorizeUrl: createDesktopAuthorizationUrl(input.cloudOrigin, attempt),
    async complete(pastedLink) {
      const exchange = consumeDesktopAuthorizationCallback(
        attempt,
        pastedLink.trim(),
        input.now?.() ?? Date.now()
      )
      const session = await broker.exchange(exchange)
      saveCliSession(input.store, session)
      return session
    },
  }
}

/** Ends the session with the cloud, then forgets it here whatever the cloud answered. */
export async function signOutCli(
  input: Readonly<{ cloudOrigin: string; store: VaultKeyStore; broker?: DesktopSessionBroker }>
): Promise<'signed_out' | 'not_signed_in'> {
  const session = loadCliSession(input.store)
  if (!session) return 'not_signed_in'
  try {
    await (input.broker ?? createCliSessionBroker(input.cloudOrigin)).logout(session)
  } catch {
    // The local copy goes regardless; an unreachable cloud expires the session on its own.
  }
  clearCliSession(input.store)
  return 'signed_out'
}

/**
 * Whether the store no longer holds this sign-in, because `adea logout` or another `adea login` ran
 * since. A store that cannot say keeps it.
 */
export function cliSignInReplaced(store: VaultKeyStore, session: DesktopSession): boolean {
  try {
    if (!store.get(CLI_SECRET_SERVICE, CLI_SESSION_ACCOUNT)) return true
  } catch {
    return false
  }
  const stored = loadCliSession(store)
  return stored !== undefined && stored.sessionId !== session.sessionId
}

/**
 * Refreshes the stored session, which also rotates it. A network failure or a failing cloud keeps
 * the current session; a refusal keeps it too until it expires, so a cloud hiccup never signs the
 * host out. `replaced`: the operator signed out or in again while the cloud answered, which stands.
 */
export async function refreshCliSession(
  input: Readonly<{
    cloudOrigin: string
    store: VaultKeyStore
    broker?: DesktopSessionBroker
    /** The session to refresh when it is not (yet) the stored one: see CliSessionNotSavedError. */
    session?: DesktopSession
  }>
): Promise<'refreshed' | 'offline' | 'refused' | 'signed_out' | 'replaced'> {
  const session = input.session ?? loadCliSession(input.store)
  if (!session) return 'signed_out'
  let next: DesktopSession
  try {
    next = await (input.broker ?? createCliSessionBroker(input.cloudOrigin)).refresh(session)
  } catch (error) {
    // Any other answer that is not about the session (a 5xx, a proxy's page) is an outage too.
    const outage = error instanceof DesktopSessionUnavailableError && error.status !== 401
    return error instanceof TypeError || outage ? 'offline' : 'refused'
  }
  if (cliSignInReplaced(uncachedSecretStore(input.store), session)) return 'replaced'
  try {
    saveCliSession(input.store, next)
  } catch (error) {
    // The cloud has already rotated the credential, so the stored session is dead: the caller
    // keeps the new one rather than losing the sign-in.
    throw new CliSessionNotSavedError(next, error)
  }
  return 'refreshed'
}

/** A refresh the cloud accepted whose rotated session the secret store did not keep. */
export class CliSessionNotSavedError extends Error {
  readonly session: DesktopSession

  constructor(session: DesktopSession, cause: unknown) {
    super(`the secret store did not keep the refreshed session (${(cause as Error)?.message})`)
    this.name = 'CliSessionNotSavedError'
    this.session = session
  }
}

/**
 * `adea login --begin` keeps its attempt here (owner-only) so `adea login --finish` can complete it
 * from another process: how Adea on another computer signs this one in over SSH, where no process
 * stays to read the pasted link. The attempt expires as it would in memory (five minutes), and
 * `--finish` removes it before exchanging, so it is used once.
 */
function signInAttemptPath(dataDir: string): string {
  return join(dataDir, 'cli', 'sign-in-attempt.json')
}

export function saveSignInAttempt(dataDir: string, attempt: DesktopAuthorizationAttempt): void {
  writeFileDurably(signInAttemptPath(dataDir), JSON.stringify(attempt), {
    mode: 0o600,
  })
}

/** The attempt `--begin` kept, removed as it is read; undefined when none is kept or it is bad. */
export function takeSignInAttempt(dataDir: string): DesktopAuthorizationAttempt | undefined {
  const path = signInAttemptPath(dataDir)
  if (!existsSync(path)) return undefined
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    raw = undefined
  } finally {
    rmSync(path, { force: true })
  }
  if (typeof raw !== 'object' || raw === null) return undefined
  const attempt = raw as Record<string, unknown>
  const strings = ['codeChallenge', 'codeVerifier', 'nonce', 'redirectUri', 'state'] as const
  if (strings.some((key) => typeof attempt[key] !== 'string')) return undefined
  if (typeof attempt.expiresAt !== 'number' || attempt.used !== false) return undefined
  return attempt as unknown as DesktopAuthorizationAttempt
}
