import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
await import('../fixtures/built-in-apps')

const { render } = await import('@solidjs/web')
const { AppLibraryPage } = await import('../../src/app-library-page')
const { defaultRailPreferences } = await import('../../src/rail-preferences')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('the App Library footer keeps the reorder hint and plugins note in one row', () => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AppLibraryPage
        focusSearchRequest={0}
        focusSearchRequestHandled={0}
        onFocusSearchRequestHandled={() => {}}
        preferences={defaultRailPreferences}
        onReorder={() => ''}
        onSetEnabled={() => {}}
        onOpen={() => {}}
        onReset={() => {}}
      />
    ),
    root
  )
  const footer = document.querySelector('.workspace-app-library__footer')!
  const lines = [...footer.children].map((child) => child.textContent?.trim())
  // Exactly the two visible lines share the row; the live region sits outside it.
  expect(lines).toEqual(['Drag to reorder.', 'Skills for your agents live in Plugins.'])
  expect(footer.lastElementChild?.classList.contains('workspace-app-library__footer-note')).toBe(
    true
  )
  expect(footer.querySelector('[role="status"]')).toBeNull()
  expect(document.querySelector('.workspace-app-library > [role="status"]')).not.toBeNull()
})

test('an installed community app carries a Community badge and uninstalls from its tile', async () => {
  const { registerApps, unregisterApp } = await import('@adea-ai/app-sdk/registry')
  const { defineApp, fullWidth, view } = await import('@adea-ai/app-sdk/define')
  const { Package } = await import('@lucide/solid')
  registerApps(
    [
      defineApp({
        id: 'community.base64',
        name: 'Base64',
        description: 'Encode or decode Base64 text',
        icon: Package,
        surface: 'dev',
        layout: fullWidth,
        main: view(async () => ({ MainView: () => null }), 'MainView'),
      }),
    ],
    'installed'
  )
  const calls: unknown[][] = []
  const installed = {
    id: 'community.base64',
    name: 'Base64',
    publisher: 'Example',
    description: 'Encode or decode Base64 text',
    kind: 'module' as const,
    source: 'community',
    verified: false,
    permissions: [],
    available: { version: '0.1.0', bytes: 1, unpackedBytes: 1 },
    installed: { version: '0.1.0', grants: [] },
    updateAvailable: false,
  }
  const state = {
    sources: [
      {
        id: 'community',
        name: 'Community',
        kind: 'community',
        status: 'ready' as const,
        needsToken: false,
      },
    ],
    apps: [installed],
    revoked: [],
  }
  const service = {
    state: async () => state,
    refresh: async () => state,
    uninstall: async (id: string, keepData: boolean) => {
      calls.push(['uninstall', id, keepData])
      return state
    },
    unload: () => {},
  } as unknown as import('../../src/app-packages').AppPackagesLibraryService
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AppLibraryPage
        focusSearchRequest={0}
        focusSearchRequestHandled={0}
        onFocusSearchRequestHandled={() => {}}
        preferences={defaultRailPreferences}
        onReorder={() => ''}
        onSetEnabled={() => {}}
        onOpen={() => {}}
        onReset={() => {}}
        appPackages={service}
      />
    ),
    root
  )
  for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  const tile = document.querySelector('[data-app-id="community.base64"]')!
  expect(tile.querySelector('[data-app-badge]')?.textContent).toBe('Community')
  // Installed, it is a tile in the grid and no longer listed under Community.
  expect(document.querySelector('[data-app-package="community.base64"]')).toBeNull()
  // Built-in apps carry no badge.
  expect(document.querySelectorAll('[data-app-badge]')).toHaveLength(1)
  // Uninstall sits below the sidebar toggle on the icon's trailing edge, not in the reorder row.
  const uninstall = tile.querySelector<HTMLButtonElement>('button[aria-label="Uninstall Base64"]')!
  expect(uninstall.closest('.workspace-app-library__tile-media')).not.toBeNull()
  expect(
    tile.querySelector('.workspace-app-library__reorder-actions [aria-label="Uninstall Base64"]')
  ).toBeNull()
  uninstall.click()
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  ;[...document.querySelectorAll<HTMLButtonElement>('button')]
    .find((button) => button.textContent?.trim() === 'Uninstall')!
    .click()
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  expect(calls).toEqual([['uninstall', 'community.base64', true]])
  unregisterApp('community.base64')
})

test('a search that finds only apps to install does not also say that nothing matches', async () => {
  const state = {
    sources: [
      {
        id: 'community',
        name: 'Community',
        kind: 'community',
        status: 'ready' as const,
        needsToken: false,
      },
    ],
    apps: [
      {
        id: 'community.jwt',
        name: 'JWT Decoder',
        publisher: 'Example',
        description: 'Reads tokens',
        kind: 'module' as const,
        source: 'community',
        verified: false,
        permissions: [],
        available: { version: '0.1.0', bytes: 1, unpackedBytes: 1 },
        updateAvailable: false,
      },
    ],
    revoked: [],
  }
  const service = {
    state: async () => state,
    refresh: async () => state,
  } as unknown as import('../../src/app-packages').AppPackagesLibraryService
  const mount = async (search: string) => {
    dispose?.()
    document.body.innerHTML = ''
    dispose = render(
      () => (
        <AppLibraryPage
          focusSearchRequest={0}
          focusSearchRequestHandled={0}
          onFocusSearchRequestHandled={() => {}}
          preferences={defaultRailPreferences}
          onReorder={() => ''}
          onSetEnabled={() => {}}
          onOpen={() => {}}
          onReset={() => {}}
          search={search}
          appPackages={service}
        />
      ),
      document.body
    )
    for (let index = 0; index < 20; index += 1)
      await new Promise((resolve) => setTimeout(resolve, 0))
  }
  await mount('jwt')
  expect(document.querySelector('[data-app-package="community.jwt"]')).not.toBeNull()
  expect(document.querySelector('.workspace-app-library__empty')).toBeNull()
  await mount('nothing at all')
  expect(document.querySelector('.workspace-app-library__empty')).not.toBeNull()
})

test('an app with no view of its own shows its name, not a button that opens nothing', async () => {
  const { registerApps, unregisterApp } = await import('@adea-ai/app-sdk/registry')
  const { defineApp, fullWidth } = await import('@adea-ai/app-sdk/define')
  const { setWorkspaceAppEnabled } = await import('../../src/workspace-apps')
  const { Package } = await import('@lucide/solid')
  const id = 'dev.example.card'
  registerApps(
    [
      defineApp({
        id,
        name: 'Card only',
        description: 'Only a Home card.',
        icon: Package,
        surface: 'dev',
        layout: fullWidth,
        widgets: [{ id: 'today', title: 'Today', icon: Package, body: async () => () => null }],
      }),
    ],
    'installed'
  )
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AppLibraryPage
        focusSearchRequest={0}
        focusSearchRequestHandled={0}
        onFocusSearchRequestHandled={() => {}}
        preferences={setWorkspaceAppEnabled(defaultRailPreferences, id, true)}
        onReorder={() => ''}
        onSetEnabled={() => {}}
        onOpen={() => {}}
        onReset={() => {}}
      />
    ),
    root
  )
  try {
    expect(document.querySelector('[aria-label="Open Agent"]')).not.toBeNull()
    expect(document.querySelector('[aria-label="Disable Card only"]')).not.toBeNull()
    expect(document.querySelector('[aria-label="Open Card only"]')).toBeNull()
  } finally {
    unregisterApp(id)
  }
})

const settle = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

test('disabling an app under Show enabled only says so and moves focus to the next app', async () => {
  const { createSignal, flush } = await import('solid-js')
  const [preferences, setPreferences] = createSignal(defaultRailPreferences)
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AppLibraryPage
        focusSearchRequest={0}
        focusSearchRequestHandled={0}
        onFocusSearchRequestHandled={() => {}}
        preferences={preferences()}
        onReorder={() => ''}
        onSetEnabled={(id) =>
          setPreferences((current) => ({ ...current, hidden: [...current.hidden, id] }))
        }
        onOpen={() => {}}
        onReset={() => setPreferences(defaultRailPreferences)}
      />
    ),
    root
  )
  flush()
  const named = (name: string) =>
    [...root.querySelectorAll<HTMLButtonElement>('button')].find(
      (candidate) =>
        candidate.getAttribute('aria-label') === name || candidate.textContent?.trim() === name
    )
  const said = () => root.querySelector('.workspace-app-library > [role="status"]')!.textContent
  root
    .querySelector<HTMLButtonElement>('button[aria-pressed="false"]:not([data-app-id] *)')!
    .click()
  await settle()
  const tiles = () => [...root.querySelectorAll<HTMLElement>('[data-app-id]')]
  const second = tiles()[1]!.dataset.appId
  const remove = [...tiles()[0]!.querySelectorAll<HTMLButtonElement>('button')].find((control) =>
    control.getAttribute('aria-label')?.startsWith('Disable ')
  )!
  const name = remove.getAttribute('aria-label')!.replace('Disable ', '')
  remove.focus()
  remove.click()
  await settle()
  expect(remove.isConnected).toBe(false)
  expect(said()).toBe(`${name} removed from your sidebar.`)
  expect(
    (document.activeElement as HTMLElement).closest<HTMLElement>('[data-app-id]')?.dataset.appId
  ).toBe(second)
  named('Reset Navigation')!.click()
  await settle()
  expect(said()).toBe('Default apps and order restored.')
})

test('the filtered grid follows registry and preference changes without replacing surviving tiles', async () => {
  const { createSignal, flush } = await import('solid-js')
  const { registerApps, unregisterApp } = await import('@adea-ai/app-sdk/registry')
  const { defineApp, fullWidth, view } = await import('@adea-ai/app-sdk/define')
  const { Package } = await import('@lucide/solid')
  const id = 'example.notes'
  const [preferences, setPreferences] = createSignal({
    ...defaultRailPreferences,
    order: ['dev', id, 'agent'],
    hidden: [] as string[],
  })
  const [search, setSearch] = createSignal('')
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AppLibraryPage
        focusSearchRequest={0}
        focusSearchRequestHandled={0}
        onFocusSearchRequestHandled={() => {}}
        preferences={preferences()}
        search={search()}
        enabledOnly
        onReorder={() => ''}
        onSetEnabled={() => {}}
        onOpen={() => {}}
        onReset={() => {}}
      />
    ),
    root
  )
  const tiles = () => [...root.querySelectorAll<HTMLElement>('[data-app-id]')]
  const ids = () => tiles().map((tile) => tile.dataset.appId)
  flush()
  expect(ids()).toEqual(['dev', 'agent'])
  const dev = tiles()[0]
  registerApps(
    [
      defineApp({
        id,
        name: 'Sample notes',
        description: 'Example',
        icon: Package,
        surface: 'dev',
        layout: fullWidth,
        main: view(async () => ({ MainView: () => null }), 'MainView'),
      }),
    ],
    'installed'
  )
  try {
    flush()
    expect(ids()).toEqual(['dev', id, 'agent'])
    expect(tiles()[0]).toBe(dev)
    const notes = tiles()[1]!
    setSearch('Sample notes')
    flush()
    expect(ids()).toEqual([id])
    expect(tiles()[0]).toBe(notes)
    expect(notes.getAttribute('draggable')).toBe('false')
    setSearch('')
    setPreferences({ version: 1, order: ['agent', id, 'dev'], hidden: ['dev'] })
    flush()
    expect(ids()).toEqual(['agent', id])
    expect(tiles()[1]).toBe(notes)
    expect(notes.getAttribute('draggable')).toBe('true')
    expect(
      notes
        .querySelector<HTMLButtonElement>('[aria-label="Move Sample notes right"]')!
        .getAttribute('aria-disabled')
    ).toBe('true')
  } finally {
    unregisterApp(id)
    flush()
  }
  expect(ids()).toEqual(['agent'])
})
