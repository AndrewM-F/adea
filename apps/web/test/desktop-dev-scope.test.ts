/*
 * Device workspace scope selection (ADR 0011): the client asks the shell to
 * select a workspace's Dev scope with the credential that proves membership,
 * and the Dev runtime reads the shell scope only AFTER that selection settles.
 * A refusal falls back to the shell's device-local scope, so local Dev needs no
 * account or cloud. A shell scope for another workspace that is not the
 * device-local one keeps Dev unavailable (fail closed) without throwing into
 * the workspace switch.
 */
import { afterEach, describe, expect, jest, test } from 'bun:test'
import { createEffect, createRoot, flush } from 'solid-js'

import type { DesktopShell } from '../src/lib/desktop-bridge'
import { createDesktopDevRuntimeService } from '../src/lib/desktop-dev-runtime'
import { createDesktopDevScopeSelector, devScopeCredential } from '../src/lib/desktop-dev-scope'

const WORKSPACE_A = '00000000-0000-4000-8000-0000000000a1'
const WORKSPACE_B = '00000000-0000-4000-8000-0000000000b2'
const local = {
  accountId: '00000000-0000-4000-8000-000000000001',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const DEVICE_LOCAL_WORKSPACE = '00000000-0000-4000-8000-0000000000ff'
const TEMPORARY = `adea_tmp_${'g'.repeat(43)}`

/** A fake shell bridge that records call order and holds one active scope. */
function fakeShell(options: { refuse?: string; deviceLocal?: 'guest' | 'cloud' | 'absent' } = {}) {
  const calls: string[] = []
  let active = { ...local, workspaceId: '00000000-0000-4000-8000-0000000000ff' }
  let releaseSelect: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    releaseSelect = resolve
  })
  const invoke = async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
    calls.push(cmd)
    if (cmd === 'desktop_identity_select_workspace') {
      await gate
      if (options.refuse) throw new Error(`${options.refuse}: refused by the shell`)
      active = { ...local, workspaceId: String(args?.workspaceId) }
      calls.push('selected')
      return { scope: active, kind: 'device' }
    }
    if (cmd === 'desktop_identity_use_device_local') {
      if (options.deviceLocal === 'absent') throw new Error('unknown command')
      active = { ...local, workspaceId: DEVICE_LOCAL_WORKSPACE }
      return { scope: active, kind: options.deviceLocal ?? 'guest' }
    }
    if (cmd === 'desktop_identity_scope') return active
    throw new Error(`unexpected ${cmd}`)
  }
  const bridge = {
    invoke,
    listen: async () => () => undefined,
    devExecute: async () => ({ ok: true }),
  } as unknown as DesktopShell
  return { bridge, calls, invoke, release: () => releaseSelect?.() }
}

const originalWindow = (globalThis as { window?: unknown }).window
afterEach(() => {
  ;(globalThis as { window?: unknown }).window = originalWindow
})
function install(bridge: DesktopShell) {
  ;(globalThis as { window?: unknown }).window = { __adeaDesktop: bridge }
}

/** A shell whose workspace selection refuses with `code` for the first `refusals` calls. */
function flakyShell(code: string, refusals: number, status?: () => unknown) {
  let selects = 0
  const invoke = async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (cmd === 'desktop_identity_select_workspace') {
      selects += 1
      if (selects <= refusals) throw new Error(`${code}: refused by the shell`)
      return { scope: { ...local, workspaceId: String(args?.workspaceId) }, kind: 'device' }
    }
    if (cmd === 'desktop_identity_scope') return { ...local, workspaceId: WORKSPACE_A }
    if (cmd === 'desktop_dev_runtime_status') {
      if (!status) throw new Error('unknown command')
      return status()
    }
    throw new Error(`unexpected ${cmd}`)
  }
  const bridge = {
    invoke,
    listen: async () => () => undefined,
    devExecute: async () => ({ ok: true }),
  } as unknown as DesktopShell
  return { bridge, invoke, selects: () => selects }
}
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function advanceRetryClock(ms: number) {
  jest.advanceTimersByTime(ms)
  // A retry schedules the next delay only after the async scope bind settles.
  for (let turn = 0; turn < 60; turn += 1) await Promise.resolve()
}
async function until(check: () => boolean, ms = 1_000) {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition never held')
    await settle(5)
  }
}
function serviceFor(shell: ReturnType<typeof flakyShell>, delays: readonly number[]) {
  install(shell.bridge)
  const selector = createDesktopDevScopeSelector({
    credential: () => ({ kind: 'temporary', credential: TEMPORARY }),
    invoke: shell.invoke as never,
  })
  return createDesktopDevRuntimeService({
    scopeSelection: selector.ensure(WORKSPACE_A),
    retrySelection: () => selector.select(WORKSPACE_A),
    retryDelaysMs: delays,
    expectedWorkspaceId: WORKSPACE_A,
  })
}

describe('desktop dev scope selection', () => {
  test('prefers the desktop session and falls back to the guest credential', () => {
    const session = { credential: 'c'.repeat(43), sessionId: 's'.repeat(24), expiresAt: 'x' }
    expect(devScopeCredential(session, TEMPORARY)).toEqual({ kind: 'desktop', session })
    expect(devScopeCredential(undefined, TEMPORARY)).toEqual({
      kind: 'temporary',
      credential: TEMPORARY,
    })
    expect(devScopeCredential(undefined, null)).toBeUndefined()
  })

  test('the runtime re-reads the shell scope only after the selection settles', async () => {
    const shell = fakeShell()
    install(shell.bridge)
    const selector = createDesktopDevScopeSelector({
      credential: () => ({ kind: 'temporary', credential: TEMPORARY }),
      invoke: shell.invoke as never,
    })
    const runtime = createDesktopDevRuntimeService({
      scopeSelection: selector.ensure(WORKSPACE_A),
      expectedWorkspaceId: WORKSPACE_A,
    })
    await Promise.resolve()
    // Nothing reads the scope while the selection is pending.
    expect(shell.calls).toEqual(['desktop_identity_select_workspace'])
    expect(runtime.state()).toMatchObject({ status: 'unavailable' })

    shell.release()
    await runtime.ready
    expect(shell.calls).toEqual([
      'desktop_identity_select_workspace',
      'selected',
      'desktop_identity_scope',
      // Then whether the shell composed its host (an older shell lacking it reads as ready).
      'desktop_dev_runtime_status',
    ])
    expect(runtime.state()).toEqual({ status: 'ready' })
    expect(runtime.preferenceScope?.()).toEqual({ ...local, workspaceId: WORKSPACE_A })

    // `ensure` for the same workspace reuses the selection (no second call);
    // a different workspace selects again.
    await selector.ensure(WORKSPACE_A)
    expect(shell.calls.filter((call) => call === 'desktop_identity_select_workspace')).toHaveLength(
      1
    )
    await selector.ensure(WORKSPACE_B)
    expect(shell.calls.filter((call) => call === 'desktop_identity_select_workspace')).toHaveLength(
      2
    )
  })

  test('a view that rendered before the scope settled reads the runtime as ready afterwards', async () => {
    const shell = fakeShell()
    install(shell.bridge)
    const selector = createDesktopDevScopeSelector({
      credential: () => ({ kind: 'temporary', credential: TEMPORARY }),
      invoke: shell.invoke as never,
    })
    const runtime = createDesktopDevRuntimeService({
      scopeSelection: selector.ensure(WORKSPACE_A),
      expectedWorkspaceId: WORKSPACE_A,
    })
    const seen: string[] = []
    let dispose!: () => void
    createRoot((d) => {
      dispose = d
      createEffect(
        () => runtime.state().status,
        (status) => {
          seen.push(status)
        }
      )
    })
    flush()
    expect(seen).toEqual(['unavailable'])

    shell.release()
    await runtime.ready
    await Promise.resolve()
    dispose()
    // The tracked read fired again: the pane is not left on "runtime unavailable".
    expect(seen.at(-1)).toBe('ready')
  })

  test('a transient refusal at launch is retried and the runtime becomes ready', async () => {
    const shell = flakyShell('unavailable', 2)
    const runtime = serviceFor(shell, [5, 5, 5])
    await runtime.ready
    expect(runtime.state()).toMatchObject({ status: 'unavailable' })

    await until(() => runtime.state().status === 'ready')
    expect(shell.selects()).toBe(3)
    expect(runtime.preferenceScope?.()).toEqual({ ...local, workspaceId: WORKSPACE_A })
  })

  test('a definitive refusal is not retried', async () => {
    const shell = flakyShell('unauthorized', 5)
    const runtime = serviceFor(shell, [5, 5, 5])
    await runtime.ready
    await settle(60)
    expect(shell.selects()).toBe(1)
    expect(runtime.state()).toMatchObject({ status: 'unavailable' })
  })

  test('retries stop after the last delay', async () => {
    jest.useFakeTimers()
    try {
      const shell = flakyShell('unavailable', 100)
      const runtime = serviceFor(shell, [3, 7])
      await runtime.ready
      expect(shell.selects()).toBe(1)

      await advanceRetryClock(2)
      expect(shell.selects()).toBe(1)
      await advanceRetryClock(1)
      expect(shell.selects()).toBe(2)
      await advanceRetryClock(6)
      expect(shell.selects()).toBe(2)
      await advanceRetryClock(1)
      expect(shell.selects()).toBe(3)
      expect(jest.getTimerCount()).toBe(0)
      expect(runtime.state()).toMatchObject({ status: 'unavailable' })
    } finally {
      jest.useRealTimers()
    }
  })

  test('a host the shell could not compose reads as a typed unavailable state with no detail', async () => {
    const secretDetail = 'keychain exploded: /Users/someone/Library/Keychains/login.keychain-db'
    const shell = flakyShell('unavailable', 0, () => ({
      status: 'unavailable',
      reason: 'credential_store_unavailable',
      detail: secretDetail,
    }))
    const runtime = serviceFor(shell, [])
    await runtime.ready
    // The scope is bound (preferences keep working) but the runtime is not usable.
    expect(runtime.preferenceScope?.()).toEqual({ ...local, workspaceId: WORKSPACE_A })
    expect(runtime.state()).toEqual({ status: 'unavailable', reason: 'auth_required' })
    expect(JSON.stringify(runtime.state())).not.toContain('keychain')
  })

  test('a missing keyring piece is passed on as one of four fixed problems, nothing else', async () => {
    for (const problem of [
      'no_session_bus',
      'no_secret_service',
      'keyring_locked',
      'keyring_unknown',
    ]) {
      const shell = flakyShell('unavailable', 0, () => ({
        status: 'unavailable',
        reason: 'credential_store_unavailable',
        keyringProblem: problem,
      }))
      const runtime = serviceFor(shell, [])
      await runtime.ready
      expect(runtime.state()).toEqual({
        status: 'unavailable',
        reason: 'auth_required',
        keyringProblem: problem,
      })
    }
    // Free text in that field is never shown: it reads as no named problem.
    const shell = flakyShell('unavailable', 0, () => ({
      status: 'unavailable',
      keyringProblem: 'dbus said /run/user/1000/bus is gone',
    }))
    const runtime = serviceFor(shell, [])
    await runtime.ready
    expect(runtime.state()).toEqual({ status: 'unavailable', reason: 'auth_required' })
  })

  test('a store the shell could not read is passed on by name', async () => {
    for (const reason of ['corrupt_state', 'unsupported_version']) {
      const shell = flakyShell('unavailable', 0, () => ({ status: 'unavailable', reason }))
      const runtime = serviceFor(shell, [])
      await runtime.ready
      expect(runtime.state()).toEqual({ status: 'unavailable', reason })
    }
  })

  test('a shell without the status command still reads ready', async () => {
    const shell = flakyShell('unavailable', 0)
    const runtime = serviceFor(shell, [])
    await runtime.ready
    expect(runtime.state()).toEqual({ status: 'ready' })
  })

  test('a refused selection falls back to the device-local scope with no account', async () => {
    const shell = fakeShell({ refuse: 'unauthorized' })
    install(shell.bridge)
    shell.release()
    const selector = createDesktopDevScopeSelector({
      credential: () => ({ kind: 'temporary', credential: TEMPORARY }),
      invoke: shell.invoke as never,
    })
    const selection = await selector.select(WORKSPACE_A)
    expect(selection).toMatchObject({ ok: true, kind: 'guest', workspaceId: WORKSPACE_A })

    const runtime = createDesktopDevRuntimeService({
      scopeSelection: Promise.resolve(selection),
      expectedWorkspaceId: WORKSPACE_A,
    })
    await runtime.ready
    expect(runtime.state()).toEqual({ status: 'ready' })
    expect(runtime.preferenceScope?.()).toEqual({ ...local, workspaceId: DEVICE_LOCAL_WORKSPACE })
  })

  test('a shell that cannot return to the device-local scope keeps the typed refusal', async () => {
    for (const deviceLocal of ['absent', 'cloud'] as const) {
      const shell = fakeShell({ refuse: 'unauthorized', deviceLocal })
      install(shell.bridge)
      shell.release()
      const selector = createDesktopDevScopeSelector({
        credential: () => ({ kind: 'temporary', credential: TEMPORARY }),
        invoke: shell.invoke as never,
      })
      const selection = await selector.select(WORKSPACE_A)
      expect(selection).toMatchObject({ ok: false, code: 'unauthorized', workspaceId: WORKSPACE_A })

      const runtime = createDesktopDevRuntimeService({
        scopeSelection: Promise.resolve(selection),
        expectedWorkspaceId: WORKSPACE_A,
      })
      await runtime.ready
      expect(shell.calls).not.toContain('desktop_identity_scope')
      expect(runtime.state()).toMatchObject({ status: 'unavailable' })
      expect(runtime.preferenceScope?.()).toBeUndefined()
    }
  })

  test('no credential still opens the device-local scope', async () => {
    const shell = fakeShell()
    const selector = createDesktopDevScopeSelector({
      credential: () => undefined,
      invoke: shell.invoke as never,
    })
    expect(await selector.select(WORKSPACE_A)).toMatchObject({ ok: true, kind: 'guest' })
    expect(shell.calls).toEqual(['desktop_identity_use_device_local'])
  })

  test('a shell scope for another workspace keeps Dev unavailable', async () => {
    const shell = fakeShell()
    install(shell.bridge)
    shell.release()
    const runtime = createDesktopDevRuntimeService({ expectedWorkspaceId: WORKSPACE_B })
    await runtime.ready
    expect(shell.calls).toEqual(['desktop_identity_scope'])
    expect(runtime.state()).toMatchObject({ status: 'unavailable' })
  })
})

describe('selection generation fencing', () => {
  test.each(['reject', 'resolve'])(
    'a late %s cannot replace a newer selection',
    async (outcome) => {
      let finish!: () => void
      const gate = new Promise<void>((resolve) => {
        finish = resolve
      })
      const calls: string[] = []
      const selector = createDesktopDevScopeSelector({
        credential: () => ({ kind: 'temporary', credential: TEMPORARY }),
        invoke: (async (cmd: string, args?: Record<string, unknown>) => {
          calls.push(cmd)
          const workspaceId = String(args?.workspaceId)
          if (workspaceId === WORKSPACE_A) {
            await gate
            if (outcome === 'reject') throw new Error('unavailable: offline')
          }
          return { scope: { ...local, workspaceId }, kind: 'device' }
        }) as never,
      })
      const old = selector.select(WORKSPACE_A)
      const current = await selector.select(WORKSPACE_B)
      finish()
      expect(await old).toMatchObject({ ok: false, code: 'identity_mismatch' })
      expect(await selector.ensure(WORKSPACE_B)).toEqual(current)
      expect(calls).not.toContain('desktop_identity_use_device_local')
    }
  )

  test('explicit local Home uses the returned scope without consulting cloud credentials', async () => {
    const shell = fakeShell()
    const selector = createDesktopDevScopeSelector({
      credential: () => {
        throw new Error('must not read a cloud credential')
      },
      invoke: shell.invoke as never,
    })
    const selected = await selector.selectDeviceLocal()
    expect(selected).toMatchObject({
      ok: true,
      kind: 'guest',
      scope: { workspaceId: DEVICE_LOCAL_WORKSPACE },
    })
    expect(await selector.ensure(DEVICE_LOCAL_WORKSPACE)).toMatchObject({
      ok: true,
      workspaceId: DEVICE_LOCAL_WORKSPACE,
    })
    expect(shell.calls).toEqual(['desktop_identity_use_device_local'])
  })

  test('a paired cloud identity cannot be presented as local Home', async () => {
    const shell = fakeShell({ deviceLocal: 'cloud' })
    const selector = createDesktopDevScopeSelector({
      credential: () => undefined,
      invoke: shell.invoke as never,
    })
    expect(await selector.selectDeviceLocal()).toMatchObject({
      ok: false,
      code: 'identity_mismatch',
    })
  })

  test.each(['accountId', 'workspaceId', 'runtimeNodeId'] as const)(
    'a changed guest %s fails closed before binding preferences',
    async (field) => {
      const scope = { ...local, workspaceId: DEVICE_LOCAL_WORKSPACE }
      install({
        invoke: async (cmd: string) => {
          if (cmd === 'desktop_identity_scope') return { ...scope, [field]: WORKSPACE_B }
          throw new Error('unexpected command')
        },
        listen: async () => () => undefined,
        devExecute: async () => ({ ok: true }),
      } as unknown as DesktopShell)
      const runtime = createDesktopDevRuntimeService({
        scopeSelection: Promise.resolve({
          ok: true,
          workspaceId: WORKSPACE_A,
          scope,
          kind: 'guest',
        }),
        expectedWorkspaceId: WORKSPACE_A,
        retryDelaysMs: [],
      })
      await runtime.ready
      expect(runtime.state()).toMatchObject({ status: 'unavailable' })
      expect(runtime.preferenceScope?.()).toBeUndefined()
    }
  )
})

test('a shell waiting for room on a full disk is asked again until its runtime starts', async () => {
  const answers: unknown[] = [
    { status: 'unavailable', reason: 'corrupt_state', retrying: true },
    { status: 'unavailable', reason: 'corrupt_state', retrying: true },
    { status: 'ready' },
  ]
  let asked = 0
  install(flakyShell('unused', 0, () => answers[asked++]).bridge)
  const runtime = createDesktopDevRuntimeService({
    expectedWorkspaceId: WORKSPACE_A,
    faultRetryMs: 1,
  })
  await runtime.ready
  expect(runtime.state()).toEqual({
    status: 'unavailable',
    reason: 'corrupt_state',
    waitingForDisk: true,
  })
  await until(() => runtime.state().status === 'ready')
  await settle(10)
  expect(asked).toBe(3)
})

test('startup refuses paired cloud identity and never clears its binding', async () => {
  const calls: string[] = []
  const selector = createDesktopDevScopeSelector({
    credential: () => undefined,
    invoke: async <T>(cmd: string) => {
      calls.push(cmd)
      return { scope: { ...local, workspaceId: WORKSPACE_A }, kind: 'cloud' } as T
    },
  })
  expect(await selector.selectForStartup()).toMatchObject({ ok: false, code: 'identity_mismatch' })
  expect(calls).toEqual(['desktop_identity_startup_scope'])
})
