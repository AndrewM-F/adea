// Plugins › the Plugins / Skills switch: each catalog has its own Discover and Installed tabs, the
// switch shares the tabs row, and each catalog reopens on the tab it was left on.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { WorkspacePlugin } from '../../src/platform'

GlobalRegistrator.register()
const { render } = await import('@solidjs/web')
const { PluginsDialog } = await import('../../src/plugins-dialog')
const { Toaster } = await import('@adea-ai/ui/components/ui/toast')
const { until } = await import('./until')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

type WorkspacePlugin = import('../../src/platform').WorkspacePlugin

const plugin = (
  name: string,
  installationStatus: WorkspacePlugin['installationStatus']
): WorkspacePlugin => ({
  auth: 'workspace',
  capabilities: [],
  category: 'Productivity',
  description: '',
  iconKey: name,
  id: name,
  installationStatus,
  installed: installationStatus === 'installed',
  kind: 'skill',
  name,
  ownership: 'public',
  publisher: 'Acme',
  source: 'acme',
  surfaces: ['skill'],
})
const listing = (...plugins: WorkspacePlugin[]) => ({
  cacheIdentity: () => plugins.map((entry) => entry.id).join(),
  list: async () => plugins,
  requestInstall: async () => plugins,
})
const provider = listing(plugin('Notes', 'available'))

const tabs = () =>
  [...document.querySelectorAll<HTMLElement>('[role="tab"]')].map((tab) => ({
    label: tab.textContent?.trim(),
    selected: tab.getAttribute('aria-selected') === 'true',
    element: tab,
  }))
const switchItem = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[data-slot="catalog-browser-tabs-row"] button')].find(
    (item) => item.textContent?.trim() === name
  )!

test('Plugins and Skills each show Discover and Installed', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(() => <PluginsDialog open onClose={() => {}} provider={provider} />, root)
  await settle()
  expect(switchItem('Plugins')).toBeDefined()
  expect(tabs().map((tab) => tab.label)).toEqual(['Discover', 'Installed'])
  expect(document.querySelector('[aria-label="Search plugins"]')).not.toBeNull()

  // Installed, then over to Skills: Skills opens on its own Discover.
  tabs()[1]!.element.click()
  await settle()
  switchItem('Skills').click()
  await settle()
  expect(tabs().map((tab) => tab.label)).toEqual(['Discover', 'Installed'])
  expect(tabs()[0]!.selected).toBe(true)
  expect(document.querySelector('[aria-label="Skills view"]')).not.toBeNull()
  expect(document.querySelector('[data-slot="plugins-skills-scroller"]')).not.toBeNull()
  expect(document.querySelector('[aria-label="Search plugins"]')).toBeNull()

  // Back to Plugins: it reopens on Installed, where it was left.
  switchItem('Plugins').click()
  await settle()
  expect(document.querySelector('[aria-label="Plugins view"]')).not.toBeNull()
  expect(tabs().find((tab) => tab.selected)?.label).toBe('Installed')
  dispose()
  root.remove()
})

const button = (label: string) =>
  [...document.querySelectorAll('button')].find((each) => each.textContent?.trim() === label)
const entry = () => document.querySelector<HTMLElement>('[data-catalog-entry-id]')

test('signed out, the catalog is open and Add offers the sign-in it needs', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  let installs = 0
  let signIns = 0
  const sample: WorkspacePlugin = {
    auth: 'workspace',
    category: 'Productivity',
    capabilities: [],
    description: 'A plugin.',
    iconKey: 'missing',
    id: 'plugin:fixture:sample',
    kind: 'connector',
    name: 'Sample plugin',
    ownership: 'public',
    publisher: 'Fixture',
    source: 'fixture',
    surfaces: ['mcp'],
    installed: false,
    installationStatus: 'available',
  }
  const catalog = {
    list: async () => [sample],
    requestInstall: async () => {
      installs += 1
      return [sample]
    },
  }
  const dispose = render(
    () => (
      <>
        <Toaster position="bottom-right" />
        <PluginsDialog
          open
          onClose={() => {}}
          onSignIn={() => void (signIns += 1)}
          provider={catalog}
        />
      </>
    ),
    root
  )
  await until(() => entry() !== null, 'the catalog')
  entry()!.click()
  await until(() => button('Add') !== undefined, 'the plugin')
  button('Add')!.click()
  await until(() => button('Sign in') !== undefined, 'the sign-in offer')
  expect(document.body.textContent).toContain('Adding a plugin needs an ADEA account.')
  button('Sign in')!.click()
  expect(signIns).toBe(1)
  expect(installs).toBe(0)
  dispose()
  root.remove()
})

const named = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => item.textContent?.trim() === name
  )

test('Add keeps keyboard focus while it installs and once it is installed', async () => {
  const notes = {
    id: 'notes',
    name: 'Notes',
    description: 'Quick notes',
    category: 'Productivity',
    kind: 'connector' as const,
    publisher: 'Example',
    source: 'Adea',
    surfaces: [],
    permissions: [],
    capabilities: [],
    installed: false,
    installationStatus: 'available' as const,
  }
  const installed = Promise.withResolvers<void>()
  const requested: string[] = []
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <PluginsDialog
        open
        onClose={() => {}}
        provider={{
          list: async () => [notes],
          requestInstall: async (id) => {
            requested.push(id)
            await installed.promise
            return [{ ...notes, installed: true, installationStatus: 'installed' as const }]
          },
        }}
      />
    ),
    root
  )
  await settle()
  ;[...document.querySelectorAll<HTMLButtonElement>('button')]
    .find(
      (item) =>
        item.textContent?.includes('Quick notes') ||
        item.getAttribute('aria-label')?.includes('Notes')
    )!
    .click()
  await settle()
  const add = named('Add')!
  add.focus()
  add.click()
  await settle()
  // A native `disabled` would drop the focus; the browser does so, the test DOM does not.
  expect(add.disabled).toBe(false)
  expect(add.getAttribute('aria-disabled')).toBe('true')
  add.click()
  installed.resolve()
  await settle()
  expect(requested).toEqual(['notes'])
  // The catalog's answer draws the plugin again; focus lands on the same button's successor.
  expect((document.activeElement as HTMLElement).textContent?.trim()).toBe('Installed')
  expect((document.activeElement as HTMLElement).getAttribute('data-slot')).toBe('button')
  dispose()
  root.remove()
})

test('a catalog that did not load is read again in place', async () => {
  let offline = true
  let reads = 0
  const flaky = {
    list: async () => {
      reads += 1
      if (offline) throw new Error('offline')
      return []
    },
    requestInstall: async () => [],
  }
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(() => <PluginsDialog open onClose={() => {}} provider={flaky} />, root)
  await settle()
  expect(document.body.textContent).toContain('Plugin catalog unavailable')
  const retry = [...document.querySelectorAll('button')].find(
    (item) => item.textContent?.trim() === 'Try again'
  )
  offline = false
  retry!.click()
  await settle()
  expect(reads).toBe(2)
  expect(document.body.textContent).not.toContain('Plugin catalog unavailable')
  dispose()
  root.remove()
})

test('plugins nobody can add are not listed, an installed one is', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  const mixed = listing(
    plugin('Addable', 'available'),
    plugin('Kept', 'installed'),
    plugin('Blocked', 'unavailable')
  )
  const dispose = render(() => <PluginsDialog open onClose={() => {}} provider={mixed} />, root)
  await settle()
  expect(document.body.textContent).toContain('2 plugins')
  expect(document.body.textContent).toContain('Addable')
  expect(document.body.textContent).toContain('Kept')
  expect(document.body.textContent).not.toContain('Blocked')
  dispose()
  root.remove()
})

test('with no plugin to list, Plugins opens on Skills, at once the next time', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  const blocked = listing(plugin('Blocked', 'unavailable'))
  const open = () =>
    render(() => <PluginsDialog open onClose={() => {}} provider={blocked} />, root)
  let dispose = open()
  await settle()
  expect(switchItem('Plugins')).toBeUndefined()
  expect(document.querySelector('[aria-label="Skills view"]')).not.toBeNull()
  expect(tabs().map((tab) => tab.label)).toEqual(['Discover', 'Installed'])
  tabs()[1]!.element.click()
  await settle()
  expect(tabs()[1]!.selected).toBe(true)
  dispose()

  dispose = open()
  await settle(0)
  expect(document.querySelector('[aria-label="Search plugins"]')).toBeNull()
  dispose()
  root.remove()
})
