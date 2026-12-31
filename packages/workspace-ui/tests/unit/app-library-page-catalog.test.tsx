import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
await import('../fixtures/built-in-apps')

const { render } = await import('@solidjs/web')
const { createComponent, createSignal, flush } = await import('solid-js')
const { AppLibraryPage } = await import('../../src/app-library-page')
const { registerApps, unregisterApp } = await import('@adea-ai/app-sdk/registry')
const { defineApp, fullWidth } = await import('@adea-ai/app-sdk/define')
const { allWorkspaceApps } = await import('../../src/workspace-apps')
const { Package } = await import('@lucide/solid')

const N = 1000
const main = async () => ({ MainView: () => null })
const definitions = Array.from({ length: N }, (_, index) =>
  defineApp({
    id: `catalog.app${String(index).padStart(4, '0')}`,
    name: `Catalog Élan ${String(index).padStart(4, '0')}`,
    description: `Tool number ${index} helps with project workflows and automation`,
    icon: Package,
    surface: 'dev',
    layout: fullWidth,
    main,
  })
)
registerApps(definitions, 'installed')

type PackageStats = {
  findCalls: number
  visits: number
}
const packageStats: PackageStats = { findCalls: 0, visits: 0 }

function instrumentApps<T extends readonly unknown[]>(apps: T): T {
  const target = [...apps]
  return new Proxy(target, {
    get(array, prop, receiver) {
      if (prop === 'find') {
        return (predicate: any, thisArg?: any) => {
          packageStats.findCalls += 1
          for (let index = 0; index < array.length; index += 1) {
            packageStats.visits += 1
            if (predicate.call(thisArg, array[index], index, array)) return array[index]
          }
          return undefined
        }
      }
      if (prop === Symbol.iterator) {
        return function* () {
          for (let index = 0; index < array.length; index += 1) {
            packageStats.visits += 1
            yield array[index]
          }
        }
      }
      const value = Reflect.get(array, prop, receiver)
      return typeof value === 'function' ? value.bind(array) : value
    },
  }) as unknown as T
}

// A running download at the front makes the packages section's busy check stop on the first
// package instead of scanning the catalog on every installed tile.
const busyPackage = {
  id: 'community.busy',
  name: 'Busy App',
  publisher: 'Example',
  description: 'Currently downloading',
  kind: 'module' as const,
  source: 'community',
  verified: false,
  permissions: [],
  available: { version: '1.0.0', bytes: 1024, unpackedBytes: 2048 },
  updateAvailable: false,
  progress: { bytes: 1, total: 2 },
}
const rawPackages = definitions.map((definition, index) => ({
  id: definition.id,
  name: definition.name,
  publisher: `Publisher ${index % 20}`,
  description: definition.description,
  kind: 'module' as const,
  source: 'community',
  verified: false,
  permissions: [],
  available: { version: '1.0.0', bytes: 1024, unpackedBytes: 2048 },
  installed: { version: '1.0.0', grants: [] },
  updateAvailable: index % 50 === 0,
}))
const belowPackage = {
  id: 'community.below',
  name: 'Below Widget',
  publisher: 'Example',
  description: 'Found below the grid',
  kind: 'module' as const,
  source: 'community',
  verified: false,
  permissions: [],
  available: { version: '1.0.0', bytes: 1024, unpackedBytes: 2048 },
  updateAvailable: false,
}
const rawPackageList = [busyPackage, ...rawPackages, belowPackage]
const sources = [
  {
    id: 'community',
    name: 'Community',
    kind: 'community',
    status: 'ready' as const,
    needsToken: false,
  },
]
const makeState = (packages: readonly unknown[]) => ({
  sources,
  apps: instrumentApps(packages),
  revoked: [],
})

let changed: (() => void) | undefined
let currentState = makeState(rawPackageList)
const service = {
  state: async () => currentState,
  refresh: async () => currentState,
  onChanged: (listener: () => void) => {
    changed = listener
    return () => {}
  },
  unload: () => {},
  load: async () => [],
  grants: () => undefined,
  assetUrl: () => undefined,
  setEnabled: async () => {},
} as unknown as import('../../src/app-packages').AppPackagesLibraryService

const listedIds = allWorkspaceApps().map((app) => app.id)
const preferences = {
  version: 1 as const,
  order: Object.freeze([...listedIds]),
  hidden: Object.freeze([] as string[]),
}

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  for (const definition of definitions) unregisterApp(definition.id)
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 6; index += 1) {
    await Promise.resolve()
    flush()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}
const until = async (met: () => boolean) => {
  for (let index = 0; index < 80; index += 1) {
    await settle()
    if (met()) return
  }
  throw new Error('the App Library did not settle')
}
const tiles = () => [...document.querySelectorAll<HTMLElement>('[data-app-id]')]
const resetPackageStats = () => {
  packageStats.findCalls = 0
  packageStats.visits = 0
}

test('a 1000-app catalog bounds package, workspace and search work across mount, refresh and filters', async () => {
  const originalNormalize = String.prototype.normalize
  const originalLower = String.prototype.toLocaleLowerCase
  const originalFind = Array.prototype.find
  const workspaceApps = allWorkspaceApps()
  const textStats = { normalizeCalls: 0, normalizeChars: 0, lowerCalls: 0 }
  const workspaceStats = { findCalls: 0, findVisits: 0 }
  const normalizeSpy = spyOn(String.prototype, 'normalize').mockImplementation(function (
    this: string,
    form?: any
  ) {
    textStats.normalizeCalls += 1
    textStats.normalizeChars += this.length
    return originalNormalize.call(this, form)
  })
  const lowerSpy = spyOn(String.prototype, 'toLocaleLowerCase').mockImplementation(function (
    this: string,
    locale?: any
  ) {
    textStats.lowerCalls += 1
    return originalLower.call(this, locale)
  })
  const findSpy = spyOn(Array.prototype, 'find').mockImplementation(function (
    this: any[],
    predicate: any,
    thisArg?: any
  ) {
    if (this === workspaceApps) {
      workspaceStats.findCalls += 1
      workspaceStats.findVisits += this.length
    }
    return originalFind.call(this, predicate, thisArg)
  })
  const resetTextStats = () => {
    textStats.normalizeCalls = 0
    textStats.normalizeChars = 0
    textStats.lowerCalls = 0
  }
  const resetAll = () => {
    resetPackageStats()
    resetTextStats()
    workspaceStats.findCalls = 0
    workspaceStats.findVisits = 0
  }

  try {
    const [search, setSearch] = createSignal('')
    const [enabledOnly, setEnabledOnly] = createSignal(false)
    const root = document.createElement('div')
    document.body.append(root)
    resetAll()
    dispose = render(
      () =>
        createComponent(AppLibraryPage, {
          focusSearchRequest: 0,
          focusSearchRequestHandled: 0,
          onFocusSearchRequestHandled: () => {},
          preferences,
          onReorder: () => '',
          onSetEnabled: () => {},
          onOpen: () => {},
          onReset: () => {},
          get search() {
            return search()
          },
          onSearchChange: setSearch,
          get enabledOnly() {
            return enabledOnly()
          },
          onEnabledOnlyChange: setEnabledOnly,
          appPackages: service,
        } as any),
      root
    )
    await until(
      () =>
        root.querySelectorAll('[data-app-badge]').length === N &&
        root.textContent?.includes('Update all (20)') === true
    )
    await settle()
    expect(tiles()).toHaveLength(listedIds.length)
    expect(
      root.querySelector('[data-app-id="catalog.app0042"] [data-app-badge]')?.textContent?.trim()
    ).toBe('Community')
    expect(packageStats.visits).toBeLessThanOrEqual(20 * rawPackageList.length)
    expect(workspaceStats.findVisits).toBeLessThanOrEqual(20 * workspaceApps.length)
    expect(textStats.normalizeCalls).toBeLessThanOrEqual(5)

    // Unchanged refresh: fresh state and package objects, same catalog content.
    const refreshed = rawPackages.map((app) => ({
      ...app,
      available: { ...app.available },
      installed: { ...app.installed },
    }))
    resetAll()
    currentState = makeState([
      { ...busyPackage, progress: { ...busyPackage.progress } },
      ...refreshed,
      { ...belowPackage, available: { ...belowPackage.available } },
    ])
    changed?.()
    await settle()
    await settle()
    expect(tiles()).toHaveLength(listedIds.length)
    expect(root.textContent?.includes('Update all (20)')).toBe(true)
    expect(packageStats.visits).toBeLessThanOrEqual(20 * rawPackageList.length)
    expect(workspaceStats.findVisits).toBeLessThanOrEqual(20 * workspaceApps.length)

    // Filter change reuses the ordered list and the folded query.
    resetAll()
    setEnabledOnly(true)
    await settle()
    expect(tiles()).toHaveLength(listedIds.length)
    expect(textStats.normalizeCalls).toBeLessThanOrEqual(5)
    expect(workspaceStats.findVisits).toBeLessThanOrEqual(20 * workspaceApps.length)
    setEnabledOnly(false)
    await settle()

    // Search matches folded accents and case, and repeats reuse folded labels.
    setSearch('  ÉLAN 0042  ')
    await settle()
    expect(tiles().map((tile) => tile.dataset.appId)).toEqual(['catalog.app0042'])
    resetAll()
    setSearch('elan 0043')
    await settle()
    expect(tiles().map((tile) => tile.dataset.appId)).toEqual(['catalog.app0043'])
    expect(textStats.normalizeCalls).toBeLessThanOrEqual(8)
    expect(textStats.normalizeChars).toBeLessThanOrEqual(200)

    // A search finding nothing names the empty state; a package-only search does not.
    resetAll()
    setSearch('no-such-catalog-entry')
    await settle()
    expect(tiles()).toHaveLength(0)
    expect(root.querySelector('.workspace-app-library__empty')?.textContent).toBe(
      'No apps match these filters.'
    )
    expect(workspaceStats.findVisits).toBeLessThanOrEqual(20 * workspaceApps.length)
    expect(packageStats.visits).toBeLessThanOrEqual(20 * rawPackageList.length)
    setSearch('below widget')
    await settle()
    expect(tiles()).toHaveLength(0)
    expect(root.querySelector('.workspace-app-library__empty')).toBeNull()
  } finally {
    normalizeSpy.mockRestore()
    lowerSpy.mockRestore()
    findSpy.mockRestore()
  }
}, 20000)
