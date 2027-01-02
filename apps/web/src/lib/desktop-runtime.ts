// Desktop runtime wiring for the single web UI. The shell injects the bridge
// and serves this client from loopback; everything below uses only
// browser-safe modules and the shell's command surface. The web lane never
// calls `desktopRuntime()`, so no session machinery is constructed there.
import { createApiClient, type AgentHqApiClient } from '@adea-ai/api-client'
import { AccountDirectoryApiClient } from '@adea-ai/api-client/account-directory'
import {
  createDesktopAuthorizationAttempt,
  createDesktopAuthorizationManager,
  createDesktopAuthorizationUrl,
  createDesktopHttpSessionBroker,
  createDesktopSessionManager,
  DESKTOP_CALLBACK_URI,
  isDesktopCallbackUri,
  type DesktopAuthorizationAttempt,
  type DesktopAuthorizationExchange,
  type DesktopSession,
  type DesktopSessionVault,
} from '@adea-ai/auth/desktop'

import { invoke } from './desktop-bridge'
import { createLiveDesktopSession, type LiveDesktopSessionEvents } from './desktop-live-session'
import { withShellSessionRefresh } from './desktop-session-refresh'
import { untrack } from 'solid-js'

/**
 * The desktop shell's cloud origin. Injected by
 * `apps/web/vite.desktop.config.ts` from `ADEA_DESKTOP_CLOUD_ORIGIN`, which
 * `apps/desktop/scripts/client.ts` fills from the canonical
 * `apps/desktop/scripts/cloud-config.ts` value. Used only for the authorize
 * URL the system browser opens; the in-app client reaches the same origin
 * through the shell's loopback `/api` proxy instead, so the webview never
 * issues a cross-origin API call.
 */
declare const __ADEA_DESKTOP_CLOUD_ORIGIN__: string

function desktopCloudOrigin(value = __ADEA_DESKTOP_CLOUD_ORIGIN__): string {
  if (typeof value !== 'string' || !value) {
    throw new Error('Desktop cloud origin is unavailable in this build')
  }
  return value
}

/**
 * The sign-in callback of the app hosting this page. The shell names it
 * (`window.__ADEA_DESKTOP_AUTH_CALLBACK__`): the live development app uses
 * `adea-dev://`, so its sign-in never lands in an installed Adea.
 */
export function desktopAuthCallbackUri(
  value = (globalThis as { __ADEA_DESKTOP_AUTH_CALLBACK__?: unknown })
    .__ADEA_DESKTOP_AUTH_CALLBACK__
) {
  return isDesktopCallbackUri(value) ? value : DESKTOP_CALLBACK_URI
}

export type DesktopRuntime = Readonly<{
  beginAuthorization(): Promise<DesktopAuthorizationAttempt>
  cancelAuthorization(): Promise<void>
  consumeAuthorization(rawCallbackUrl: string): Promise<DesktopAuthorizationExchange>
  authorizationUrl(attempt: DesktopAuthorizationAttempt): string
  /** The hosted delete-account page, opened in the system browser (adea-ai/adea#1561). */
  deleteAccountUrl(): string
  /** A shareable prompt link (adea#398) on the cloud origin; the payload rides in the fragment. */
  promptLinkUrl(payload: string): string
  /** The cloud web origin a guest link (adea#409) opens on. */
  guestLinkOrigin(): string
  createClient(session?: DesktopSession, temporaryCredential?: string): AgentHqApiClient
  /**
   * The account-scoped directory client the account-wide directory and inbox
   * surface reads through (M11.03). The session is an ACCESSOR: the mounted
   * surface captures this one instance for its whole lifetime (its query
   * closures close over it), so the client re-resolves the credential from
   * the live session on every request instead of being rebuilt per session —
   * a rotation or sign-out in the same workspace is honoured by refresh,
   * polling, and pagination without a remount.
   */
  createAccountDirectoryClient(
    session?: () => DesktopSession | undefined,
    temporaryCredential?: string
  ): AccountDirectoryApiClient
  sessionManager: ReturnType<typeof createDesktopSessionManager>
  /** The newest credential of `session`'s sign-in, for what is not sent through a client. */
  liveSession(session: DesktopSession): DesktopSession
  /** Hears when Adea ends the open sign-in, or this computer signs in again elsewhere. */
  onSessionChange(events: LiveDesktopSessionEvents): () => void
  temporaryVault: Readonly<{
    clear(): Promise<void>
    load(): Promise<string | null>
    save(credential: string): Promise<void>
  }>
  getUserVersion(): Promise<string>
}>

let runtime: DesktopRuntime | undefined

type LiveSession = ReturnType<typeof createLiveDesktopSession>

function createClient(live: LiveSession, session?: DesktopSession, temporaryCredential?: string) {
  return createApiClient({
    // Same-origin through the shell's cloud proxy (apps/desktop/shell/src/cloud-proxy.ts).
    baseUrl: '/api',
    client: 'desktop' as const,
    getDesktopSession: session
      ? () => ({ credential: live.current(session).credential, sessionId: session.sessionId })
      : undefined,
    fetchImpl: session ? live.fetch(() => session) : undefined,
    getTemporaryCredential: temporaryCredential ? () => temporaryCredential : undefined,
  })
}

function createAccountDirectoryClient(
  live: LiveSession,
  session?: () => DesktopSession | undefined,
  temporaryCredential?: string
) {
  return new AccountDirectoryApiClient({
    // Same-origin through the shell's cloud proxy (apps/desktop/shell/src/cloud-proxy.ts).
    baseUrl: '/api',
    client: 'desktop' as const,
    // The credential is resolved per request, from the session at the moment
    // of the call: the surface's captured instance stays correct across
    // rotations and sign-out without ever being rebuilt. A deliberate one-time
    // read (`untrack`): a request can start inside a computation (a query
    // fetched as an effect sets its options), which must not follow the session.
    getDesktopSession: session
      ? () => {
          const current = untrack(session)
          return current
            ? { credential: live.current(current).credential, sessionId: current.sessionId }
            : undefined
        }
      : undefined,
    fetchImpl: session ? live.fetch(() => untrack(session)) : undefined,
    getTemporaryCredential: temporaryCredential ? () => temporaryCredential : undefined,
  })
}

function createDesktopRuntime(cloudOrigin: string): DesktopRuntime {
  const sessionVault: DesktopSessionVault = {
    clear: (reason) => invoke('desktop_user_session_clear', reason ? { reason } : undefined),
    load: () => invoke<DesktopSession | null>('desktop_user_session_load'),
    save: (session) => invoke('desktop_user_session_save', { session }),
  }
  const temporaryVault = Object.freeze({
    clear: () => invoke<void>('desktop_temporary_workspace_clear'),
    load: () => invoke<string | null>('desktop_temporary_workspace_load'),
    save: (credential: string) => invoke<void>('desktop_temporary_workspace_save', { credential }),
  })
  const authorizationManager = createDesktopAuthorizationManager({
    createAttempt: () =>
      createDesktopAuthorizationAttempt({ redirectUri: desktopAuthCallbackUri() }),
    vault: {
      clear: () => invoke('desktop_auth_attempt_clear'),
      load: () => invoke<DesktopAuthorizationAttempt | null>('desktop_auth_attempt_load'),
      save: (authorizationAttempt) =>
        invoke('desktop_auth_attempt_save', { attempt: authorizationAttempt }),
    },
  })
  const sessionManager = createDesktopSessionManager({
    // Session requests ride the shell's same-origin `/api` proxy like every
    // other cloud call; the loopback origin satisfies the broker's origin
    // validation the same way the packaged shell origin does on the cloud.
    broker: withShellSessionRefresh(
      createDesktopHttpSessionBroker({ cloudOrigin: window.location.origin }),
      (session, refused) =>
        invoke('desktop_user_session_refresh', { session, ...(refused ? { refused } : {}) })
    ),
    vault: sessionVault,
  })
  const live = createLiveDesktopSession({ recheck: (refused) => sessionManager.recheck(refused) })
  // Parsed once on first use, not at load: the cloud origin is immutable for this
  // runtime, and invalid origins still fail on the call that needs them.
  let cachedDeleteAccountUrl: string | undefined
  let cachedPromptLinkPrefix: string | undefined
  let cachedGuestLinkOrigin: string | undefined

  return Object.freeze({
    beginAuthorization: () => authorizationManager.begin(),
    cancelAuthorization: () => authorizationManager.cancel(),
    consumeAuthorization: (rawCallbackUrl: string) => authorizationManager.consume(rawCallbackUrl),
    authorizationUrl: (attempt: DesktopAuthorizationAttempt) =>
      createDesktopAuthorizationUrl(cloudOrigin, attempt),
    deleteAccountUrl: () =>
      (cachedDeleteAccountUrl ??= new URL('/auth/delete-account', cloudOrigin).toString()),
    promptLinkUrl: (payload: string) => {
      cachedPromptLinkPrefix ??= `${new URL('/', cloudOrigin).toString()}#prompt/v1/`
      return `${cachedPromptLinkPrefix}${payload}`
    },
    guestLinkOrigin: () => (cachedGuestLinkOrigin ??= new URL(cloudOrigin).origin),
    createClient: (session, temporaryCredential) =>
      createClient(live, session, temporaryCredential),
    createAccountDirectoryClient: (session, temporaryCredential) =>
      createAccountDirectoryClient(live, session, temporaryCredential),
    sessionManager,
    liveSession: live.current,
    onSessionChange: live.listen,
    temporaryVault,
    getUserVersion: () => invoke<string>('adea_app_version'),
  })
}

/** Memoized desktop runtime. Only valid in the desktop lane. */
export function desktopRuntime(): DesktopRuntime {
  runtime ??= createDesktopRuntime(desktopCloudOrigin())
  return runtime
}
