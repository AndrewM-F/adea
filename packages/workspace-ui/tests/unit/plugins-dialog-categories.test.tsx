// Plugins › the Plugins / Skills switch: each catalog has its own Discover and Installed tabs, the
// switch shares the tabs row, and each catalog reopens on the tab it was left on.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
const { render } = await import('@solidjs/web')
const { PluginsDialog } = await import('../../src/plugins-dialog')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

const provider = { list: async () => [], requestInstall: async () => [] }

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
