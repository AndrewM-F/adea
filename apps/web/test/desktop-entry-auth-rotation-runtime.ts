import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { AccountDirectoryApiClient } from '@adea-ai/api-client/account-directory'
import type { DesktopSession } from '@adea-ai/auth/desktop'
import type { DesktopRuntime } from '../src/lib/desktop-runtime'
import {
  recordBootstrap,
  rotationPrincipal,
  rotationSessions,
  rotationWorkspace,
  rotationWorkspaces,
  recordClientCreated,
  unexpectedOperation,
  holdAccountBootstrap,
} from './desktop-entry-auth-rotation-state'

let storedGuestCredential: string | null = null

const runtime: DesktopRuntime = {
  beginAuthorization: async () => unexpectedOperation('beginAuthorization'),
  cancelAuthorization: async () => unexpectedOperation('cancelAuthorization'),
  consumeAuthorization: async (callback) => {
    if (callback !== 'adea://auth/callback?code=fixture-code&state=fixture-state')
      return unexpectedOperation('unexpected auth callback')
    return {
      code: 'fixture-code',
      codeVerifier: 'fixture-verifier',
      nonce: 'fixture-nonce',
      redirectUri: 'adea://auth/callback',
    }
  },
  authorizationUrl: () => unexpectedOperation('authorizationUrl'),
  deleteAccountUrl: () => unexpectedOperation('deleteAccountUrl'),
  promptLinkUrl: () => unexpectedOperation('promptLinkUrl'),
  guestLinkOrigin: () => unexpectedOperation('guestLinkOrigin'),
  createClient(session?: DesktopSession) {
    recordClientCreated(session)
    // The real bootstrap function and deletion attachment use this external API
    // double. Unimplemented cloud operations must fail instead of reaching HTTP.
    return {
      useLocalAgent() {},
      async bootstrapWorkspace() {
        recordBootstrap(session)
        if (new URLSearchParams(window.location.search).get('flow') === 'guest-claim') {
          if (!session) {
            return {
              activeWorkspace: { ...rotationWorkspace },
              principal: { temporary: true },
              temporaryCredential: 'adea_tmp_fixture_guest_credential',
              sessionRotated: false,
              workspaces: [{ ...rotationWorkspace }],
            }
          }
          if (session.sessionId === rotationSessions[0]!.sessionId) {
            return {
              activeWorkspace: { ...rotationWorkspace },
              principal: {
                displayName: 'Original fixture account',
                temporary: false,
                userId: 'fixture-user-a',
              },
              sessionRotated: false,
              workspaces: [{ ...rotationWorkspace }],
            }
          }
          await holdAccountBootstrap()
          return {
            activeWorkspace: { ...rotationWorkspace },
            principal: {
              displayName: 'Fixture account',
              temporary: false,
              userId: 'fixture-user-b',
            },
            sessionRotated: false,
            workspaces: [{ ...rotationWorkspace }],
          }
        }
        return {
          activeWorkspace: { ...rotationWorkspace },
          principal: {
            displayName: 'Fixture account',
            temporary: false,
            userId: rotationPrincipal(session),
          },
          sessionRotated: false,
          workspaces: rotationWorkspaces.map((workspace) => ({ ...workspace })),
        }
      },
      deleteWorkspace: async () => unexpectedOperation('deleteWorkspace'),
      claimTemporaryWorkspace: async (credential: string) => {
        if (new URLSearchParams(window.location.search).get('flow') !== 'guest-claim')
          return unexpectedOperation('claimTemporaryWorkspace')
        if (!session || credential !== 'adea_tmp_fixture_guest_credential')
          return unexpectedOperation('invalid temporary workspace claim')
        return { claimed: true as const }
      },
    } as unknown as AgentHqApiClient
  },
  createAccountDirectoryClient: () => ({}) as AccountDirectoryApiClient,
  liveSession: (session) => session,
  onSessionChange: () => () => undefined,
  sessionManager: {
    restore: async () => ({ status: 'authenticated', session: rotationSessions[0]! }),
    completeSignIn: async (exchange) => {
      if (exchange.code !== 'fixture-code') return unexpectedOperation('unexpected exchange')
      return { status: 'authenticated', session: rotationSessions[1]! }
    },
    revoke: async () => unexpectedOperation('revoke'),
    recheck: async () => unexpectedOperation('recheck'),
    signOut: async () => {
      if (new URLSearchParams(window.location.search).get('flow') !== 'guest-claim')
        return unexpectedOperation('signOut')
    },
  },
  temporaryVault: {
    load: async () => storedGuestCredential,
    clear: async () => {
      if (new URLSearchParams(window.location.search).get('flow') !== 'guest-claim')
        return unexpectedOperation('clear guest credential')
      storedGuestCredential = null
    },
    save: async (credential: string) => {
      if (
        new URLSearchParams(window.location.search).get('flow') !== 'guest-claim' ||
        credential !== 'adea_tmp_fixture_guest_credential'
      )
        return unexpectedOperation('save guest credential')
      storedGuestCredential = credential
    },
  },
  getUserVersion: async () => '0.0.0-fixture',
}

/** External auth broker double; the real Entry owns callback and state changes. */
export function desktopRuntime(): DesktopRuntime {
  return runtime
}
