// A signed-out session must not authorize workspace access (adea#321).
//
// Better Auth can answer `getSession` from its signed session-data cookie for up to five minutes.
// That cached copy outlives the durable session row, so a cookie replayed after sign-out still
// resolved the account and read workspaces. The resolver therefore reads the durable row
// (`refreshSession`) on the path that grants workspace access, and never the cacheable read.
import { withNativeAuthorityPorts } from './helpers/native-authority-ports'
import { beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { Effect } from 'effect'

const ACCOUNT_SESSION = {
  identity: { provider: 'better-auth', subject: 'account-1' },
  profile: { email: 'owner@example.test' },
  session: { expiresAt: new Date(Date.now() + 3_600_000).toISOString(), id: 'session-1' },
}

// A cacheable read is answered from the session-data cookie; a durable read is the session row.
const reads = { cacheable: 0, durable: 0 }
let cacheableSession: typeof ACCOUNT_SESSION | null = null
let durableSession: typeof ACCOUNT_SESSION | null = null
let durableFailure: Error | undefined

mock.module('server-only', () => ({}))
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
}))
mock.module('@tanstack/solid-start/server', () => ({
  getRequest: () => undefined,
  setCookie: () => undefined,
}))
const actualAuthServer = await import('@adea-ai/auth/server')
mock.module('@adea-ai/auth/server', () => ({
  ...actualAuthServer,
  createBetterAuthService: () => ({ auth: {}, close: async () => {} }),
  createBetterAuthContextAdapter: () => ({
    getSession: async () => {
      reads.cacheable += 1
      return cacheableSession
    },
    refreshSession: async () => {
      reads.durable += 1
      if (durableFailure) throw durableFailure
      return durableSession
    },
  }),
}))
// The principal is provisioned by its own tested path; only the session read is under test here.
mock.module(
  '../src/server/desktop-principal',
  withNativeAuthorityPorts(() => ({
    resolveOrProvisionDesktopPrincipal: async () => ({ kind: 'user', userId: 'account-user' }),
  }))
)

const { resolveWorkspacePrincipal, WorkspacePrincipalUnavailableError } =
  await import('../src/server/workspace-principal')

const dependencies = {
  database: () => ({}) as never,
  authConnectionString: () => undefined,
  environment: process.env,
  now: () => Date.now(),
  takeGuestCreation: () => Effect.die(new Error('an account draws nothing from the guest budget')),
}

// A browser cookie session: no desktop credential and no temporary credential.
const cookieRequest = () =>
  new Request('https://octy.ink/api/workspaces/00000000-0000-4000-8000-0000000000aa', {
    headers: { cookie: 'better-auth.session_token=replayed' },
  })

beforeEach(() => {
  reads.cacheable = 0
  reads.durable = 0
  cacheableSession = null
  durableSession = null
  durableFailure = undefined
  delete process.env.ADEA_ALLOWED_EMAILS
})

describe('workspace principal session reads', () => {
  test('authorizes a cookie session from the durable session row, not the cookie cache', async () => {
    durableSession = ACCOUNT_SESSION
    const resolution = await resolveWorkspacePrincipal(cookieRequest(), {
      createTemporary: true,
      dependencies,
    })

    expect(resolution).toMatchObject({
      email: 'owner@example.test',
      principal: { kind: 'user', userId: 'account-user' },
      temporary: false,
    })
    expect(reads.durable).toBe(1)
    expect(reads.cacheable).toBe(0)
  })

  test('refuses the cached copy of a session that no longer has a durable row', async () => {
    // Exactly the signed-out replay: the cookie cache still answers, the session row is gone.
    cacheableSession = ACCOUNT_SESSION
    durableSession = null

    expect(await resolveWorkspacePrincipal(cookieRequest(), { dependencies })).toBeNull()
    expect(reads.cacheable).toBe(0)
  })

  test('answers 503, not signed out, when the session row could not be read', async () => {
    durableFailure = new actualAuthServer.AuthSessionUnavailableError({
      cause: new Error('Usage limit for account exceeded'),
    })
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    const refused = await resolveWorkspacePrincipal(cookieRequest(), { dependencies }).catch(
      (error: unknown) => error
    )
    logged.mockRestore()
    expect(refused).toBeInstanceOf(WorkspacePrincipalUnavailableError)
  })
})
