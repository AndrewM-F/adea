import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://127.0.0.1/' })

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { AppPackagesSection, sameAppPackage } = await import('../../src/app-packages-section')
type Service = import('../../src/app-packages').AppPackagesLibraryService
type State = import('../../src/app-packages').AppPackagesState
type AppPackage = import('../../src/app-packages').AppPackage

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const SOURCES: State['sources'] = [
  { id: 'adea', name: 'Adea', kind: 'adea', status: 'ready', needsToken: false },
  { id: 'team', name: 'Team apps', kind: 'private', status: 'ready', needsToken: false },
  { id: 'community', name: 'Community', kind: 'community', status: 'ready', needsToken: false },
  {
    id: 'thirdparty',
    name: 'Third-party',
    kind: 'third-party',
    status: 'ready',
    needsToken: false,
  },
]

function makeApp(index: number, source: string, installed: boolean, progress = false): AppPackage {
  const id = `dev.example.app-${String(index).padStart(3, '0')}`
  const permissions =
    index % 4 === 0
      ? ['project-files', 'network:api.example.dev', 'clipboard-write']
      : index % 4 === 1
        ? ['clipboard-write', 'notifications']
        : index % 4 === 2
          ? ['mcp-server', 'network:*.example.org']
          : ['project-files']
  const base: AppPackage = {
    id,
    name: `Catalog App ${index}`,
    publisher: index % 3 === 0 ? 'Example Publisher' : `Publisher ${index % 17}`,
    description: `Helpful tool number ${index} for workspaces and notes ${index % 11}`,
    kind: index % 7 === 0 ? 'content' : 'module',
    source,
    verified: source === 'adea' || index % 5 === 0,
    ...(index % 6 === 0 ? { icon: `/__apps/_icons/${source}/${id}/${index % 2}` } : {}),
    ...(index % 12 === 0 ? { iconKind: 'glyph' as const } : { iconKind: 'image' as const }),
    permissions,
    available: {
      version: `1.${index % 9}.${index % 5}`,
      bytes: 1_000_000 + index * 37_123,
      unpackedBytes: 2_500_000 + index * 81_337,
    },
    updateAvailable: false,
  }
  if (!installed && !progress) return base
  return {
    ...base,
    ...(installed
      ? {
          installed: { version: `0.${index % 9}.${index % 5}`, grants: permissions.slice(0, 1) },
          installedPermissions: permissions,
          runtime: index % 3 === 0 ? 'frame' : 'page',
          fullAccess: index % 5 === 0,
          publisherTrusted: index % 4 !== 0,
          updateAvailable: index % 16 === 0,
          damaged: index % 23 === 0,
        }
      : {}),
    ...(progress ? { progress: { bytes: 45, total: 100 } } : {}),
  }
}

function makeState(progressOn?: number): State {
  const apps: AppPackage[] = []
  for (let index = 0; index < 300; index += 1) {
    const source =
      index < 40 ? 'adea' : index < 120 ? 'team' : index < 240 ? 'community' : 'thirdparty'
    apps.push(makeApp(index, source, index % 5 === 0, progressOn === index))
  }
  return {
    sources: SOURCES,
    apps,
    revoked: [],
    policy: { managed: false, fullAccess: true },
    safeMode: { on: false, forced: false },
  }
}

function createService(initial: State) {
  let current = initial
  let listener: (() => void) | undefined
  let stateCalls = 0
  const service: Service = {
    state: async () => {
      stateCalls += 1
      return structuredClone(current)
    },
    refresh: async () => current,
    install: async () => current,
    update: async () => current,
    addLink: async () => ({ kind: 'package', preview: { token: 'tok', app: current.apps[0]! } }),
    installStaged: async () => current,
    discardStaged: async () => current,
    uninstall: async () => current,
    load: async () => [],
    unload: () => {},
    grants: () => undefined,
    assetUrl: () => undefined,
    startSidecar: async () => ({ status: 'unavailable' }),
    restartSidecar: async () => ({ status: 'unavailable' }),
    setEnabled: async () => {},
    project: async () => undefined,
    secrets: () => ({ keys: async () => [], set: async () => {}, delete: async () => {} }),
    storage: () => ({ get: async () => undefined, set: async () => {}, delete: async () => {} }),
    settings: () => ({ read: async () => undefined, write: async () => {} }),
    onChanged: (next) => {
      listener = next
      return () => {
        if (listener === next) listener = undefined
      }
    },
  }
  return {
    service,
    get stateCalls() {
      return stateCalls
    },
    set(next: State) {
      current = next
    },
    triggerChanged() {
      listener?.()
    },
  }
}

const micro = async () => {
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
  flush()
}

type Counters = Record<string, number>

function classifyList(list: unknown): 'package' | 'source' | undefined {
  if (!Array.isArray(list) || list.length === 0) return undefined
  const first = list[0] as Record<string, unknown> | null
  if (!first || typeof first !== 'object') return undefined
  if ('publisher' in first && 'permissions' in first && 'updateAvailable' in first) return 'package'
  if ('kind' in first && 'status' in first && 'needsToken' in first) return 'source'
  return undefined
}

function instrumentOperations() {
  const counters: Counters = {}
  const scans = ['filter', 'some', 'find', 'map', 'forEach', 'findIndex'] as const
  const saved = new Map<string, unknown>()
  for (const name of scans) {
    const original = Array.prototype[name] as (...args: unknown[]) => unknown
    saved.set(`array:${name}`, original)
    // oxlint-disable-next-line no-extend-native
    Array.prototype[name] = function (this: unknown[], ...args: unknown[]) {
      const kind = classifyList(this)
      if (!kind) return original.apply(this, args)
      counters[`${kind}ScanCalls`] = (counters[`${kind}ScanCalls`] ?? 0) + 1
      if (typeof args[0] === 'function') {
        const callback = args[0] as (...values: unknown[]) => unknown
        let visits = 0
        args[0] = function (this: unknown, ...values: unknown[]) {
          visits += 1
          return callback.apply(this, values)
        }
        const result = original.apply(this, args)
        counters[`${kind}ScanOperands`] = (counters[`${kind}ScanOperands`] ?? 0) + visits
        return result
      }
      counters[`${kind}ScanOperands`] = (counters[`${kind}ScanOperands`] ?? 0) + this.length
      return original.apply(this, args)
    } as (typeof Array.prototype)[typeof name]
  }
  const originalJson = JSON.stringify
  saved.set('json', originalJson)
  JSON.stringify = function (...args: Parameters<typeof JSON.stringify>) {
    counters.jsonCalls = (counters.jsonCalls ?? 0) + 1
    return originalJson.apply(JSON, args)
  } as typeof JSON.stringify
  const originalNormalize = String.prototype.normalize
  saved.set('normalize', originalNormalize)
  // oxlint-disable-next-line no-extend-native
  String.prototype.normalize = function (...args: Parameters<typeof String.prototype.normalize>) {
    counters.normalizeCalls = (counters.normalizeCalls ?? 0) + 1
    return originalNormalize.apply(this, args)
  }
  return {
    counters,
    restore() {
      for (const name of scans) {
        // oxlint-disable-next-line no-extend-native
        Array.prototype[name] = saved.get(`array:${name}`) as (typeof Array.prototype)[typeof name]
      }
      JSON.stringify = saved.get('json') as typeof JSON.stringify
      // oxlint-disable-next-line no-extend-native
      String.prototype.normalize = saved.get('normalize') as typeof String.prototype.normalize
    },
  }
}

test('a 300-package mount is ordered and an unchanged refresh does one bounded projection scan', async () => {
  const state = makeState()
  const service = createService(state)
  const [search] = createSignal('')
  dispose = render(
    () => <AppPackagesSection service={service.service} search={search()} />,
    document.body
  )
  await micro()

  const tiles = [...document.querySelectorAll('[data-app-package]')]
  // Section order: Community, Third-party, then Added catalogs (the private team catalog).
  expect(tiles).toHaveLength(260)
  expect(tiles[0]!.getAttribute('data-app-package')).toBe('dev.example.app-120')
  expect(tiles[120]!.getAttribute('data-app-package')).toBe('dev.example.app-240')
  expect(tiles[180]!.getAttribute('data-app-package')).toBe('dev.example.app-040')
  const html = document.body.innerHTML

  const { counters, restore } = instrumentOperations()
  try {
    service.set(structuredClone(state))
    service.triggerChanged()
    await micro()
  } finally {
    restore()
  }

  expect(document.body.innerHTML).toBe(html)
  expect(counters.packageScanCalls ?? 0).toBeLessThanOrEqual(8)
  expect(counters.packageScanOperands ?? 0).toBeLessThanOrEqual(1_000)
  expect(counters.sourceScanCalls ?? 0).toBeLessThanOrEqual(4)
  expect(counters.sourceScanOperands ?? 0).toBeLessThanOrEqual(32)
  expect(counters.jsonCalls ?? 0).toBe(0)
  expect(counters.normalizeCalls ?? 0).toBe(0)
})

test('a 300-package install update and search switch update only what changed within bounds', async () => {
  const state = makeState()
  const service = createService(structuredClone(state))
  const [search, setSearch] = createSignal('')
  dispose = render(
    () => <AppPackagesSection service={service.service} search={search()} />,
    document.body
  )
  await micro()

  const untouched = document.querySelector('[data-app-package="dev.example.app-122"]')!
  const target = document.querySelector('[data-app-package="dev.example.app-121"]')!
  const updated = structuredClone(state)
  const app = updated.apps[121]!
  updated.apps[121] = {
    ...app,
    installed: { version: '1.2.0', grants: app.permissions.slice(0, 1) },
    runtime: 'frame',
  }
  const installOps = instrumentOperations()
  try {
    service.set(updated)
    service.triggerChanged()
    await micro()
  } finally {
    installOps.restore()
  }
  expect(document.querySelector('[data-app-package="dev.example.app-122"]')).toBe(untouched)
  expect(document.querySelector('[data-app-package="dev.example.app-121"]')).toBe(target)
  expect(target.textContent).toContain('Installed 1.2.0')
  expect(installOps.counters.packageScanCalls ?? 0).toBeLessThanOrEqual(8)
  expect(installOps.counters.packageScanOperands ?? 0).toBeLessThanOrEqual(1_000)
  expect(installOps.counters.jsonCalls ?? 0).toBe(0)

  const filterOps = instrumentOperations()
  try {
    setSearch('catalog app 12')
    await micro()
  } finally {
    filterOps.restore()
  }
  const matching = [...document.querySelectorAll('[data-app-package]')].map((tile) =>
    tile.getAttribute('data-app-package')
  )
  expect(matching).toEqual(
    Array.from({ length: 10 }, (_, offset) => `dev.example.app-${120 + offset}`)
  )
  // One query fold plus at most one fold per package, not one query fold per package.
  expect(filterOps.counters.normalizeCalls ?? 0).toBeLessThanOrEqual(304)
  expect(filterOps.counters.packageScanOperands ?? 0).toBeLessThanOrEqual(1_000)
})

test('sameAppPackage compares every field and falls back for an unknown shell field', () => {
  const full: AppPackage = {
    ...makeApp(121, 'community', true, true),
    origin: 'https://example.dev/app',
    installedPermissions: ['project-files', 'network:api.example.dev'],
    runtime: 'frame',
    fullAccess: true,
    publisherTrusted: false,
  }
  expect(sameAppPackage(full, structuredClone(full))).toBe(true)
  expect(sameAppPackage(full, { ...full, origin: undefined })).toBe(false)
  const absent = { ...full }
  delete absent.origin
  expect(sameAppPackage(absent, { ...full, origin: undefined })).toBe(true)

  const mutations: Array<(changed: Record<string, unknown>) => void> = [
    (changed) => (changed.id = 'other'),
    (changed) => (changed.name = 'Other'),
    (changed) => (changed.publisher = 'Other'),
    (changed) => (changed.description = 'Other'),
    (changed) => (changed.kind = 'content'),
    (changed) => (changed.source = 'team'),
    (changed) => (changed.verified = true),
    (changed) => (changed.origin = 'https://example.dev/other'),
    (changed) => (changed.icon = '/other'),
    (changed) => (changed.iconKind = 'glyph'),
    (changed) => (changed.permissions as string[]).push('notifications'),
    (changed) => ((changed.available as Record<string, unknown>).version = '9.9.9'),
    (changed) => ((changed.available as Record<string, unknown>).bytes = 1),
    (changed) => ((changed.available as Record<string, unknown>).unpackedBytes = 1),
    (changed) => ((changed.installed as Record<string, unknown>).version = '9.9.9'),
    (changed) => (changed.installed as { grants: string[] }).grants.push('notifications'),
    (changed) => (changed.installedPermissions as string[]).push('notifications'),
    (changed) => (changed.fullAccess = false),
    (changed) => (changed.runtime = 'page'),
    (changed) => (changed.publisherTrusted = true),
    (changed) => (changed.updateAvailable = true),
    (changed) => (changed.damaged = true),
    (changed) => ((changed.progress as Record<string, unknown>).bytes = 46),
    (changed) => ((changed.progress as Record<string, unknown>).total = 101),
  ]
  for (const mutate of mutations) {
    const changed = structuredClone(full) as Record<string, unknown>
    mutate(changed)
    expect(sameAppPackage(full, changed as unknown as AppPackage)).toBe(false)
  }

  const future = { ...full, futureField: 'a' } as AppPackage
  expect(sameAppPackage(future, { ...future })).toBe(true)
  expect(sameAppPackage(future, { ...future, futureField: 'b' } as AppPackage)).toBe(false)
})

test('polling a progress app keeps one stable interval and still wakes on visible and hidden ticks', async () => {
  const intervals = new Set<() => void>()
  let registrations = 0
  const every = spyOn(globalThis, 'setInterval').mockImplementation(((tick: () => void) => {
    registrations += 1
    intervals.add(tick)
    return tick
  }) as unknown as typeof setInterval)
  const clear = spyOn(globalThis, 'clearInterval').mockImplementation(((tick: () => void) => {
    intervals.delete(tick)
  }) as unknown as typeof clearInterval)
  const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
  try {
    const service = createService(makeState(121))
    dispose = render(
      () => <AppPackagesSection service={service.service} search="" />,
      document.body
    )
    await micro()
    expect(intervals.size).toBe(1)
    expect(registrations).toBe(1)
    expect(document.body.textContent).toContain('Downloading 45%')

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    })
    const before = service.stateCalls
    for (let tickIndex = 0; tickIndex < 6; tickIndex += 1) {
      for (const tick of intervals) tick()
      await micro()
    }
    // No interval churn on unchanged polls, and hidden tabs keep the same live cadence.
    expect(registrations).toBe(1)
    expect(intervals.size).toBe(1)
    expect(service.stateCalls - before).toBe(6)
    expect(document.body.textContent).toContain('Downloading 45%')
  } finally {
    every.mockRestore()
    clear.mockRestore()
    if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility)
    else delete (document as { visibilityState?: string }).visibilityState
  }
})
