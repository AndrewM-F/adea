// Core offline warmup is ready without waiting for idle; optional routes remain deferred.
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
      page('/agents/$workspaceId/$conversationId'),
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

test('core assets and Home warm once the worker controls the page; optional pages wait for idle', async () => {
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
    expect(assetCalls.map(({ url }) => url)).toEqual(assets)
    expect(preloads).toEqual([])
    expect(homeCalls()).toBe(1)
    expect(cachePuts).toEqual([`${origin}/home`])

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
    // Cancel even before control resolves.
    stopped()
    await tick()
    expect(idleQueue).toEqual([])
    expect(assetCalls).toEqual([])
    expect(preloads).toEqual([])

    const running = scheduleOfflineWarmup(async () => {
      preloads.push(2)
    })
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
    expect(homeCalls()).toBe(1)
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
    expect(assetCalls.map(({ url }) => url)).toEqual(assets)
    expect(homeCalls()).toBe(1)
    expect(fallbackDelays).toEqual([2_000])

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

test('RemoteBackground registers promptly, keeps Home and current assets, and defers optional routes', async () => {
  installIdle()
  const worker = installWorker()
  const performanceSpy = spyOn(performance, 'getEntriesByType').mockReturnValue(entries(assets))
  const { assetCalls, homeCalls, cachePuts } = installFetch()
  const { dispose, preloads } = mountBackground()
  try {
    await tick(20)
    expect(worker.registerCalls()).toBe(1)
    expect(assetCalls.map(({ url }) => url)).toEqual(assets)
    expect(preloads).toEqual(['/home'])
    expect(homeCalls()).toBe(1)
    expect(cachePuts).toEqual([`${origin}/home`])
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

test('a page opened inside an offline route still keeps that route', async () => {
  installIdle()
  installWorker()
  const performanceSpy = spyOn(performance, 'getEntriesByType').mockReturnValue(entries(assets))
  installFetch()
  window.history.replaceState(null, '', '/agents/w/c')
  const { dispose, preloads } = mountBackground()
  try {
    await tick(20)
    fireIdle()
    await tick(20)
    // A conversation is another file than the list it was opened from.
    expect(preloads).toContain('/agents')
  } finally {
    dispose()
    window.history.replaceState(null, '', '/tasks')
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
    expect(assetCalls).toHaveLength(assets.length)
    expect(preloads).toEqual(['/home'])
    expect(homeCalls()).toBe(1)
    expect(cachePuts).toEqual([`${origin}/home`])
  } finally {
    performanceSpy.mockRestore()
  }
})

test('a fresh controlled page keeps core files and Home fallback before optional idle work runs', async () => {
  installIdle()
  installWorker()
  const performanceSpy = spyOn(performance, 'getEntriesByType').mockReturnValue(entries(assets))
  const { answerDocument, answerFile } = await import('../src/service-worker/shell')
  const cachesByName = new Map<string, Map<string, Response>>()
  define('caches', {
    open: async (name: string) => {
      let kept = cachesByName.get(name)
      if (!kept) cachesByName.set(name, (kept = new Map()))
      return {
        put: async (key: string, response: Response) => {
          kept!.set(key, response.clone())
        },
        match: async (key: string) => kept!.get(key)?.clone(),
        delete: async (key: string) => kept!.delete(key),
        keys: async () => [...kept!.keys()].map((url) => ({ url })),
      }
    },
  })
  const assetReads: string[] = []
  let online = true
  const environment = {
    origin,
    caches: globalThis.caches,
    fetch: async (request: Request) => {
      if (!online) throw new TypeError('offline')
      assetReads.push(request.url)
      const response = new Response('script')
      const clone = response.clone.bind(response)
      Object.defineProperty(response, 'type', { value: 'basic' })
      Object.defineProperty(response, 'clone', { value: clone })
      return response
    },
  }
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url === '/home') {
      if (!online) throw new TypeError('offline')
      return new Response('<html>Home frame</html>')
    }
    return answerFile(environment, new Request(url), 'hashed-file')
  }) as typeof fetch
  const optional: number[] = []
  const stop = scheduleOfflineWarmup(async () => {
    optional.push(1)
  })
  try {
    await tick(50)
    online = false
    const response = await answerDocument(environment, new Request(`${origin}/tasks`))
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(`${origin}/home?open=%2Ftasks`)
    const file = await answerFile(environment, new Request(assets[0]!), 'hashed-file')
    expect(await file.text()).toBe('script')
    expect(assetReads).toEqual(assets)
    expect(optional).toEqual([])
    fireIdle()
    await tick()
    expect(optional).toEqual([1])
  } finally {
    stop()
    performanceSpy.mockRestore()
  }
})

test('hidden offline warmup failures leave the kept Home intact and can be cancelled', async () => {
  installIdle()
  installWorker()
  const savedVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
  const performanceSpy = spyOn(performance, 'getEntriesByType').mockReturnValue(entries(assets))
  const kept = new Map([[`${origin}/home`, new Response('previous Home')]])
  define('caches', {
    open: async () => ({
      put: async (key: string, response: Response) => {
        kept.set(key, response.clone())
      },
      match: async (key: string) => kept.get(key)?.clone(),
    }),
  })
  globalThis.fetch = (async () => {
    throw new TypeError('offline')
  }) as typeof fetch
  const optional: number[] = []
  const stop = scheduleOfflineWarmup(async () => {
    optional.push(1)
    throw new TypeError('offline')
  })
  try {
    await tick()
    expect(idleQueue).toHaveLength(1)
    expect(await kept.get(`${origin}/home`)?.text()).toBe('previous Home')
    stop()
    fireIdle()
    await tick()
    expect(optional).toEqual([])
    expect(idleQueue).toEqual([])
  } finally {
    stop()
    performanceSpy.mockRestore()
    if (savedVisibility) Object.defineProperty(document, 'visibilityState', savedVisibility)
    else Reflect.deleteProperty(document, 'visibilityState')
  }
})
