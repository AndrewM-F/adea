// Hermetic correctness, security and operation-bound contract for the desktop runtime wiring:
// immutable cloud-location derivations are parsed once lazily, clients stay fresh per call and
// carry the exact live sign-in headers, and bridge/listener actions are never duplicated. No
// browser, account or service is involved.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import {
  createDesktopAuthorizationUrl,
  type DesktopAuthorizationAttempt,
  type DesktopSession,
} from '@adea-ai/auth/desktop'
import { AccountDirectoryApiClient } from '@adea-ai/api-client/account-directory'

import { desktopAuthCallbackUri, desktopRuntime } from '../src/lib/desktop-runtime'

const CLOUD_ORIGIN = 'https://cloud.adea.test'
const LOOPBACK_ORIGIN = 'http://localhost:1420'
const BIG_PAYLOAD = `prompt-${'x'.repeat(16 * 1024)}?a=b#c/%20`

type GlobalsWithDesktop = typeof globalThis & {
  __ADEA_DESKTOP_CLOUD_ORIGIN__?: string
  __ADEA_DESKTOP_AUTH_CALLBACK__?: string
  window?: {
    location: { origin: string }
    __adeaDesktop?: {
      invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown>
      listen(event: string, handler: (payload: unknown) => void): Promise<() => void>
    }
  }
}
const globals = globalThis as GlobalsWithDesktop
const previousCloudOrigin = Object.getOwnPropertyDescriptor(
  globals,
  '__ADEA_DESKTOP_CLOUD_ORIGIN__'
)
const previousAuthCallback = Object.getOwnPropertyDescriptor(
  globals,
  '__ADEA_DESKTOP_AUTH_CALLBACK__'
)
const previousWindow = Object.getOwnPropertyDescriptor(globals, 'window')

const session = (suffix: string): DesktopSession => ({
  credential: `cred-${suffix}-${'s'.repeat(48)}`,
  expiresAt: '2030-01-01T00:00:00.000Z',
  sessionId: `${suffix.padEnd(8, '0')}-0000-4000-8000-000000000000`.slice(0, 36),
})
const sessionA = session('a')
const sessionB = session('b')
const attempt = (suffix: string): DesktopAuthorizationAttempt => ({
  codeChallenge: `challenge-${suffix}-${'c'.repeat(40)}`,
  codeVerifier: `verifier-${suffix}-${'v'.repeat(48)}`,
  expiresAt: 1_900_000_000_000,
  nonce: `nonce-${suffix}-${'n'.repeat(40)}`,
  redirectUri: 'adea://auth/callback',
  state: `state-${suffix}-${'t'.repeat(40)}`,
  used: false,
})

type Invocation = Readonly<{ cmd: string; args?: Record<string, unknown> }>
let invoked: Invocation[] = []
let storedAttempt: DesktopAuthorizationAttempt | null = null
let storedTemporaryCredential: string | null = null

const restoreGlobal = (key: string, descriptor: PropertyDescriptor | undefined) => {
  if (descriptor) Object.defineProperty(globals, key, descriptor)
  else Reflect.deleteProperty(globals, key)
}

const bridge = {
  async invoke(cmd: string, args?: Record<string, unknown>) {
    invoked.push(args ? { cmd, args } : { cmd })
    switch (cmd) {
      case 'desktop_auth_attempt_save':
        storedAttempt = (args as { attempt: DesktopAuthorizationAttempt }).attempt
        return undefined
      case 'desktop_auth_attempt_load':
        return storedAttempt
      case 'desktop_auth_attempt_clear':
        storedAttempt = null
        return undefined
      case 'desktop_temporary_workspace_load':
        return storedTemporaryCredential
      case 'desktop_temporary_workspace_save':
        storedTemporaryCredential = (args as { credential: string }).credential
        return undefined
      case 'desktop_temporary_workspace_clear':
        storedTemporaryCredential = null
        return undefined
      case 'adea_app_version':
        return '1.2.3'
      case 'desktop_user_session_load':
        return null
      case 'desktop_user_session_clear':
      case 'desktop_user_session_save':
      case 'desktop_user_session_refresh':
        return undefined
      default:
        throw new Error(`unexpected bridge command: ${cmd}`)
    }
  },
  async listen(_event: string, _handler: (payload: unknown) => void) {
    return () => undefined
  },
}

globals.__ADEA_DESKTOP_CLOUD_ORIGIN__ = CLOUD_ORIGIN
globals.__ADEA_DESKTOP_AUTH_CALLBACK__ = 'adea://auth/callback'
globals.window = {
  location: { origin: LOOPBACK_ORIGIN },
  __adeaDesktop: bridge,
}

beforeEach(() => {
  invoked = []
  storedAttempt = null
  storedTemporaryCredential = null
})

afterAll(() => {
  restoreGlobal('__ADEA_DESKTOP_CLOUD_ORIGIN__', previousCloudOrigin)
  restoreGlobal('__ADEA_DESKTOP_AUTH_CALLBACK__', previousAuthCallback)
  restoreGlobal('window', previousWindow)
})

type ParseCounters = { urlParses: number; paramSets: number }

function withParseCounters<T>(run: () => T): { value: T; counters: ParseCounters } {
  const OriginalURL = globalThis.URL
  const originalSet = URLSearchParams.prototype.set
  const counters: ParseCounters = { urlParses: 0, paramSets: 0 }
  class CountingURL extends OriginalURL {
    constructor(input: string | URL, base?: string | URL) {
      super(input, base)
      counters.urlParses += 1
    }
  }
  ;(globalThis as { URL: typeof URL }).URL = CountingURL as typeof URL
  URLSearchParams.prototype.set = function (name: string, value: string) {
    counters.paramSets += 1
    return originalSet.call(this, name, value)
  }
  try {
    return { value: run(), counters }
  } finally {
    ;(globalThis as { URL: typeof URL }).URL = OriginalURL
    URLSearchParams.prototype.set = originalSet
  }
}

const expectedDeleteAccountUrl = new URL('/auth/delete-account', CLOUD_ORIGIN).toString()
const expectedGuestOrigin = new URL(CLOUD_ORIGIN).origin
const expectedPromptPrefix = `${new URL('/', CLOUD_ORIGIN).toString()}#prompt/v1/`

describe('desktop runtime performance contract', () => {
  test('cloud URL derivations parse once on first use and stay exact', () => {
    const runtime = desktopRuntime()
    expect(desktopRuntime()).toBe(runtime)
    expect(Object.isFrozen(runtime)).toBe(true)

    const first = withParseCounters(() => [
      runtime.deleteAccountUrl(),
      runtime.guestLinkOrigin(),
      runtime.promptLinkUrl(BIG_PAYLOAD),
    ])
    expect(first.value).toEqual([
      expectedDeleteAccountUrl,
      expectedGuestOrigin,
      `${expectedPromptPrefix}${BIG_PAYLOAD}`,
    ])
    expect(first.counters).toEqual({ urlParses: 3, paramSets: 0 })
    expect(first.value[0]).not.toContain('localhost')
    expect(first.value[1]).not.toContain('localhost')
    expect(first.value[2]).not.toContain('localhost')
    expect(first.value[2].endsWith(`#prompt/v1/${BIG_PAYLOAD}`)).toBe(true)
    expect(invoked).toEqual([])

    const repeated = withParseCounters(() => {
      for (let index = 0; index < 100; index += 1) {
        expect(runtime.deleteAccountUrl()).toBe(expectedDeleteAccountUrl)
        expect(runtime.guestLinkOrigin()).toBe(expectedGuestOrigin)
        expect(runtime.promptLinkUrl(`payload-${index}`)).toBe(
          `${expectedPromptPrefix}payload-${index}`
        )
        expect(desktopRuntime()).toBe(runtime)
      }
    })
    expect(repeated.counters).toEqual({ urlParses: 0, paramSets: 0 })
    expect(invoked).toEqual([])
  })

  test('an invalid cloud origin still fails on each call that needs it, not on load', async () => {
    globals.__ADEA_DESKTOP_CLOUD_ORIGIN__ = 'not a url'
    try {
      const fresh = await import(
        new URL('../src/lib/desktop-runtime.ts?invalid-cloud-origin', import.meta.url).href
      )
      const runtime = fresh.desktopRuntime() as ReturnType<typeof desktopRuntime>
      expect(() => runtime.deleteAccountUrl()).toThrow(TypeError)
      expect(() => runtime.deleteAccountUrl()).toThrow(TypeError)
      expect(() => runtime.guestLinkOrigin()).toThrow(TypeError)
      expect(() => runtime.promptLinkUrl('payload')).toThrow(TypeError)
      expect(() => runtime.authorizationUrl(attempt('a'))).toThrow(TypeError)
    } finally {
      globals.__ADEA_DESKTOP_CLOUD_ORIGIN__ = CLOUD_ORIGIN
    }
  })

  test('authorization URLs keep the auth package protocol and secret boundaries', async () => {
    const runtime = desktopRuntime()
    const previousCallback = globals.__ADEA_DESKTOP_AUTH_CALLBACK__
    globals.__ADEA_DESKTOP_AUTH_CALLBACK__ = 'adea-dev://auth/callback'
    try {
      expect(desktopAuthCallbackUri()).toBe('adea-dev://auth/callback')
      expect(desktopAuthCallbackUri('https://evil.example/auth/callback')).toBe(
        'adea://auth/callback'
      )
      expect(desktopAuthCallbackUri('adea-dev://auth/callback?code=secret')).toBe(
        'adea://auth/callback'
      )
      const started = await runtime.beginAuthorization()
      expect(started.redirectUri).toBe('adea-dev://auth/callback')
      expect(invoked).toEqual([{ cmd: 'desktop_auth_attempt_save', args: { attempt: started } }])

      const { value: url, counters } = withParseCounters(() => runtime.authorizationUrl(started))
      expect(url).toBe(createDesktopAuthorizationUrl(CLOUD_ORIGIN, started))
      expect(counters).toEqual({ urlParses: 2, paramSets: 7 })
      expect(url.startsWith(`${CLOUD_ORIGIN}/api/auth/desktop/authorize?`)).toBe(true)
      expect(url).not.toContain(LOOPBACK_ORIGIN)
      expect(url).not.toContain(started.codeVerifier)
      expect([...new URL(url).searchParams.keys()]).toEqual([
        'client',
        'code_challenge',
        'code_challenge_method',
        'nonce',
        'redirect_uri',
        'response_type',
        'state',
      ])
      expect(invoked).toHaveLength(1)

      await runtime.cancelAuthorization()
      expect(invoked.map(({ cmd }) => cmd)).toEqual([
        'desktop_auth_attempt_save',
        'desktop_auth_attempt_clear',
      ])
      expect(storedAttempt).toBeNull()
    } finally {
      globals.__ADEA_DESKTOP_AUTH_CALLBACK__ = previousCallback
    }
  })

  test('clients are fresh per call, resolve live credentials and never retain old ones', async () => {
    const runtime = desktopRuntime()
    const clientA = runtime.createClient(sessionA)
    const clientB = runtime.createClient(sessionB)
    const clientGuest = runtime.createClient(undefined, 'tmp-cred-1')
    expect(clientA).not.toBe(clientB)
    expect(runtime.createClient(sessionA)).not.toBe(clientA)
    expect(clientA.eventStreamHeaders()).toMatchObject({
      accept: 'text/event-stream',
      authorization: `Desktop ${sessionA.credential}`,
      'x-adea-client': 'desktop',
      'x-adea-desktop-session': sessionA.sessionId,
    })
    expect(clientB.eventStreamHeaders()).toMatchObject({
      authorization: `Desktop ${sessionB.credential}`,
      'x-adea-desktop-session': sessionB.sessionId,
    })
    expect(clientA.eventStreamHeaders()).toMatchObject({
      authorization: `Desktop ${sessionA.credential}`,
      'x-adea-desktop-session': sessionA.sessionId,
    })
    expect(clientGuest.eventStreamHeaders()).toMatchObject({
      authorization: 'Temporary tmp-cred-1',
      'x-adea-client': 'desktop',
    })
    expect(clientGuest.eventStreamHeaders()['x-adea-desktop-session']).toBeUndefined()

    let chosen: DesktopSession | undefined = sessionA
    const directory = runtime.createAccountDirectoryClient(() => chosen)
    const directoryOther = runtime.createAccountDirectoryClient(() => chosen)
    expect(directory).toBeInstanceOf(AccountDirectoryApiClient)
    expect(directory).not.toBe(directoryOther)
    expect(directory.eventStreamHeaders().authorization).toBe(`Desktop ${sessionA.credential}`)
    chosen = sessionB
    expect(directory.eventStreamHeaders().authorization).toBe(`Desktop ${sessionB.credential}`)
    chosen = undefined
    expect(directory.eventStreamHeaders().authorization).toBeUndefined()
    const guestDirectory = runtime.createAccountDirectoryClient(undefined, 'tmp-cred-2')
    expect(guestDirectory.eventStreamHeaders().authorization).toBe('Temporary tmp-cred-2')

    const sent: Array<Readonly<{ url: string; authorization: string | null }>> = []
    const previousFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({
        url: String(input),
        authorization: new Headers(init?.headers).get('authorization'),
      })
      return Response.json([])
    }) as typeof fetch
    try {
      const transport = clientA.syncTransport()
      expect(transport.baseUrl).toBe('/api')
      await transport.fetch('/api/v1/workspaces', {
        headers: { authorization: `Desktop ${sessionA.credential}` },
      })
      expect(await clientA.listWorkspaces()).toEqual([])
    } finally {
      globalThis.fetch = previousFetch
    }
    expect(sent).toEqual([
      { url: '/api/v1/workspaces', authorization: `Desktop ${sessionA.credential}` },
      { url: '/api/workspaces', authorization: `Desktop ${sessionA.credential}` },
    ])
    expect(invoked).toEqual([])
  })

  test('listener, live-session, vault and version actions keep one bridge call each', async () => {
    const runtime = desktopRuntime()
    expect(runtime.liveSession(sessionA)).toBe(sessionA)
    for (let index = 0; index < 100; index += 1) {
      expect(runtime.liveSession(sessionA)).toBe(sessionA)
      const stop = runtime.onSessionChange({ ended() {}, replaced() {} })
      stop()
      stop()
    }
    expect(invoked).toEqual([])

    expect(Object.isFrozen(runtime.temporaryVault)).toBe(true)
    expect(runtime.temporaryVault).toBe(runtime.temporaryVault)
    storedTemporaryCredential = 'saved-temp'
    expect(await runtime.temporaryVault.load()).toBe('saved-temp')
    await runtime.temporaryVault.save('next-temp')
    expect(await runtime.temporaryVault.load()).toBe('next-temp')
    await runtime.temporaryVault.clear()
    expect(await runtime.temporaryVault.load()).toBeNull()
    expect(invoked.map(({ cmd }) => cmd)).toEqual([
      'desktop_temporary_workspace_load',
      'desktop_temporary_workspace_save',
      'desktop_temporary_workspace_load',
      'desktop_temporary_workspace_clear',
      'desktop_temporary_workspace_load',
    ])
    expect(invoked[1]?.args).toEqual({ credential: 'next-temp' })

    invoked = []
    expect(await runtime.getUserVersion()).toBe('1.2.3')
    expect(await runtime.getUserVersion()).toBe('1.2.3')
    expect(invoked.map(({ cmd }) => cmd)).toEqual(['adea_app_version', 'adea_app_version'])
  })
})
