// Startup milestones gate background work: speculative prefetch waits for the first paint, and
// desktop side effects wait for the workspace-ready frame rather than running on module mount.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const previousIdleCallback = globalThis.requestIdleCallback
const previousCancelIdleCallback = globalThis.cancelIdleCallback
let idleCallbacks: Array<() => void> = []
globalThis.requestIdleCallback = ((callback: IdleRequestCallback) => {
  idleCallbacks.push(() => callback({ didTimeout: false, timeRemaining: () => 50 }))
  return idleCallbacks.length
}) as typeof requestIdleCallback

const { openDesktopWorkspaceForStartup } = await import('../src/lib/desktop-workspace-session')

const reported: unknown[] = []
window.__adeaDesktop = {
  invoke: async (command, args) => {
    if (command === 'desktop_startup_marks') reported.push(args)
    return null
  },
  listen: async () => () => undefined,
}

const {
  afterFirstPaint,
  afterWorkspaceReady,
  onWorkspaceReady,
  reportStartupWhenReady,
  whenWorkspaceReady,
} = await import('../src/lib/startup-marks')

afterEach(() => {
  idleCallbacks = []
  reported.length = 0
})

const idleWindow = () =>
  ({
    document: { querySelector: () => null },
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0)
      return 1
    },
  }) as unknown as Window

test('first-paint work waits for the idle slot and respects cancellation', () => {
  const ran: string[] = []
  afterFirstPaint(() => ran.push('kept'))
  const cancel = afterFirstPaint(() => ran.push('cancelled'))
  cancel()
  expect(ran).toEqual([])
  expect(idleCallbacks).toHaveLength(2)
  for (const callback of idleCallbacks.splice(0)) callback()
  expect(ran).toEqual(['kept'])
})

test('afterFirstPaint handles synchronous requestIdleCallback without TDZ error or duplicate timer', async () => {
  const savedIdle = globalThis.requestIdleCallback
  const realTimeout = globalThis.setTimeout
  let scheduledTimers = 0
  globalThis.requestIdleCallback = ((callback: IdleRequestCallback) => {
    callback({ didTimeout: false, timeRemaining: () => 50 })
    return 1
  }) as typeof requestIdleCallback
  globalThis.setTimeout = ((callback, timeout, ...args) => {
    scheduledTimers++
    return realTimeout(callback, timeout, ...args)
  }) as typeof setTimeout
  try {
    let runs = 0
    const cancel = afterFirstPaint(() => {
      runs++
    }, 10)
    expect(runs).toBe(1)
    expect(scheduledTimers).toBe(0)
    cancel()
    await Bun.sleep(20)
    expect(runs).toBe(1)
  } finally {
    globalThis.setTimeout = realTimeout
    globalThis.requestIdleCallback = savedIdle
  }
})

test('empty startup and hidden frames do not indefinitely suppress background startup work', async () => {
  // A first-install or empty-workspace surface need not mount DesktopWorkspace at all.
  // A hidden renderer may mount it without ever receiving an animation frame.
  const realTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((callback, timeout, ...args) =>
    realTimeout(
      callback,
      timeout === 15_000 || timeout === 2_000 ? 1 : timeout,
      ...args
    )) as typeof setTimeout
  try {
    let updates = 0
    let restores = 0
    let cancelled = 0
    const stop = afterWorkspaceReady(() => {
      updates++
    })
    afterWorkspaceReady(() => {
      cancelled++
    })()
    reportStartupWhenReady({
      document: { querySelector: () => null },
      requestAnimationFrame: () => 1,
    } as unknown as Window)
    const pending = await openDesktopWorkspaceForStartup({
      requestIsCurrent: () => true,
      openLocal: async () => true,
      restore: async () => {
        restores++
        return { status: 'unauthenticated' }
      },
      openRestored: async () => {},
      waitForFirstPaint: () => whenWorkspaceReady(),
    })
    expect(restores).toBe(0)
    await Bun.sleep(30)
    // Neither an animation frame nor an idle callback has run; timers were runnable.
    expect({ updates, restores, cancelled }).toEqual({ updates: 1, restores: 1, cancelled: 0 })
    await pending.signedIn
    stop()
    for (const callback of idleCallbacks.splice(0)) callback()
    expect(updates).toBe(1)
    expect(reported).toHaveLength(0)
  } finally {
    globalThis.setTimeout = realTimeout
  }
})

test('disposing before readiness settles the wait without restoring', async () => {
  const controller = new AbortController()
  let restores = 0
  const pending = await openDesktopWorkspaceForStartup({
    requestIsCurrent: () => !controller.signal.aborted,
    openLocal: async () => true,
    restore: async () => {
      restores++
      return { status: 'unauthenticated' }
    },
    openRestored: async () => {},
    waitForFirstPaint: () => whenWorkspaceReady(controller.signal),
  })
  controller.abort()
  const result = await Promise.race([
    pending.signedIn?.then(() => 'settled'),
    Bun.sleep(20).then(() => 'pending'),
  ])
  expect(result).toBe('settled')
  expect(restores).toBe(0)
})

test('afterFirstPaint falls back to setTimeout when requestIdleCallback is unavailable and respects cancellation', async () => {
  const savedIdle = globalThis.requestIdleCallback
  // @ts-expect-error simulating WebKit without requestIdleCallback
  delete globalThis.requestIdleCallback
  try {
    const ran: string[] = []
    afterFirstPaint(() => ran.push('kept'))
    const cancel = afterFirstPaint(() => ran.push('cancelled'))
    cancel()
    expect(ran).toEqual([])
    await Bun.sleep(10)
    expect(ran).toEqual(['kept'])
  } finally {
    globalThis.requestIdleCallback = savedIdle
  }
})

test('workspace-ready listeners and idle side effects wait for the ready frame', async () => {
  const ran: string[] = []
  let ready = false
  onWorkspaceReady(() => {
    ready = true
    ran.push('ready')
  })
  afterWorkspaceReady(() => ran.push('idle'))
  const cancelBeforeIdle = afterWorkspaceReady(() => ran.push('cancelled-before-idle'))
  expect(ready).toBe(false)
  expect(ran).toEqual([])

  const waiting = whenWorkspaceReady().then(() => ran.push('promise'))
  reportStartupWhenReady(idleWindow())
  await waiting
  await Promise.resolve()

  expect(ready).toBe(true)
  expect(ran).toEqual(['ready', 'promise'])
  expect(idleCallbacks).toHaveLength(2)
  cancelBeforeIdle()
  for (const callback of idleCallbacks.splice(0)) callback()
  expect(ran).toEqual(['ready', 'promise', 'idle'])
  expect(reported).toHaveLength(1)

  let late = false
  onWorkspaceReady(() => {
    late = true
  })
  expect(late).toBe(true)

  const preAborted = new AbortController()
  preAborted.abort()
  await whenWorkspaceReady(preAborted.signal)

  let lateIdle = false
  afterWorkspaceReady(() => {
    lateIdle = true
  })
  expect(lateIdle).toBe(false)
  expect(idleCallbacks).toHaveLength(1)
  idleCallbacks.shift()?.()
  expect(lateIdle).toBe(true)
})

test('afterWorkspaceReady yields via fallback timer without requestIdleCallback and respects cancellation', async () => {
  const savedIdle = globalThis.requestIdleCallback
  const realTimeout = globalThis.setTimeout
  const delays: number[] = []
  // @ts-expect-error simulating WebKit without requestIdleCallback
  delete globalThis.requestIdleCallback
  globalThis.setTimeout = ((callback, timeout, ...args) => {
    delays.push(Number(timeout ?? 0))
    return realTimeout(callback, timeout === 150 ? 15 : timeout, ...args)
  }) as typeof setTimeout
  try {
    const readyRan: string[] = []
    const cancelReady = afterWorkspaceReady(() => readyRan.push('cancelled-ready'))
    afterWorkspaceReady(() => readyRan.push('kept-ready'))
    expect(readyRan).toEqual([])
    cancelReady()
    await Bun.sleep(30)
    expect(delays).toContain(150)
    expect(readyRan).toEqual(['kept-ready'])
  } finally {
    globalThis.setTimeout = realTimeout
    globalThis.requestIdleCallback = savedIdle
  }
})

afterAll(async () => {
  if (previousIdleCallback === undefined) delete globalThis.requestIdleCallback
  else globalThis.requestIdleCallback = previousIdleCallback
  if (previousCancelIdleCallback === undefined) delete globalThis.cancelIdleCallback
  else globalThis.cancelIdleCallback = previousCancelIdleCallback
  await GlobalRegistrator.unregister()
})
