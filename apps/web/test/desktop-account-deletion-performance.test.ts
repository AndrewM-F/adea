// Performance and operation-bound contract for the desktop Delete account route: checks are
// O(1) in account size, never scan or parse the session, and each bridge callback runs once per
// action. Every test is hermetic: callbacks are doubles and no account or browser is involved.
import { describe, expect, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'

import {
  createDesktopAccountDeletion,
  type DesktopAccountCheck,
} from '../src/lib/desktop-account-deletion'

type Account = { sessionId: string } & Record<string, unknown>

const PAGE = 'https://octy.test/auth/delete-account'
const offlineFailure = new TypeError('Failed to fetch')
const unauthorizedFailure = new ApiClientError('Unauthorized', 401, 'unauthorized')
const syncFailure = new Error('synchronous failure')

function largeAccount(fields: number): Account {
  const account: Record<string, unknown> = { sessionId: 'session-a' }
  for (let index = 0; index < fields; index += 1) {
    account[`accountField${index}`] = { index, label: `field ${index}`, values: [index, index + 1] }
  }
  return account as Account
}

function observedAccount(base: Account, onRead: (property: string) => void, onKeys: () => void) {
  return new Proxy(base, {
    get(target, property, receiver) {
      if (typeof property === 'string') onRead(property)
      return Reflect.get(target, property, receiver)
    },
    ownKeys(target) {
      onKeys()
      return Reflect.ownKeys(target)
    },
  }) as Account
}

type Counters = {
  url: number
  openExternal: number
  session: number
  probe: number
  signOutEnded: number
  sessionIdReads: number
  otherFieldReads: number
  ownKeyReads: number
  arrayOps: number
  jsonOps: number
}

type Scenario =
  | 'exists'
  | 'offline'
  | '401 sign out'
  | '401 refused'
  | '401 switched'
  | 'no session'
  | 'open'
  | 'open url error'
  | 'open external error'

type ExpectedOutcome = { result: DesktopAccountCheck | undefined } | { error: unknown }

type ExpectedCalls = Pick<
  Counters,
  'url' | 'openExternal' | 'session' | 'probe' | 'signOutEnded' | 'sessionIdReads'
>

function emptyCounters(): Counters {
  return {
    url: 0,
    openExternal: 0,
    session: 0,
    probe: 0,
    signOutEnded: 0,
    sessionIdReads: 0,
    otherFieldReads: 0,
    ownKeyReads: 0,
    arrayOps: 0,
    jsonOps: 0,
  }
}

function makeDeletion(
  scenario: Scenario,
  primary: Account,
  alternate: Account,
  counters: Counters
) {
  const readSession = (account: Account) =>
    observedAccount(
      account,
      (property) => {
        if (property === 'sessionId') counters.sessionIdReads += 1
        else counters.otherFieldReads += 1
      },
      () => {
        counters.ownKeyReads += 1
      }
    )
  const first = readSession(primary)
  const second = readSession(alternate)
  let firstRead = true
  return createDesktopAccountDeletion({
    url: () => {
      counters.url += 1
      if (scenario === 'open url error') throw syncFailure
      return PAGE
    },
    openExternal: () => {
      counters.openExternal += 1
      if (scenario === 'open external error') throw syncFailure
      return Promise.resolve()
    },
    session: () => {
      counters.session += 1
      if (scenario === 'no session') return undefined
      if (scenario === '401 switched') {
        const account = firstRead ? first : second
        firstRead = false
        return account
      }
      return first
    },
    probe: async (checked) => {
      counters.probe += 1
      void checked
      if (scenario === 'offline') throw offlineFailure
      if (scenario.startsWith('401')) throw unauthorizedFailure
      return []
    },
    signOutEnded: async (checked) => {
      counters.signOutEnded += 1
      void checked
      return scenario === '401 sign out'
    },
  })
}

function withGlobalCounters<T>(counters: Counters, run: () => Promise<T>): Promise<T> {
  const methods = [
    'filter',
    'map',
    'flatMap',
    'some',
    'every',
    'forEach',
    'find',
    'findIndex',
    'sort',
    'toSorted',
    'reduce',
    'slice',
    'splice',
  ] as const
  type AnyFunction = (...args: any[]) => any
  const original = new Map<string, AnyFunction>()
  for (const name of methods) {
    const method = (Array.prototype as any)[name] as AnyFunction
    original.set(name, method)
    ;(Array.prototype as any)[name] = function (this: unknown[], ...args: unknown[]) {
      counters.arrayOps += 1
      return method.apply(this, args)
    }
  }
  const parse = JSON.parse
  const stringify = JSON.stringify
  JSON.parse = ((...args: Parameters<typeof parse>) => {
    counters.jsonOps += 1
    return parse(...args)
  }) as typeof JSON.parse
  JSON.stringify = ((...args: Parameters<typeof stringify>) => {
    counters.jsonOps += 1
    return stringify(...args)
  }) as typeof JSON.stringify
  return run().finally(() => {
    for (const [name, method] of original) (Array.prototype as any)[name] = method
    JSON.parse = parse
    JSON.stringify = stringify
  })
}

async function runScenario(scenario: Scenario, primary: Account, alternate: Account) {
  const counters = emptyCounters()
  const deletion = makeDeletion(scenario, primary, alternate, counters)
  let outcome: ExpectedOutcome
  await withGlobalCounters(counters, async () => {
    if (scenario.startsWith('open')) {
      try {
        await deletion.open()
        outcome = { result: undefined }
      } catch (error) {
        outcome = { error }
      }
      return
    }
    outcome = { result: await deletion.check() }
  })
  return { counters, outcome: outcome! }
}

describe('desktop account deletion performance contract', () => {
  test('open returns the opener promise directly and still rejects synchronous failures', async () => {
    let settle!: () => void
    const pending = new Promise<void>((resolve) => {
      settle = resolve
    })
    const opened: string[] = []
    const deletion = createDesktopAccountDeletion({
      url: () => PAGE,
      openExternal: (url) => {
        opened.push(url)
        return pending
      },
      session: () => {
        throw new Error('session must not be read while opening')
      },
      probe: async () => {
        throw new Error('probe must not run while opening')
      },
      signOutEnded: async () => {
        throw new Error('sign-out must not run while opening')
      },
    })
    const result = deletion.open()
    expect(result).toBe(pending)
    expect(result).toBeInstanceOf(Promise)
    expect(opened).toEqual([PAGE])
    settle()
    await expect(result).resolves.toBeUndefined()

    const urlFailure = new Error('url failed')
    const urlFails = createDesktopAccountDeletion({
      url: () => {
        throw urlFailure
      },
      openExternal: () => Promise.resolve(),
      session: () => undefined,
      probe: async () => [],
      signOutEnded: async () => false,
    })
    let urlResult: Promise<void> | undefined
    expect(() => {
      urlResult = urlFails.open()
    }).not.toThrow()
    await expect(urlResult!).rejects.toBe(urlFailure)

    const openFails = createDesktopAccountDeletion({
      url: () => PAGE,
      openExternal: () => {
        throw syncFailure
      },
      session: () => undefined,
      probe: async () => [],
      signOutEnded: async () => false,
    })
    let openResult: Promise<void> | undefined
    expect(() => {
      openResult = openFails.open()
    }).not.toThrow()
    await expect(openResult!).rejects.toBe(syncFailure)
  })

  test('open normalizes a non-native thenable to a native Promise', async () => {
    const thenable = {} as { then(resolve: (value: void) => void): void }
    // oxlint-disable-next-line unicorn/no-thenable -- deliberate non-native thenable fixture
    Object.defineProperty(thenable, 'then', {
      value(resolve: (value: void) => void) {
        resolve(undefined)
      },
    })
    const deletion = createDesktopAccountDeletion({
      url: () => PAGE,
      openExternal: (() => thenable) as unknown as () => Promise<void>,
      session: () => undefined,
      probe: async () => [],
      signOutEnded: async () => false,
    })
    const result = deletion.open()
    expect(result).toBeInstanceOf(Promise)
    expect(result).not.toBe(thenable)
    await expect(result).resolves.toBeUndefined()
  })

  test('a 10k-field account performs the same bounded operations as an empty one on every path', async () => {
    const small = largeAccount(0)
    const large = largeAccount(10_000)
    const alternate = { sessionId: 'session-b' } as Account
    const expected: Record<Scenario, { calls: ExpectedCalls; outcome: ExpectedOutcome }> = {
      exists: {
        outcome: { result: 'exists' },
        calls: {
          url: 0,
          openExternal: 0,
          session: 1,
          probe: 1,
          signOutEnded: 0,
          sessionIdReads: 0,
        },
      },
      offline: {
        outcome: { result: 'offline' },
        calls: {
          url: 0,
          openExternal: 0,
          session: 1,
          probe: 1,
          signOutEnded: 0,
          sessionIdReads: 0,
        },
      },
      '401 sign out': {
        outcome: { result: 'signed_out' },
        calls: {
          url: 0,
          openExternal: 0,
          session: 2,
          probe: 1,
          signOutEnded: 1,
          sessionIdReads: 2,
        },
      },
      '401 refused': {
        outcome: { result: 'stale' },
        calls: {
          url: 0,
          openExternal: 0,
          session: 2,
          probe: 1,
          signOutEnded: 1,
          sessionIdReads: 2,
        },
      },
      '401 switched': {
        outcome: { result: 'stale' },
        calls: {
          url: 0,
          openExternal: 0,
          session: 2,
          probe: 1,
          signOutEnded: 0,
          sessionIdReads: 2,
        },
      },
      'no session': {
        outcome: { result: 'stale' },
        calls: {
          url: 0,
          openExternal: 0,
          session: 1,
          probe: 0,
          signOutEnded: 0,
          sessionIdReads: 0,
        },
      },
      open: {
        outcome: { result: undefined },
        calls: {
          url: 1,
          openExternal: 1,
          session: 0,
          probe: 0,
          signOutEnded: 0,
          sessionIdReads: 0,
        },
      },
      'open url error': {
        outcome: { error: syncFailure },
        calls: {
          url: 1,
          openExternal: 0,
          session: 0,
          probe: 0,
          signOutEnded: 0,
          sessionIdReads: 0,
        },
      },
      'open external error': {
        outcome: { error: syncFailure },
        calls: {
          url: 1,
          openExternal: 1,
          session: 0,
          probe: 0,
          signOutEnded: 0,
          sessionIdReads: 0,
        },
      },
    }

    for (const scenario of Object.keys(expected) as Scenario[]) {
      for (const primary of [small, large]) {
        const { counters, outcome } = await runScenario(scenario, primary, alternate)
        const want = expected[scenario]
        expect(counters).toEqual({
          ...want.calls,
          otherFieldReads: 0,
          ownKeyReads: 0,
          arrayOps: 0,
          jsonOps: 0,
        })
        expect(outcome).toEqual(want.outcome)
      }
    }
  })

  test('repeated checks on a large account touch one session and one probe each', async () => {
    const account = largeAccount(10_000)
    let sessionReads = 0
    let probes = 0
    const deletion = createDesktopAccountDeletion({
      url: () => PAGE,
      openExternal: async () => {},
      session: () => {
        sessionReads += 1
        return account
      },
      probe: async () => {
        probes += 1
        return []
      },
      signOutEnded: async () => false,
    })
    for (let index = 0; index < 100; index += 1) {
      expect(await deletion.check()).toBe('exists')
    }
    expect(sessionReads).toBe(100)
    expect(probes).toBe(100)
  })
})
