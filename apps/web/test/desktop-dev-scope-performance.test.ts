// Correctness, security boundaries, equivalence and operation bounds for desktop Dev scope
// selection. A large workspace fixture drives in-memory shell doubles: the selector must read
// each shell result once, parse refusals without regex allocations, reuse the latest selection
// for unchanged mounts, and never call the device-local fallback for a mismatched scope.
import { describe, expect, spyOn, test } from 'bun:test'

import { createDesktopDevScopeSelector } from '../src/lib/desktop-dev-scope'

const WORKSPACE_COUNT = 1024
const WORKSPACES = Array.from(
  { length: WORKSPACE_COUNT },
  (_, index) => `00000000-0000-4000-8000-${(0x100000000000 + index).toString(16).padStart(12, '0')}`
)
const WORKSPACE_A = WORKSPACES[0]!
const WORKSPACE_B = WORKSPACES[1]!
const DEVICE_LOCAL_WORKSPACE = '00000000-0000-4000-8000-0000000000ff'
const local = {
  accountId: '00000000-0000-4000-8000-000000000001',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const TEMPORARY = { kind: 'temporary' as const, credential: `adea_tmp_${'g'.repeat(43)}` }
const DESKTOP = {
  kind: 'desktop' as const,
  session: { credential: `adea_tmp_${'s'.repeat(43)}`, sessionId: 's'.repeat(24), expiresAt: 'x' },
}

const LOAD_COUNT = 128
const REFRESH_COUNT = 2048
const UPDATE_COUNT = 160
const ACCOUNT_UPDATE_COUNT = 64
const DEVICE_LOCAL_COUNT = 96
const REFUSAL_COUNT = 96
const MISMATCH_COUNT = 96

const referenceCode = (message: string) => /^([a-z_]+): /.exec(message)?.[1] ?? 'unavailable'

describe('desktop dev scope equivalence and security', () => {
  test('refusal codes match the shell prefix grammar for every message shape', async () => {
    const messages: unknown[] = [
      'unauthorized: refused by the shell',
      'unavailable: offline',
      'identity_mismatch: another window selected first',
      'a_b_c: short code',
      '_leading: underscore',
      'a1: digit is not a code',
      'ABC: uppercase is not a code',
      'abc:missing-space',
      ': empty code',
      'abc: trailing text: with colon',
      'abc: ',
      'prefix unauthorized: not at start',
      'unavailable:\nnewline',
      'é: non-ascii',
      '',
      'no colon at all',
      `${'a'.repeat(10_000)}: long code`,
      `${'a'.repeat(10_000)}1: long invalid code`,
    ]
    for (const message of messages) {
      const error = new Error()
      Object.defineProperty(error, 'message', { configurable: true, value: message })
      const selector = createDesktopDevScopeSelector({
        credential: () => TEMPORARY,
        invoke: async (cmd: string) => {
          if (cmd === 'desktop_identity_select_workspace') throw error
          throw new Error('device local unavailable')
        },
      })
      const text = typeof message === 'string' ? message : String(message)
      expect(await selector.select(WORKSPACE_A)).toEqual({
        ok: false,
        workspaceId: WORKSPACE_A,
        code: referenceCode(text),
        message,
      })
    }
  })

  test('non-Error refusals keep the generic message and unavailable code', async () => {
    const selector = createDesktopDevScopeSelector({
      credential: () => TEMPORARY,
      invoke: async (cmd: string) => {
        if (cmd === 'desktop_identity_select_workspace') throw 'unauthorized: not an Error'
        throw new Error('device local unavailable')
      },
    })
    expect(await selector.select(WORKSPACE_A)).toEqual({
      ok: false,
      workspaceId: WORKSPACE_A,
      code: 'unavailable',
      message: 'workspace scope selection failed',
    })
  })

  test('a mismatched shell scope fails closed without clearing device-local authority', async () => {
    const calls: string[] = []
    const selector = createDesktopDevScopeSelector({
      credential: () => TEMPORARY,
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        calls.push(cmd)
        if (cmd === 'desktop_identity_select_workspace')
          return { scope: { ...local, workspaceId: WORKSPACE_B }, kind: 'device' }
        if (cmd === 'desktop_identity_use_device_local')
          return { scope: { ...local, workspaceId: DEVICE_LOCAL_WORKSPACE }, kind: 'guest' }
        throw new Error(`unexpected ${cmd} ${String(args?.workspaceId)}`)
      },
    })
    const selection = await selector.select(WORKSPACE_A)
    expect(selection).toEqual({
      ok: false,
      workspaceId: WORKSPACE_A,
      code: 'identity_mismatch',
      message: 'the shell selected a different workspace scope',
    })
    expect(calls).toEqual(['desktop_identity_select_workspace'])
    // The latest refusal is reused for this workspace rather than asking again or falling back.
    expect(await selector.ensure(WORKSPACE_A)).toEqual(selection)
    expect(calls).toEqual(['desktop_identity_select_workspace'])
  })

  test('an account workspace callback runs once, is awaited, and is fenced by newer selections', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const order: string[] = []
    const selector = createDesktopDevScopeSelector({
      credential: () => DESKTOP,
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        const workspaceId = String(args?.workspaceId)
        order.push(`select:${workspaceId}`)
        return { scope: { ...local, workspaceId }, kind: 'device' }
      },
      onAccountWorkspace: async (workspaceId, session) => {
        order.push(`account-start:${workspaceId}:${session.sessionId}`)
        if (workspaceId === WORKSPACE_A) await gate
        order.push(`account-end:${workspaceId}`)
      },
    })

    const first = selector.select(WORKSPACE_A)
    await Promise.resolve()
    expect(order).toEqual([
      `select:${WORKSPACE_A}`,
      `account-start:${WORKSPACE_A}:${'s'.repeat(24)}`,
    ])

    const current = await selector.select(WORKSPACE_B)
    expect(current).toMatchObject({ ok: true, workspaceId: WORKSPACE_B, kind: 'device' })
    expect(await selector.ensure(WORKSPACE_B)).toEqual(current)
    release()
    expect(await first).toEqual({
      ok: false,
      workspaceId: WORKSPACE_A,
      code: 'identity_mismatch',
      message: 'a newer workspace selection superseded this request',
    })
    expect(order).toContain(`account-end:${WORKSPACE_A}`)
    expect(await selector.ensure(WORKSPACE_B)).toEqual(current)
  })

  test('temporary credentials never consult or call the account workspace callback', async () => {
    let accountCalls = 0
    const selector = createDesktopDevScopeSelector({
      credential: () => TEMPORARY,
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd !== 'desktop_identity_select_workspace') throw new Error(`unexpected ${cmd}`)
        return { scope: { ...local, workspaceId: String(args?.workspaceId) }, kind: 'guest' }
      },
      onAccountWorkspace: async () => {
        accountCalls += 1
      },
    })
    expect(await selector.select(WORKSPACE_A)).toMatchObject({
      ok: true,
      workspaceId: WORKSPACE_A,
      kind: 'guest',
    })
    expect(accountCalls).toBe(0)
  })

  test('no credential falls back to device local and keeps the unauthenticated refusal when refused', async () => {
    let credentialReads = 0
    let deviceKind: 'guest' | 'cloud' = 'cloud'
    const selector = createDesktopDevScopeSelector({
      credential: () => {
        credentialReads += 1
        return undefined
      },
      invoke: async (cmd: string) => {
        if (cmd !== 'desktop_identity_use_device_local') throw new Error(`unexpected ${cmd}`)
        return {
          scope: {
            ...local,
            workspaceId: deviceKind === 'guest' ? DEVICE_LOCAL_WORKSPACE : WORKSPACE_B,
          },
          kind: deviceKind,
        }
      },
    })
    const refused = await selector.select(WORKSPACE_A)
    expect(refused).toEqual({
      ok: false,
      workspaceId: WORKSPACE_A,
      code: 'unauthenticated',
      message: 'no desktop credential is available to prove workspace membership',
    })
    deviceKind = 'guest'
    expect(await selector.select(WORKSPACE_A)).toEqual({
      ok: true,
      workspaceId: WORKSPACE_A,
      scope: { ...local, workspaceId: DEVICE_LOCAL_WORKSPACE },
      kind: 'guest',
    })
    expect(credentialReads).toBe(2)
  })

  test('the latest selection promise is reused for the selected workspace only', async () => {
    const calls: string[] = []
    const selector = createDesktopDevScopeSelector({
      credential: () => TEMPORARY,
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        calls.push(cmd)
        if (cmd === 'desktop_identity_startup_scope')
          return { scope: { ...local, workspaceId: WORKSPACE_A }, kind: 'guest' }
        if (cmd === 'desktop_identity_select_workspace')
          return { scope: { ...local, workspaceId: String(args?.workspaceId) }, kind: 'guest' }
        if (cmd === 'desktop_identity_use_device_local')
          return { scope: { ...local, workspaceId: DEVICE_LOCAL_WORKSPACE }, kind: 'guest' }
        throw new Error(`unexpected ${cmd}`)
      },
    })
    const startup = await selector.selectForStartup()
    const reusedStartup = selector.ensure(WORKSPACE_A)
    expect(reusedStartup).toBe(selector.ensure(WORKSPACE_A))
    expect(await reusedStartup).toEqual(startup)

    const selected = selector.select(WORKSPACE_B)
    expect(selector.ensure(WORKSPACE_B)).toBe(selected)
    expect(await selected).toMatchObject({ ok: true, workspaceId: WORKSPACE_B })
    expect(calls).toEqual(['desktop_identity_startup_scope', 'desktop_identity_select_workspace'])

    const localSelection = await selector.selectDeviceLocal()
    expect(localSelection).toMatchObject({
      ok: true,
      scope: { workspaceId: DEVICE_LOCAL_WORKSPACE },
    })
    expect(await selector.ensure(DEVICE_LOCAL_WORKSPACE)).toMatchObject(localSelection!)
  })
})

type Counters = {
  bridge: Record<string, number>
  credential: number
  accountWorkspace: number
  messageReads: number
  regexOps: number
  promiseResolve: number
  valueReads: number
  scopeReads: number
  workspaceIdReads: number
}
const emptyCounters = (): Counters => ({
  bridge: {},
  credential: 0,
  accountWorkspace: 0,
  messageReads: 0,
  regexOps: 0,
  promiseResolve: 0,
  valueReads: 0,
  scopeReads: 0,
  workspaceIdReads: 0,
})

function countedValue<T extends Record<string, unknown>>(value: T, counters: Counters) {
  return new Proxy(value, {
    get(target, property, receiver) {
      if (property === 'kind') counters.valueReads += 1
      if (property === 'scope') {
        counters.scopeReads += 1
        const scope = Reflect.get(target, property, receiver)
        if (scope && typeof scope === 'object')
          return new Proxy(scope as Record<string, unknown>, {
            get(scopeTarget, scopeProperty, scopeReceiver) {
              if (scopeProperty === 'workspaceId') counters.workspaceIdReads += 1
              return Reflect.get(scopeTarget, scopeProperty, scopeReceiver)
            },
          })
        return scope
      }
      return Reflect.get(target, property, receiver)
    },
  })
}

async function withCounters<T>(counters: Counters, run: () => Promise<T>): Promise<T> {
  const originalExec = RegExp.prototype.exec
  const originalTest = RegExp.prototype.test
  const originalResolve = Promise.resolve
  const execSpy = spyOn(RegExp.prototype, 'exec').mockImplementation(function (
    this: RegExp,
    value: string
  ) {
    counters.regexOps += 1
    return originalExec.call(this, value)
  })
  const testSpy = spyOn(RegExp.prototype, 'test').mockImplementation(function (
    this: RegExp,
    value: string
  ) {
    counters.regexOps += 1
    return originalTest.call(this, value)
  })
  const resolveSpy = spyOn(Promise, 'resolve').mockImplementation(function (
    this: PromiseConstructor,
    value?: unknown
  ) {
    counters.promiseResolve += 1
    return originalResolve.call(this, value)
  } as typeof Promise.resolve)
  try {
    return await run()
  } finally {
    execSpy.mockRestore()
    testSpy.mockRestore()
    resolveSpy.mockRestore()
  }
}

function countedShell(counters: Counters) {
  let startupIndex = 0
  const offline = new Error()
  Object.defineProperty(offline, 'message', {
    configurable: true,
    get() {
      counters.messageReads += 1
      return 'unavailable: offline'
    },
  })
  const invoke = async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
    counters.bridge[cmd] = (counters.bridge[cmd] ?? 0) + 1
    if (cmd === 'desktop_identity_startup_scope')
      return countedValue(
        {
          scope: { ...local, workspaceId: WORKSPACES[startupIndex++ % WORKSPACE_COUNT] },
          kind: 'guest',
        },
        counters
      )
    if (cmd === 'desktop_identity_select_workspace')
      return countedValue(
        { scope: { ...local, workspaceId: String(args?.workspaceId) }, kind: 'guest' },
        counters
      )
    if (cmd === 'desktop_identity_use_device_local')
      return countedValue(
        { scope: { ...local, workspaceId: DEVICE_LOCAL_WORKSPACE }, kind: 'guest' },
        counters
      )
    throw new Error(`unexpected ${cmd}`)
  }
  return { invoke, offline }
}

async function measureOperations(scenario: string) {
  const counters = emptyCounters()
  const shell = countedShell(counters)
  const credential = () => {
    counters.credential += 1
    return TEMPORARY
  }
  await withCounters(counters, async () => {
    if (scenario === 'load') {
      for (let index = 0; index < LOAD_COUNT; index += 1) {
        const selector = createDesktopDevScopeSelector({
          credential,
          invoke: shell.invoke as never,
        })
        await selector.selectForStartup()
      }
      return
    }
    if (scenario === 'unchanged refresh') {
      const selector = createDesktopDevScopeSelector({
        credential,
        invoke: shell.invoke as never,
      })
      const first = await selector.selectForStartup()
      for (let index = 0; index < REFRESH_COUNT; index += 1) {
        const next = selector.ensure(first.workspaceId)
        if (next !== selector.ensure(first.workspaceId)) throw new Error('selection not reused')
        await next
      }
      return
    }
    if (scenario === 'update') {
      const selector = createDesktopDevScopeSelector({
        credential,
        invoke: shell.invoke as never,
      })
      await selector.selectForStartup()
      for (let index = 0; index < UPDATE_COUNT; index += 1)
        await selector.select(WORKSPACES[index % WORKSPACE_COUNT])
      return
    }
    if (scenario === 'account update') {
      const accountCredential = () => {
        counters.credential += 1
        return DESKTOP
      }
      const selector = createDesktopDevScopeSelector({
        credential: accountCredential,
        invoke: shell.invoke as never,
        onAccountWorkspace: async () => {
          counters.accountWorkspace += 1
        },
      })
      await selector.selectForStartup()
      for (let index = 0; index < ACCOUNT_UPDATE_COUNT; index += 1)
        await selector.select(WORKSPACES[index % WORKSPACE_COUNT])
      return
    }
    if (scenario === 'selection/action/reset') {
      const selector = createDesktopDevScopeSelector({
        credential,
        invoke: shell.invoke as never,
      })
      await selector.selectForStartup()
      for (let index = 0; index < DEVICE_LOCAL_COUNT; index += 1) await selector.selectDeviceLocal()
      return
    }
    if (scenario === 'refusal fallback') {
      const invoke = async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
        counters.bridge[cmd] = (counters.bridge[cmd] ?? 0) + 1
        if (cmd === 'desktop_identity_select_workspace') throw shell.offline
        if (cmd === 'desktop_identity_use_device_local')
          return countedValue(
            { scope: { ...local, workspaceId: DEVICE_LOCAL_WORKSPACE }, kind: 'guest' },
            counters
          )
        throw new Error(`unexpected ${cmd} ${String(args?.workspaceId)}`)
      }
      const selector = createDesktopDevScopeSelector({
        credential,
        invoke: invoke as never,
      })
      for (let index = 0; index < REFUSAL_COUNT; index += 1)
        await selector.select(WORKSPACES[index % WORKSPACE_COUNT])
      return
    }
    if (scenario === 'mismatch refusal') {
      const invoke = async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
        counters.bridge[cmd] = (counters.bridge[cmd] ?? 0) + 1
        if (cmd === 'desktop_identity_select_workspace') {
          const requested = String(args?.workspaceId)
          return countedValue(
            {
              scope: {
                ...local,
                workspaceId: requested === WORKSPACE_A ? WORKSPACE_B : WORKSPACE_A,
              },
              kind: 'guest',
            },
            counters
          )
        }
        throw new Error(`unexpected ${cmd}`)
      }
      const selector = createDesktopDevScopeSelector({
        credential,
        invoke: invoke as never,
      })
      for (let index = 0; index < MISMATCH_COUNT; index += 1)
        await selector.select(WORKSPACES[index % WORKSPACE_COUNT])
      return
    }
    throw new Error(`unknown scenario ${scenario}`)
  })
  return counters
}

describe('desktop dev scope operation bounds', () => {
  test('load and unchanged refresh perform bounded reads and zero bridge work when unchanged', async () => {
    expect(await measureOperations('load')).toEqual({
      bridge: { desktop_identity_startup_scope: LOAD_COUNT },
      credential: 0,
      accountWorkspace: 0,
      messageReads: 0,
      regexOps: 0,
      promiseResolve: LOAD_COUNT,
      valueReads: LOAD_COUNT,
      scopeReads: LOAD_COUNT,
      workspaceIdReads: LOAD_COUNT,
    })
    expect(await measureOperations('unchanged refresh')).toEqual({
      bridge: { desktop_identity_startup_scope: 1 },
      credential: 0,
      accountWorkspace: 0,
      messageReads: 0,
      regexOps: 0,
      promiseResolve: 1,
      valueReads: 1,
      scopeReads: 1,
      workspaceIdReads: 1,
    })
  })

  test('updates read each shell scope and kind once and avoid regex parsing or extra promise wrappers', async () => {
    expect(await measureOperations('update')).toEqual({
      bridge: {
        desktop_identity_startup_scope: 1,
        desktop_identity_select_workspace: UPDATE_COUNT,
      },
      credential: UPDATE_COUNT,
      accountWorkspace: 0,
      messageReads: 0,
      regexOps: 0,
      promiseResolve: 1,
      valueReads: UPDATE_COUNT + 1,
      scopeReads: UPDATE_COUNT + 1,
      workspaceIdReads: UPDATE_COUNT + 1,
    })
    expect(await measureOperations('account update')).toEqual({
      bridge: {
        desktop_identity_startup_scope: 1,
        desktop_identity_select_workspace: ACCOUNT_UPDATE_COUNT,
      },
      credential: ACCOUNT_UPDATE_COUNT,
      accountWorkspace: ACCOUNT_UPDATE_COUNT,
      messageReads: 0,
      regexOps: 0,
      promiseResolve: 1,
      valueReads: ACCOUNT_UPDATE_COUNT + 1,
      scopeReads: ACCOUNT_UPDATE_COUNT + 1,
      workspaceIdReads: ACCOUNT_UPDATE_COUNT + 1,
    })
  })

  test('local resets, refusal fallbacks and mismatches stay linear with exact bridge and parse bounds', async () => {
    expect(await measureOperations('selection/action/reset')).toEqual({
      bridge: {
        desktop_identity_startup_scope: 1,
        desktop_identity_use_device_local: DEVICE_LOCAL_COUNT,
      },
      credential: 0,
      accountWorkspace: 0,
      messageReads: 0,
      regexOps: 0,
      promiseResolve: DEVICE_LOCAL_COUNT + 1,
      valueReads: DEVICE_LOCAL_COUNT + 1,
      scopeReads: DEVICE_LOCAL_COUNT + 1,
      workspaceIdReads: DEVICE_LOCAL_COUNT + 1,
    })
    expect(await measureOperations('refusal fallback')).toEqual({
      bridge: {
        desktop_identity_select_workspace: REFUSAL_COUNT,
        desktop_identity_use_device_local: REFUSAL_COUNT,
      },
      credential: REFUSAL_COUNT,
      accountWorkspace: 0,
      messageReads: REFUSAL_COUNT,
      regexOps: 0,
      promiseResolve: 0,
      valueReads: REFUSAL_COUNT,
      scopeReads: REFUSAL_COUNT,
      workspaceIdReads: 0,
    })
    expect(await measureOperations('mismatch refusal')).toEqual({
      bridge: { desktop_identity_select_workspace: MISMATCH_COUNT },
      credential: MISMATCH_COUNT,
      accountWorkspace: 0,
      messageReads: 0,
      regexOps: 0,
      promiseResolve: 0,
      valueReads: 0,
      scopeReads: MISMATCH_COUNT,
      workspaceIdReads: MISMATCH_COUNT,
    })
  })
})
