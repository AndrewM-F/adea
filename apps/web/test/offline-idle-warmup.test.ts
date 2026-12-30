// Offline warmup waits for the browser to be idle, keeps the current page's files first, and
// still runs after a fallback or a failed optional load.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/tasks' })

const { scheduleOfflineWarmup } = await import('../src/lib/offline/account')
const { render } = await import('@solidjs/web')
const { createComponent, flush } = await import('solid-js')
const { Outlet, RouterProvider, createBrowserHistory, createRootRoute, createRoute, createRouter } =
  await import('@tanstack/solid-router')
const { RemoteBackground } = await import('../src/components/remote/offline/remote-background')
const { RemoteShellContext } = await import('../src/components/remote/shell/remote-shell-context')

const origin = 'http://localhost'
const assets = [
  `${origin}/start-assets/index-a.js`,
  `${origin}/start-assets/index-b.js`,
  `${origin}/start-assets/index-c.css`,
]

type GlobalName =
  | 'requestIdleCallback'
  | 'cancelIdleCallback'
  | 'setTimeout'
  | 'clearTimeout'
  | 'caches'

const saved = {
  fetch: globalThis.fetch,
  idle: Object.getOwnPropertyDescriptor(globalThis, 'requestIdleCallback'),
  cancelIdle: Object.getOwnPropertyDescriptor(globalThis, 'cancelIdleCallback'),
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  caches: Object.getOwnPropertyDescriptor(globalThis, 'caches'),
  serviceWorker: Object.getOwnPropertyDescriptor(navigator, 'serviceWorker'),
}
const define = (name: GlobalName, value: unknown) =>
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
const defineNavigator = (name: string, value: unknown) =>
  Object.defineProperty(navigator, name, { configurable: true, value })
const restore = (name: GlobalName, descriptor: PropertyDescriptor | undefined) => {
  if (descriptor) Object.defineProperty(globalThis, name, descriptor)
  else Reflect.deleteProperty(globalThis, name)
}

afterEach(() => {
  globalThis.fetch = saved.fetch
  globalThis.setTimeout = saved.setTimeout
  globalThis.clearTimeout = saved.clearTimeout
  restore('requestIdleCallback', saved.idle)
  restore('cancelIdleCallback', saved.cancelIdle)
  restore('caches', saved.caches)
  if (saved.serviceWorker) defineNavigator('serviceWorker', saved.serviceWorker.value)
  else Reflect.deleteProperty(navigator, 'serviceWorker')
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const tick = (ms = 5) => new Promise<void>((resolve) => setTimeout(resolve, ms))

let idleQueue: { id: number; callback: IdleRequestCallback; timeout?: number }[] = []
let nextIdle = 1
function installIdle() {
  idleQueue = []
  nextIdle = 1
  define('requestIdleCallback', (callback: IdleRequestCallback, options?: IdleRequestOptions) => {
    const id = nextIdle++
    idleQueue.push({ id, callback, timeout: options?.timeout })
    return id
  })
  define('cancelIdleCallback', (id: number) => {
    idleQueue = idleQueue.filter((entry) => entry.id !== id)
  })
}
function fireIdle() {
  const queued = idleQueue
  idleQueue = []
  for (const { callback } of queued) callback({ didTimeout: false, timeRemaining: () => 50 })
}

function installWorker(options: { controller?: object | null; ready?: Promise<unknown> } = {}) {
  const state = { controller: options.controller === undefined ? {} : options.controller }
  let registerCalls = 0
  const container = new EventTarget()
  Object.defineProperties(container, {
    ready: { value: options.ready ?? Promise.resolve({}), configurable: true },
    controller: { get: () => state.controller, configurable: true },
    register: {
      value: async () => {
        registerCalls += 1
        return {}
      },
      configurable: true,
    },
  })
  defineNavigator('serviceWorker', container)
  return { container, state, registerCalls: () => registerCalls }
}

type FetchCall = { url: string; signal?: AbortSignal | null }
function installFetch(options: { failAsset?: string } = {}) {
  const assetCalls: FetchCall[] = []
  let homeCalls = 0
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.startsWith(`${origin}/start-assets/`)) {
      assetCalls.push({ url, signal: init?.signal })
      if (url === options.failAsset) throw new TypeError('Failed to fetch')
      return new Response('code', { headers: { 'content-type': 'text/javascript' } })
    }
    if (new URL(url, origin).pathname === '/home') {
      homeCalls += 1
      return new Response('<html>home</html>', {
        headers: { 'content-type': 'text/html' },
      })
    }
    return new Response('', { status: 503 })
  }) as unknown as typeof fetch
  const cachePuts: string[] = []
  define('caches', {
    open: async () => ({
      put: async (key: string | Request) => {
        cachePuts.push(typeof key === 'string' ? key : key.url)
      },
      match: async () => undefined,
      delete: async () => false,
      keys: async () => [],
    }),
  })
  return { assetCalls, homeCalls: () => homeCalls, cachePuts }
}

const entries = (names: readonly string[]) =>
  names.map((name) => ({ name })) as unknown as PerformanceEntryList

function mountBackground() {
  const root = createRootRoute({
    component: () =>
      createComponent(RemoteShellContext, {
        value: { setNavBadge: () => undefined } as never,
        get children() {
          return [createComponent(RemoteBackground, {}), createComponent(Outlet, {})]
        },
      }),
  })
  const page = (path: string) =>
    createRoute({ getParentRoute: () => root, path, component: () => null })
  const router = createRouter({
    routeTree: root.addChildren([
      page('/home'),
      page('/agents'),
      page('/tasks'),
      page('/machines'),
      page('/connections'),
      page('/settings'),
    ]),
    history: createBrowserHistory(),
  })
  const preloads: string[] = []
  const original = router.preloadRoute.bind(router)
  router.preloadRoute = async (options: Parameters<typeof router.preloadRoute>[0]) => {
    preloads.push(String((options as { to?: unknown })?.to))
    return original(options).catch(() => undefined)
  }
  const dispose = render(
    () => createComponent(RouterProvider, { router: router as never }),
    document.createElement('div')
  )
  flush()
  return { dispose, preloads }
}

test('current page files warm at the first idle moment; other pages wait for a later one', async () => {
  installIdle()
  installWorker()
  const performanceSpy = spyOn(performance, 'getEntriesByType').mockReturnValue(entries(assets))
  const { assetCalls, homeCalls, cachePuts } = installFetch()
  const preloads: number[] = []
  const stop = scheduleOfflineWarmup(async () => {
    preloads.push(1)
  })
  try {
    await tick()
    expect(idleQueue).toHaveLength(1)
    expect(assetCalls).toEqual([])
    expect(preloads).toEqual([])
    expect(homeCalls()).toBe(0)
    expect(cachePuts).toEqual([])

    fireIdle()
    await tick()
    expect(assetCalls.map(({ url }) => url)).toEqual(assets)
    expect(preloads).toEqual([])
    expect(homeCalls()).toBe(0)
    expect(idleQueue).toHaveLength(1)

    fireIdle()
    await tick()
    expect(preloads).toEqual([1])
    expect(homeCalls()).toBe(1)
    expect(cachePuts).toEqual([`${origin}/home`])

    // One warmup per mount: nothing is queued or repeated afterwards.
    fireIdle()
    await tick()
    expect(idleQueue).toEqual([])
    expect(assetCalls).toHaveLength(assets.length)
    expect(preloads).toEqual([1])
    expect(homeCalls()).toBe(1)
  } finally {
    stop()
    performanceSpy.mockRestore()
  }
})

test('unmount cancels pending and in-flight warmup work', async () => {
  installIdle()
  installWorker()
  const performanceSpy = spyOn(performance, 'getEntriesByType').mockReturnValue(entries(assets))
  const { assetCalls, homeCalls } = installFetch()
  const preloads: number[] = []
  try {
    const stopped = scheduleOfflineWarmup(async () => {
      preloads.push(1)
    })
    await tick()
    expect(idleQueue).toHaveLength(1)
    stopped()
    expect(idleQueue).toEqual([])
    fireIdle()
    await tick()
    expect(assetCalls).toEqual([])
    expect(preloads).toEqual([])

    const running = scheduleOfflineWarmup(async () => {
      preloads.push(2)
    })
    await tick()
    fireIdle()
    await tick()
    expect(assetCalls).toHaveLength(assets.length)
    expect(assetCalls.every(({ signal }) => signal && !signal.aborted)).toBe(true)
    expect(idleQueue).toHaveLength(1)
    running()
    expect(idleQueue).toEqual([])
    expect(assetCalls.every(({ signal }) => signal?.aborted)).toBe(true)
    fireIdle()
    await tick()
    expect(preloads).toEqual([])
    expect(homeCalls()).toBe(0)
  } finally {
    performanceSpy.mockRestore()
  }
})

test('waiting for the worker to take over can be cancelled', async () => {
  installIdle()
  const worker = installWorker({ controller: null })
  const performanceSpy = spyOn(performance, 'getEntriesByType').mockReturnValue(entries(assets))
  const { assetCalls } = installFetch()
  const stop = scheduleOfflineWarmup(async () => undefined)
  try {
    await tick()
    expect(idleQueue).toEqual([])
    stop()
    worker.state.controller = {}
    worker.container.dispatchEvent(new Event('controllerchange'))
    await tick()
    expect(idleQueue).toEqual([])
    expect(assetCalls).toEqual([])
  } finally {
    stop()
    performanceSpy.mockRestore()
  }
})

test('without requestIdleCallback warmup falls back to bounded timers and keeps Home after failures', async () => {
  Reflect.deleteProperty(globalThis, 'requestIdleCallback')
  Reflect.deleteProperty(globalThis, 'cancelIdleCallback')
  const timers = new Map<number, { run: () => void; delay: number }>()
  let nextTimer = 1
  const fallbackDelays: number[] = []
  const realSetTimeout = saved.setTimeout
  const realClearTimeout = saved.clearTimeout
  define('setTimeout', (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === 1_000 || ms === 2_000) {
      const id = nextTimer++
      timers.set(id, { run: () => fn(...args), delay: ms })
      fallbackDelays.push(ms)
      return id
    }
    return realSetTimeout(fn, ms, ...args)
  })
  define('clearTimeout', (id: number) => {
    if (timers.delete(id)) return
    realClearTimeout(id)
  })
  installWorker()
  const performanceSpy = spyOn(performance, 'getEntriesByType').mockReturnValue(entries(assets))
  const { assetCalls, homeCalls, cachePuts } = installFetch({ failAsset: assets[1] })
  const preloads: number[] = []
  const stop = scheduleOfflineWarmup(async () => {
    preloads.push(1)
    throw new Error('route chunk failed')
  })
  try {
    await tick()
    expect(assetCalls).toEqual([])
    expect(fallbackDelays).toEqual([1_000])

    const [current] = timers.entries()
    timers.delete(current[0])
    current[1].run()
    await tick()
    expect(assetCalls.map(({ url }) => url)).toEqual(assets)
    expect(fallbackDelays).toEqual([1_000, 2_000])

    const [deferred] = timers.entries()
    timers.delete(deferred[0])
    deferred[1].run()
    await tick()
    expect(preloads).toEqual([1])
    expect(homeCalls()).toBe(1)
    expect(cachePuts).toEqual([`${origin}/home`])
  } finally {
    stop()
    performanceSpy.mockRestore()
  }
})

test('RemoteBackground registers the worker promptly and leaves warmup until idle', async () => {
  installIdle()
  const worker = installWorker()
  const performanceSpy = spyOn(performance, 'getEntriesByType').mockReturnValue(entries(assets))
  const { assetCalls, homeCalls, cachePuts } = installFetch()
  const { dispose, preloads } = mountBackground()
  try {
    await tick(20)
    expect(worker.registerCalls()).toBe(1)
    expect(assetCalls).toEqual([])
    expect(preloads).toEqual([])
    expect(homeCalls()).toBe(0)
    expect(cachePuts).toEqual([])
    expect(idleQueue).toHaveLength(1)

    fireIdle()
    await tick(20)
    expect(assetCalls.map(({ url }) => url)).toEqual(assets)
    expect(preloads).toEqual([])
    expect(homeCalls()).toBe(0)
    expect(idleQueue).toHaveLength(1)

    fireIdle()
    await tick(20)
    expect(preloads.toSorted()).toEqual([
      '/agents',
      '/connections',
      '/home',
      '/machines',
      '/settings',
    ])
    expect(homeCalls()).toBe(1)
    expect(cachePuts).toEqual([`${origin}/home`])

    fireIdle()
    await tick(20)
    expect(assetCalls).toHaveLength(assets.length)
    expect(preloads).toHaveLength(5)
    expect(homeCalls()).toBe(1)
  } finally {
    dispose()
    performanceSpy.mockRestore()
  }
})

test('unmounting RemoteBackground cancels pending warmup', async () => {
  installIdle()
  installWorker()
  const performanceSpy = spyOn(performance, 'getEntriesByType').mockReturnValue(entries(assets))
  const { assetCalls, homeCalls, cachePuts } = installFetch()
  const { dispose, preloads } = mountBackground()
  try {
    await tick(20)
    expect(idleQueue).toHaveLength(1)
    dispose()
    expect(idleQueue).toEqual([])
    fireIdle()
    await tick(30)
    expect(assetCalls).toEqual([])
    expect(preloads).toEqual([])
    expect(homeCalls()).toBe(0)
    expect(cachePuts).toEqual([])
  } finally {
    performanceSpy.mockRestore()
  }
})
