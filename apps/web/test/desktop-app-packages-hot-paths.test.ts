import { afterEach, expect, test } from 'bun:test'
import { createEffect, createRoot, flush } from 'solid-js'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { findApp, registeredApps } from '@adea-ai/app-sdk/registry'
import type { AppPackagesState, StartingApp } from '@adea-ai/workspace-ui/app-packages'

const originalWindow = (globalThis as { window?: unknown }).window
const originalDocument = (globalThis as { document?: unknown }).document
afterEach(() => {
  ;(globalThis as { window?: unknown }).window = originalWindow
  ;(globalThis as { document?: unknown }).document = originalDocument
})

type Module = typeof import('../src/lib/desktop-app-packages')
let importCount = 0
async function freshModule(): Promise<Module> {
  return import(`../src/lib/desktop-app-packages.ts?hot-path=${++importCount}`)
}

type FixtureCounters = { idReads: number }

function descriptor(id: string) {
  return {
    id,
    name: `App ${id}`,
    description: `Fixture ${id}`,
    main: true,
    surface: 'dev',
    layout: { sidebar: false, utilities: false },
  }
}

function framedApp(
  id: string,
  version = '1.0.0',
  options: { query?: string; grants?: readonly string[]; counters?: FixtureCounters } = {}
) {
  const query = options.query ?? ''
  const app: Record<string, unknown> = {
    version,
    name: `App ${id}`,
    sdk: 1,
    url: `/__apps/${id}/${version}/app/main.js${query}`,
    base: `/__apps/${id}/${version}/`,
    grants: options.grants ?? ['clipboard-write'],
    runtime: 'frame',
    frame: `/__apps/${id}/${version}/__frame`,
  }
  if (options.counters) {
    const counters = options.counters
    Object.defineProperty(app, 'id', {
      enumerable: true,
      get() {
        counters.idReads++
        return id
      },
    })
  } else {
    app.id = id
  }
  return app
}

type ShellOptions = {
  state?: () => AppPackagesState
  projects?: () => readonly Record<string, unknown>[]
  invoke?: (command: string, args: Record<string, unknown> | undefined) => unknown
  storedVersion?: (app: Record<string, unknown>) => string
  devRuntime?: DevRuntimeService
}

function installShell(options: ShellOptions = {}) {
  const calls: [string, Record<string, unknown> | undefined][] = []
  let served: Record<string, unknown>[] = []
  const storedVersions = new Map<string, string>()
  const invoke = async (command: string, args?: Record<string, unknown>) => {
    calls.push([command, args])
    if (command === 'app_packages_loadable') return served
    if (command === 'app_packages_storage_get') {
      if (args?.key === 'adea:descriptor') {
        const version = storedVersions.get(String(args.id))
        if (version === undefined) return undefined
        return { version, descriptor: descriptor(String(args.id)) }
      }
      return options.invoke?.(command, args)
    }
    if (command === 'app_packages_state') return options.state?.()
    if (command === 'app_packages_refresh') return options.state?.()
    if (command === 'app_packages_take_lost_list') return false
    return options.invoke?.(command, args)
  }
  ;(globalThis as { window?: unknown }).window = {
    __adeaDesktop: {
      invoke,
      listen: async () => () => undefined,
    },
  }
  ;(globalThis as { document?: unknown }).document = {
    head: { querySelectorAll: () => [] },
  }
  const devRuntime =
    options.devRuntime ??
    ({
      preferenceScope: () => ({ workspaceId: 'ws.hot-path' }),
      execute: async () => ({ ok: true, value: { items: options.projects?.() ?? [] } }),
    } as unknown as DevRuntimeService)
  return {
    calls,
    devRuntime,
    serve(apps: Record<string, unknown>[]) {
      served = apps
      storedVersions.clear()
      for (const app of apps) {
        storedVersions.set(
          String(app.id),
          (options.storedVersion ?? ((entry) => String(entry.version)))(app)
        )
      }
    },
  }
}

type Counts = {
  splits: number
  mapAllocs: number
  mapEntries: number
  arrayChecks: number
}

async function measured<T>(run: () => Promise<T>): Promise<{ value: T; counts: Counts }> {
  const counts: Counts = { splits: 0, mapAllocs: 0, mapEntries: 0, arrayChecks: 0 }
  const arrayMethods = ['find', 'findIndex', 'filter', 'map', 'some', 'every', 'forEach'] as const
  type AnyFunction = (...args: any[]) => any
  const original: Record<string, AnyFunction> = {}
  for (const name of arrayMethods) {
    const method = (Array.prototype as any)[name] as AnyFunction
    original[name] = method
    ;(Array.prototype as any)[name] = function (
      this: unknown[],
      callback: unknown,
      ...rest: unknown[]
    ) {
      if (typeof callback !== 'function') return method.call(this, callback, ...rest)
      const wrapped = function (this: unknown, ...args: unknown[]) {
        counts.arrayChecks++
        return (callback as AnyFunction).apply(this, args)
      }
      return method.call(this, wrapped, ...rest)
    }
  }
  const split = String.prototype.split
  ;(String.prototype as any).split = function (this: string, ...args: unknown[]) {
    counts.splits++
    return (split as AnyFunction).apply(this, args)
  }
  const RealMap = globalThis.Map
  ;(globalThis as any).Map = new Proxy(RealMap, {
    construct(target, args) {
      counts.mapAllocs++
      const iterable = args[0] as { length?: number; size?: number } | undefined
      if (iterable)
        counts.mapEntries += iterable instanceof RealMap ? iterable.size : (iterable.length ?? 0)
      return Reflect.construct(target, args)
    },
  })
  try {
    return { value: await run(), counts }
  } finally {
    for (const [name, method] of Object.entries(original)) {
      ;(Array.prototype as any)[name] = method
    }
    ;(String.prototype as any).split = split
    ;(globalThis as any).Map = RealMap
  }
}

function largeState(revoked: readonly Record<string, unknown>[]): AppPackagesState {
  return {
    sources: Array.from({ length: 12 }, (_, i) => ({
      id: `source.${i}`,
      name: `Source ${i}`,
      kind: 'catalog',
      status: 'ready' as const,
      needsToken: false,
    })),
    apps: Array.from({ length: 600 }, (_, i) => ({
      id: `catalog.app.${i}`,
      name: `Catalog ${i}`,
      publisher: `Publisher ${i % 20}`,
      description: `Description ${i}`,
      kind: 'module' as const,
      source: `source.${i % 12}`,
      verified: false,
      permissions: ['clipboard-write'],
      updateAvailable: false,
    })),
    revoked: revoked as AppPackagesState['revoked'],
  }
}

test('assetUrl keeps package path encoding and rejects escapes without splitting the path', async () => {
  const { createDesktopAppPackages } = await freshModule()
  const id = 'dev.hot.asset'
  const shell = installShell()
  const app = framedApp(id)
  shell.serve([app])
  const service = createDesktopAppPackages(shell.devRuntime)
  await service.load()
  const base = String(app.base)

  const valid: [string, string][] = [
    ['app/main.js', `${base}app/main.js`],
    ['assets/a b/ü.svg', `${base}assets/a%20b/%C3%BC.svg`],
    ['assets/a#b?.svg', `${base}assets/a%23b%3F.svg`],
    ['...', `${base}...`],
    ['..hidden', `${base}..hidden`],
    ['a\\b', `${base}a%5Cb`],
    ['100%', `${base}100%25`],
  ]
  const invalid = [
    '',
    '/',
    '/app/main.js',
    'app/',
    'app//main.js',
    '.',
    '..',
    'a/./b',
    'a/../b',
    'a/b/..',
    'a/b/.',
  ]
  const result = await measured(async () => {
    for (const [path, expected] of valid) expect(service.assetUrl(id, path)).toBe(expected)
    for (const path of invalid) expect(service.assetUrl(id, path)).toBeUndefined()
    expect(service.assetUrl('dev.hot.missing', 'app/main.js')).toBeUndefined()
    return valid.length
  })
  expect(result.counts.splits).toBe(0)
})

test('project names use the last path part for slash and backslash paths without splitting', async () => {
  const { createDesktopAppPackages } = await freshModule()
  const projects = [
    ...Array.from({ length: 500 }, (_, i) => ({ id: String(i), repos: [] })),
    {
      id: 'p.win',
      repos: [{ rootBookmarkId: 'b.win', canonicalRoot: 'C:\\Users\\ada\\Projects\\app\\' }],
    },
    {
      id: 'p.unix',
      repos: [{ rootBookmarkId: 'b.unix', canonicalRoot: '/home/ada/Projects/app//' }],
    },
    { id: 'p.seps', repos: [{ rootBookmarkId: 'b.seps', canonicalRoot: '\\\\' }] },
    { id: 'p.root', repos: [{ rootBookmarkId: 'b.root', canonicalRoot: '/' }] },
    { id: 'p.empty', repos: [{ rootBookmarkId: 'b.empty', canonicalRoot: '' }] },
    {
      id: 'p.skip',
      repos: [{ rootBookmarkId: 'b.bad' }, { rootBookmarkId: 'b.ok', canonicalRoot: '\\a\\b\\' }],
    },
    { id: 'p.none', repos: [{ rootBookmarkId: 42, canonicalRoot: 'x' }] },
  ]
  const shell = installShell({
    projects: () => projects,
    devRuntime: {
      preferenceScope: () => ({ workspaceId: 'ws.hot-path' }),
      execute: async (cmd: { body: { limit?: number } }) => ({
        ok: true,
        value: { items: projects.slice(0, cmd.body.limit) },
      }),
    } as unknown as DevRuntimeService,
  })
  const service = createDesktopAppPackages(shell.devRuntime)
  const cases: [string, string | undefined, string | undefined][] = [
    ['p.win', 'b.win', 'app'],
    ['p.unix', 'b.unix', 'app'],
    ['p.seps', 'b.seps', '\\\\'],
    ['p.root', 'b.root', '/'],
    ['p.empty', 'b.empty', ''],
    ['p.skip', 'b.ok', 'b'],
    ['p.none', undefined, undefined],
    ['p.missing', undefined, undefined],
  ]
  const result = await measured(async () => {
    for (const [projectId, bookmark, name] of cases) {
      const project = await service.project(projectId)
      if (bookmark === undefined) expect(project).toBeUndefined()
      else expect(project).toEqual({ id: bookmark, root: expect.any(String), name })
    }
    return cases.length
  })
  expect(result.counts.splits).toBe(0)
})

test('catalog state skips revocation scans with no loaded apps and still unloads revoked loaded apps', async () => {
  const counters: FixtureCounters = { idReads: 0 }
  const revoked = Array.from({ length: 120 }, (_, i) => {
    const entry: Record<string, unknown> = { name: `Revoked ${i}`, reason: 'Policy.', seen: true }
    Object.defineProperty(entry, 'id', {
      enumerable: true,
      get() {
        counters.idReads++
        return `revoked.${i}`
      },
    })
    return entry
  })
  const state = largeState(revoked)
  const shell = installShell({ state: () => state })
  const { createDesktopAppPackages } = await freshModule()
  const service = createDesktopAppPackages(shell.devRuntime)
  expect(await service.state()).toBe(state)
  expect(await service.refresh()).toBe(state)
  expect(await service.state()).toBe(state)
  expect(counters.idReads).toBe(0)

  const id = 'dev.hot.revoked'
  const revokedWithLoaded = largeState([
    ...revoked,
    { id, name: 'Loaded', reason: 'Revoked.', seen: false },
  ])
  const loadedShell = installShell({ state: () => revokedWithLoaded })
  const loadedService = createDesktopAppPackages(loadedShell.devRuntime)
  loadedShell.serve([framedApp(id)])
  expect(await loadedService.load()).toEqual([id])
  expect(findApp(id)).toBeDefined()
  expect(await loadedService.state()).toBe(revokedWithLoaded)
  expect(loadedService.grants(id)).toBeUndefined()
  expect(findApp(id)).toBeUndefined()
})

test('unchanged refresh keeps failed apps quiet and grants comparison keeps its string semantics', async () => {
  const { createDesktopAppPackages } = await freshModule()
  const good = 'dev.hot.good'
  const bad = 'dev.hot.bad'
  const shell = installShell()
  const warn = console.warn
  console.warn = () => undefined
  try {
    shell.serve([
      framedApp(good, '1.0.0', { grants: ['a,b'] }),
      { ...framedApp(bad), frame: undefined },
    ])
    const service = createDesktopAppPackages(shell.devRuntime)
    await service.load()
    flush()
    const beforeGood = findApp(good)
    expect(service.startingApp(good)).toBeUndefined()
    expect(service.startingApp(bad)).toEqual({ name: `App ${bad}`, failed: true })

    let runs = 0
    const dispose = createRoot((stop) => {
      createEffect(
        () => [service.startingApp!(good), service.startingApp!(bad)] as const,
        () => {
          runs++
        }
      )
      return stop
    })
    flush()
    runs = 0

    // Comma-joined grants are equal as strings in the original contract: no reload.
    shell.serve([
      framedApp(good, '1.0.0', { grants: ['a', 'b'] }),
      { ...framedApp(bad), frame: undefined },
    ])
    await service.load()
    flush()
    expect(runs).toBe(0)
    expect(findApp(good)).toBe(beforeGood)
    expect(service.grants(good)).toEqual(['a', 'b'])
    expect(service.startingApp(bad)).toEqual({ name: `App ${bad}`, failed: true })

    // Same-length arrays whose comma joins collide are still equal, as before.
    shell.serve([
      framedApp(good, '1.0.0', { grants: ['a,b', 'c'] }),
      { ...framedApp(bad), frame: undefined },
    ])
    await service.load()
    flush()
    const beforeCollision = findApp(good)
    expect(beforeCollision).not.toBe(beforeGood)

    shell.serve([
      framedApp(good, '1.0.0', { grants: ['a', 'b,c'] }),
      { ...framedApp(bad), frame: undefined },
    ])
    await service.load()
    flush()
    expect(findApp(good)).toBe(beforeCollision)
    expect(service.grants(good)).toEqual(['a', 'b,c'])

    // A real grant change reloads.
    shell.serve([
      framedApp(good, '1.0.0', { grants: ['network:example.com'] }),
      { ...framedApp(bad), frame: undefined },
    ])
    await service.load()
    flush()
    expect(findApp(good)).not.toBe(beforeCollision)
    expect(service.grants(good)).toEqual(['network:example.com'])
    dispose()
  } finally {
    console.warn = warn
  }
})

test('storage, secrets and settings adapters stay stable and keep their key prefixes', async () => {
  const { createDesktopAppPackages } = await freshModule()
  const stored: unknown[] = []
  const shell = installShell({
    invoke: (command, args) => {
      if (command === 'app_packages_storage_get') return stored.shift()
      return { command, args }
    },
  })
  const service = createDesktopAppPackages(shell.devRuntime)
  const id = 'dev.hot.adapters'
  const storage = service.storage(id)
  const secrets = service.secrets(id)
  const settings = service.settings(id)
  expect(service.storage(id)).toBe(storage)
  expect(service.secrets(id)).toBe(secrets)
  expect(service.settings(id)).toBe(settings)
  expect(Object.isFrozen(storage)).toBe(true)
  expect(Object.isFrozen(secrets)).toBe(true)
  expect(Object.isFrozen(settings)).toBe(true)

  await storage.get('theme')
  await storage.set('theme', { dark: true })
  await storage.delete('theme')
  expect(shell.calls.slice(-3).map(([command, args]) => [command, args?.key])).toEqual([
    ['app_packages_storage_get', 'app:theme'],
    ['app_packages_storage_set', 'app:theme'],
    ['app_packages_storage_delete', 'app:theme'],
  ])

  stored.push({ dark: true })
  expect(await settings.read()).toEqual({ dark: true })
  stored.push(['not', 'an', 'object'])
  expect(await settings.read()).toBeUndefined()
  await settings.write({ dark: false })
  expect(shell.calls.at(-2)?.[1]).toEqual({ id, key: 'adea:settings' })
  expect(shell.calls.at(-1)?.[1]).toEqual({ id, key: 'adea:settings', value: { dark: false } })

  await secrets.keys()
  await secrets.set('apiKey', 'fake')
  await secrets.delete('apiKey')
  expect(shell.calls.slice(-3).map(([command]) => command)).toEqual([
    'app_packages_secret_keys',
    'app_packages_secret_set',
    'app_packages_secret_delete',
  ])
})

test('large load, refresh and update stay within linear scan, allocation and parse bounds', async () => {
  const counters: FixtureCounters = { idReads: 0 }
  const { createDesktopAppPackages } = await freshModule()
  const shell = installShell()
  const N = 60
  const apps = Array.from({ length: N }, (_, i) =>
    framedApp(`dev.hot.bulk${String(i).padStart(3, '0')}`, '1.0.0', { counters })
  )
  shell.serve(apps)
  const service = createDesktopAppPackages(shell.devRuntime)

  counters.idReads = 0
  const load = await measured(() => service.load())
  expect(load.value).toHaveLength(N)
  expect(load.counts.mapEntries).toBeLessThanOrEqual(2 * N)
  expect(load.counts.mapAllocs).toBeLessThanOrEqual(20)
  expect(load.counts.splits).toBe(0)
  expect(counters.idReads).toBeLessThanOrEqual(100 * N)

  const refreshed = Array.from({ length: N }, (_, i) =>
    framedApp(`dev.hot.bulk${String(i).padStart(3, '0')}`, '1.0.0', { counters })
  )
  shell.serve(refreshed)
  counters.idReads = 0
  const refresh = await measured(() => service.load())
  expect(refresh.value).toHaveLength(N)
  expect(refresh.counts.mapEntries).toBe(0)
  expect(refresh.counts.splits).toBe(0)
  expect(refresh.counts.arrayChecks).toBeLessThanOrEqual(10)
  expect(counters.idReads).toBeLessThanOrEqual(7 * N)

  const updated = Array.from({ length: N }, (_, i) =>
    framedApp(`dev.hot.bulk${String(i).padStart(3, '0')}`, '1.0.0', { counters })
  )
  const changedId = `dev.hot.bulk${String(45).padStart(3, '0')}`
  updated[45] = framedApp(changedId, '2.0.0', { counters })
  shell.serve(updated)
  counters.idReads = 0
  const update = await measured(() => service.load())
  expect(update.value).toHaveLength(N)
  expect(update.counts.mapEntries).toBe(0)
  expect(update.counts.splits).toBe(0)
  expect(update.counts.arrayChecks).toBeLessThanOrEqual(250)
  expect(counters.idReads).toBeLessThanOrEqual(10 * N)
  expect(registeredApps().filter((app) => app.id === changedId)).toHaveLength(1)
  expect(findApp(changedId)?.name).toBe(`App ${changedId}`)

  // Failed apps stay failed across an unchanged refresh without copying the starting map.
  const failedShell = installShell()
  const failedCounters: FixtureCounters = { idReads: 0 }
  const good = Array.from({ length: 40 }, (_, i) =>
    framedApp(`dev.hot.failed${String(i).padStart(3, '0')}`, '1.0.0', { counters: failedCounters })
  )
  const broken = Array.from({ length: 8 }, (_, i) => ({
    ...framedApp(`dev.hot.broken${String(i).padStart(3, '0')}`),
    frame: undefined,
  }))
  failedShell.serve([...good, ...broken])
  const { createDesktopAppPackages: createFailedPackages } = await freshModule()
  const failedService = createFailedPackages(failedShell.devRuntime)
  const warn = console.warn
  console.warn = () => undefined
  try {
    await failedService.load()
    const repeated = [
      ...Array.from({ length: 40 }, (_, i) =>
        framedApp(`dev.hot.failed${String(i).padStart(3, '0')}`, '1.0.0', {
          counters: failedCounters,
        })
      ),
      ...Array.from({ length: 8 }, (_, i) => ({
        ...framedApp(`dev.hot.broken${String(i).padStart(3, '0')}`),
        frame: undefined,
      })),
    ]
    failedShell.serve(repeated)
    failedCounters.idReads = 0
    const failedRefresh = await measured(() => failedService.load())
    expect(failedRefresh.counts.mapEntries).toBe(0)
    expect(failedRefresh.counts.splits).toBe(0)
    expect(failedRefresh.counts.arrayChecks).toBeLessThanOrEqual(10)
    expect(failedCounters.idReads).toBeLessThanOrEqual(20 * 48)
    expect(failedService.startingApp('dev.hot.broken000')).toEqual({
      name: 'App dev.hot.broken000',
      failed: true,
    } satisfies StartingApp)
  } finally {
    console.warn = warn
  }
})
