// Hermetic performance and contract tests for the browser-safe desktop platform services.
// The bridge, timers, and payloads are doubles: no browser, shell, or server is involved.
import { afterEach, describe, expect, test } from 'bun:test'
import { defaultWorkspacePreferences } from '@adea-ai/workspace-ui/platform'
import {
  chooseWindowTransparency,
  registerWindowOpacityService,
  windowOpacitySnapshot,
} from '@adea-ai/workspace-ui/window-opacity'
import {
  desktopAppIconService,
  desktopCapabilityProvider,
  desktopCompletionSoundService,
  desktopDeviceSyncService,
  desktopLoginItemService,
  desktopNotificationPermissionService,
  desktopSettingsProvider,
  desktopWindowCaptureReviewService,
  desktopWindowCaptureService,
  registerDesktopWindowOpacity,
  watchWindowCapture,
  type WindowCaptureState,
} from '../src/lib/desktop-platform-services'

type Handler = (payload: unknown) => void

type InvokeCall = Readonly<{ command: string; args: Record<string, unknown> | undefined }>

type BridgeOptions = Readonly<{
  invoke?: (command: string, args?: Record<string, unknown>) => unknown
  listen?: (event: string, handler: Handler) => Promise<() => void>
}>

function createBridge(options: BridgeOptions = {}) {
  const calls: InvokeCall[] = []
  const handlers = new Map<string, Set<Handler>>()
  let listenCalls = 0
  let cleanupCalls = 0

  const bridge = {
    async invoke(command: string, args?: Record<string, unknown>) {
      calls.push({ command, args })
      return options.invoke?.(command, args)
    },
    listen(event: string, handler: Handler) {
      listenCalls += 1
      if (options.listen) return options.listen(event, handler)
      let set = handlers.get(event)
      if (!set) handlers.set(event, (set = new Set()))
      set.add(handler)
      return Promise.resolve(() => {
        cleanupCalls += 1
        set!.delete(handler)
      })
    },
  }

  return {
    bridge,
    calls,
    handlers,
    get listenCalls() {
      return listenCalls
    },
    get cleanupCalls() {
      return cleanupCalls
    },
    emit(event: string, payload: unknown) {
      const set = handlers.get(event)
      if (!set) return
      for (const handler of set) handler({ payload })
    },
    handler(event: string): Handler {
      const handler = [...(handlers.get(event) ?? [])][0]
      if (!handler) throw new Error(`No handler registered for ${event}`)
      return handler
    },
  }
}

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
const originalSetTimeout = globalThis.setTimeout
const originalClearTimeout = globalThis.clearTimeout

function installBridge(bridge: unknown) {
  const existing = (globalThis as { window?: Record<string, unknown> }).window
  if (existing) {
    Reflect.set(existing, '__adeaDesktop', bridge)
  } else {
    Reflect.set(globalThis, 'window', { __adeaDesktop: bridge })
  }
}

function removeBridge() {
  const existing = (globalThis as { window?: Record<string, unknown> }).window
  if (existing) Reflect.deleteProperty(existing, '__adeaDesktop')
}

afterEach(() => {
  registerWindowOpacityService(undefined)
  restoreTimers()
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
  else Reflect.deleteProperty(globalThis, 'window')
})

const microtasks = async (count = 20) => {
  for (let index = 0; index < count; index += 1) await Promise.resolve()
}

async function waitUntil(check: () => boolean, message: string, maxTicks = 200) {
  for (let index = 0; index < maxTicks; index += 1) {
    if (check()) return
    await Promise.resolve()
  }
  if (!check()) throw new Error(message)
}

type FakeTimer = Readonly<{ callback: () => void; delay: number }>
let fakeTimers:
  | {
      scheduled: Map<number, FakeTimer>
      setCalls: number
      clearCalls: number
      clearedActive: number
      restore: () => void
    }
  | undefined

function useFakeTimers() {
  const scheduled = new Map<number, FakeTimer>()
  let nextId = 1
  let setCalls = 0
  let clearCalls = 0
  let clearedActive = 0
  globalThis.setTimeout = ((handler: TimerHandler, delay?: number) => {
    const id = nextId++
    setCalls += 1
    scheduled.set(id, {
      callback: typeof handler === 'function' ? (handler as () => void) : () => undefined,
      delay: delay ?? 0,
    })
    return id as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    clearCalls += 1
    if (typeof id === 'number' && scheduled.delete(id)) clearedActive += 1
  }) as typeof clearTimeout
  const state = {
    scheduled,
    get setCalls() {
      return setCalls
    },
    get clearCalls() {
      return clearCalls
    },
    get clearedActive() {
      return clearedActive
    },
    restore() {
      if (fakeTimers === state) restoreTimers()
    },
  }
  fakeTimers = state
  return state
}

function restoreTimers() {
  globalThis.setTimeout = originalSetTimeout
  globalThis.clearTimeout = originalClearTimeout
  fakeTimers = undefined
}

const opacitySnapshot = Object.freeze({
  choice: 'system',
  system: null,
  systemSource: null,
  effective: 'transparent',
  transparency: 0.9,
  glass: 0.75,
  available: true,
  layers: false,
  focused: true,
})

function preferencesBridge() {
  let revisionNumber = 1
  const revision = () =>
    `00000000-0000-4000-8000-${(revisionNumber++).toString(16).padStart(12, '0')}`
  let stored: Record<string, unknown> = { ...defaultWorkspacePreferences }
  const harness = createBridge({
    async invoke(command, args) {
      if (command === 'window_opacity_snapshot') return opacitySnapshot
      if (command === 'desktop_preferences_snapshot')
        return { revision: revision(), preferences: stored }
      if (command === 'desktop_preferences_compare_save') {
        if (typeof args?.revision !== 'string' || args.revision.length === 0)
          throw new Error('missing revision')
        stored = args.preferences as Record<string, unknown>
        return { updated: true, revision: revision() }
      }
      if (command === 'desktop_preferences_fence')
        return { revision: revision(), preferences: stored }
      return undefined
    },
  })
  return Object.assign(harness, { stored: () => stored })
}

describe('watchWindowCapture operation bounds', () => {
  test('reads each payload field once, copies only contract fields, and clears on unwatch', async () => {
    const harness = createBridge()
    installBridge(harness.bridge)
    const states: WindowCaptureState[] = []
    const dispose = watchWindowCapture((state) => states.push(state))
    await waitUntil(() => harness.listenCalls === 1, 'capture listener was not registered')
    const handler = harness.handler('desktop-window-capture-state')

    let reads = 0
    let ownKeys = 0
    const target: Record<string, unknown> = {
      capturing: true,
      windowId: 'popout-1',
      origin: 'shortcut',
      status: 'empty',
    }
    for (let index = 0; index < 2048; index += 1) target[`unrelated${index}`] = `value-${index}`
    const payload = new Proxy(target, {
      get(inner, property, receiver) {
        if (typeof property === 'string') reads += 1
        return Reflect.get(inner, property, receiver)
      },
      ownKeys(inner) {
        ownKeys += 1
        return Reflect.ownKeys(inner)
      },
    })
    const event = { payload }
    for (let index = 0; index < 1000; index += 1) handler(event)

    expect(states).toHaveLength(1000)
    // Four contract fields per event; the 2048 extra fields are never read or enumerated.
    expect(reads).toBe(4000)
    expect(ownKeys).toBe(0)
    expect(Object.keys(states[0]!)).toEqual(['capturing', 'windowId', 'origin', 'status'])
    expect(Object.getPrototypeOf(states[0]!)).toBe(Object.prototype)
    expect(states[0]).toEqual({
      capturing: true,
      windowId: 'popout-1',
      origin: 'shortcut',
      status: 'empty',
    })

    target.capturing = false
    target.windowId = 42
    target.origin = 'settings'
    delete target.status
    handler(event)
    expect(states.at(-1)).toEqual({ capturing: false, windowId: 'main', origin: 'settings' })
    expect(Object.keys(states.at(-1)!)).toEqual(['capturing', 'windowId', 'origin'])
    expect(reads).toBe(4004)

    target.capturing = 'yes'
    handler(event)
    handler({ payload: null })
    handler(null)
    expect(states).toHaveLength(1001)
    expect(reads).toBe(4005)

    dispose()
    handler(event)
    expect(reads).toBe(4005)
    expect(states).toHaveLength(1001)
    expect(harness.cleanupCalls).toBe(1)
    expect(harness.handlers.get('desktop-window-capture-state')?.size ?? 0).toBe(0)
  })

  test('disposes a late subscription and ignores a rejected listen', async () => {
    let resolveListen: ((dispose: () => void) => void) | undefined
    const harness = createBridge({
      listen: (_event, _handler) =>
        new Promise((resolve) => {
          resolveListen = resolve
        }),
    })
    installBridge(harness.bridge)
    let cleanup = 0
    const dispose = watchWindowCapture(() => undefined)
    await waitUntil(() => resolveListen !== undefined, 'listen was not called')
    dispose()
    resolveListen!(() => {
      cleanup += 1
    })
    await microtasks()
    expect(cleanup).toBe(1)

    const rejecting = createBridge({
      listen: () => Promise.reject(new Error('bridge refused')),
    })
    installBridge(rejecting.bridge)
    const disposeRejected = watchWindowCapture(() => undefined)
    await microtasks()
    expect(() => disposeRejected()).not.toThrow()
  })
})

describe('registerDesktopWindowOpacity operation bounds', () => {
  test('registers once per cycle and disposes each listener and timer', async () => {
    const harness = preferencesBridge()
    installBridge(harness.bridge)
    for (let cycle = 1; cycle <= 100; cycle += 1) {
      const dispose = registerDesktopWindowOpacity()
      await waitUntil(
        () =>
          harness.listenCalls === cycle &&
          harness.calls.filter((call) => call.command === 'window_opacity_snapshot').length ===
            cycle,
        `cycle ${cycle} did not register its listener and snapshot`
      )
      await microtasks(5)
      harness.emit('window-opacity-changed', opacitySnapshot)
      dispose()
      await waitUntil(() => harness.cleanupCalls === cycle, `cycle ${cycle} did not unlisten`)
    }
    expect(harness.listenCalls).toBe(100)
    expect(harness.cleanupCalls).toBe(100)
    expect(harness.calls.map((call) => call.command)).toEqual(
      Array.from({ length: 100 }, () => 'window_opacity_snapshot')
    )
    expect(harness.handlers.get('window-opacity-changed')?.size ?? 0).toBe(0)
  })

  test('a slider burst schedules one rest timer per step, saves once, and clears on dispose', async () => {
    const harness = preferencesBridge()
    installBridge(harness.bridge)
    const dispose = registerDesktopWindowOpacity()
    await waitUntil(
      () =>
        harness.listenCalls === 1 &&
        harness.calls.filter((call) => call.command === 'window_opacity_snapshot').length === 1,
      'opacity service did not register'
    )
    await microtasks(5)
    harness.emit('window-opacity-changed', opacitySnapshot)
    expect(windowOpacitySnapshot()).toBeDefined()

    const timers = useFakeTimers()
    try {
      const steps = 2000
      for (let index = 0; index < steps; index += 1) {
        chooseWindowTransparency(index === steps - 1 ? 0.8 : 0.5 + ((index % 500) / 500) * 0.2)
      }
      expect(timers.setCalls).toBe(steps)
      expect(timers.scheduled.size).toBe(1)
      expect(timers.clearedActive).toBe(steps - 1)
      expect(timers.clearCalls).toBe(steps)
      const rest = [...timers.scheduled.values()][0]!
      expect(rest.delay).toBe(120)
      timers.scheduled.clear()
      timers.restore()
      rest.callback()
    } finally {
      timers.restore()
    }

    await desktopSettingsProvider.whenSettled()
    const saves = harness.calls.filter(
      (call) => call.command === 'desktop_preferences_compare_save'
    )
    expect(saves).toHaveLength(1)
    expect(harness.calls.map((call) => call.command)).toEqual([
      'window_opacity_snapshot',
      'desktop_preferences_snapshot',
      'desktop_preferences_compare_save',
    ])
    expect(harness.stored().windowTransparency).toBe(0.8)
    dispose()
    expect(harness.cleanupCalls).toBe(1)
  })

  test('disposing before the rest saves clears the pending timer without a write', async () => {
    const harness = preferencesBridge()
    installBridge(harness.bridge)
    const dispose = registerDesktopWindowOpacity()
    await waitUntil(
      () =>
        harness.listenCalls === 1 &&
        harness.calls.filter((call) => call.command === 'window_opacity_snapshot').length === 1,
      'opacity service did not register'
    )
    await microtasks(5)
    harness.emit('window-opacity-changed', opacitySnapshot)
    const timers = useFakeTimers()
    try {
      chooseWindowTransparency(0.8)
      expect(timers.scheduled.size).toBe(1)
      dispose()
      expect(timers.clearedActive).toBe(1)
      expect(timers.scheduled.size).toBe(0)
      timers.restore()
    } finally {
      timers.restore()
    }
    await microtasks()
    expect(
      harness.calls.filter((call) => call.command === 'desktop_preferences_compare_save')
    ).toHaveLength(0)
    expect(harness.cleanupCalls).toBe(1)
  })

  test('tolerates a missing desktop bridge without throwing', async () => {
    removeBridge()
    let dispose: (() => void) | undefined
    expect(() => {
      dispose = registerDesktopWindowOpacity()
    }).not.toThrow()
    await microtasks(30)
    expect(() => dispose?.()).not.toThrow()
  })
})

describe('desktop service action contracts', () => {
  test('dispatch once with exact arguments, large payload identity, and no scans or JSON', async () => {
    const calls: InvokeCall[] = []
    const harness = createBridge({
      async invoke(command, args) {
        calls.push({ command, args })
        return command === 'desktop_app_icon_apply' ? { applied: true } : undefined
      },
    })
    installBridge(harness.bridge)
    const settings = Object.freeze({
      enabled: true,
      ...Object.fromEntries(
        Array.from({ length: 2048 }, (_, index) => [`extra${index}`, `value-${index}`] as const)
      ),
    })
    const captureId = 'capture-'.padEnd(512, 'x')

    const arrayMethods = [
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
    const originalArray = new Map<string, AnyFunction>()
    let arrayOps = 0
    for (const name of arrayMethods) {
      const method = (Array.prototype as any)[name] as AnyFunction
      originalArray.set(name, method)
      ;(Array.prototype as any)[name] = function (this: unknown[], ...args: unknown[]) {
        arrayOps += 1
        return method.apply(this, args)
      }
    }
    const originalParse = JSON.parse
    const originalStringify = JSON.stringify
    let jsonOps = 0
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      jsonOps += 1
      return originalParse(...args)
    }) as typeof JSON.parse
    JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
      jsonOps += 1
      return originalStringify(...args)
    }) as typeof JSON.stringify
    try {
      for (let round = 1; round <= 100; round += 1) {
        const outcomes = await Promise.all([
          desktopCapabilityProvider.snapshot({
            force: round % 2 === 0,
            token: 'must-not-forward',
          } as never),
          desktopAppIconService.apply('dark'),
          desktopLoginItemService.status(),
          desktopLoginItemService.setEnabled(true),
          desktopWindowCaptureService.status(),
          desktopWindowCaptureService.setSettings(settings as never),
          desktopWindowCaptureService.captureNow(),
          desktopWindowCaptureService.cancel(),
          desktopWindowCaptureService.openPermissionSettings(),
          desktopWindowCaptureReviewService.take(captureId),
          desktopWindowCaptureReviewService.discard(captureId),
          desktopNotificationPermissionService.status(),
          desktopNotificationPermissionService.openSettings(),
          desktopNotificationPermissionService.sendTest(),
          desktopCompletionSoundService.preview('chime'),
          desktopCompletionSoundService.status(),
          desktopCompletionSoundService.chooseCustom(),
          desktopDeviceSyncService.status(),
          desktopDeviceSyncService.setKind('everything', true),
          desktopDeviceSyncService.syncNow(),
          desktopDeviceSyncService.deleteCopy(),
          desktopDeviceSyncService.synced.refresh(),
          desktopDeviceSyncService.synced.open(captureId),
          desktopDeviceSyncService.synced.download(captureId),
        ])
        expect(outcomes[1]).toBe(true)
      }
    } finally {
      for (const [name, method] of originalArray) (Array.prototype as any)[name] = method
      JSON.parse = originalParse
      JSON.stringify = originalStringify
    }

    expect(arrayOps).toBe(0)
    expect(jsonOps).toBe(0)
    expect(harness.calls).toHaveLength(100 * 24)
    for (let round = 0; round < 100; round += 1) {
      const batch = calls.slice(round * 24, round * 24 + 24)
      expect(batch[0]).toEqual({
        command: 'capability_snapshot',
        args: { force: round % 2 === 1 },
      })
      expect(batch[1]).toEqual({ command: 'desktop_app_icon_apply', args: { variant: 'dark' } })
      expect(batch[2]).toEqual({ command: 'login_item_status', args: undefined })
      expect(batch[3]).toEqual({ command: 'login_item_set', args: { enabled: true } })
      expect(batch[4]).toEqual({ command: 'desktop_window_capture_status', args: undefined })
      expect(batch[5]!.command).toBe('desktop_window_capture_settings_set')
      expect(batch[5]!.args).toBe(settings)
      expect(batch[8]).toEqual({
        command: 'desktop_permissions_open_settings',
        args: { permissionId: 'screen_recording' },
      })
      expect(batch[9]).toEqual({
        command: 'desktop_window_capture_take',
        args: { captureId },
      })
      expect(batch[10]).toEqual({
        command: 'desktop_window_capture_discard',
        args: { captureId },
      })
      expect(batch[12]).toEqual({ command: 'notifications_open_settings', args: undefined })
      expect(batch[14]).toEqual({ command: 'completion_sound_preview', args: { sound: 'chime' } })
      expect(batch[17]).toEqual({ command: 'device_sync_status', args: undefined })
      expect(batch[18]).toEqual({
        command: 'device_sync_set_kind',
        args: { kind: 'everything', enabled: true },
      })
      expect(batch[21]).toEqual({ command: 'device_sync_synced_refresh', args: undefined })
      expect(batch[22]).toEqual({ command: 'device_sync_synced_open', args: { id: captureId } })
      expect(batch[23]).toEqual({
        command: 'device_sync_synced_download',
        args: { id: captureId },
      })
    }
    expect(Object.isFrozen(desktopWindowCaptureService)).toBe(true)
    expect(Object.isFrozen(desktopDeviceSyncService.synced)).toBe(true)
    expect(Object.isFrozen(desktopSettingsProvider)).toBe(true)
  })
})
