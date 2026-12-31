// Catalog projection reuse: unchanged plugins are projected once and keep their row DOM across
// searches, while a fresh plugin record is still drawn from its new values.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { WorkspacePlugin } from '../../src/platform'
import { promisesSettled, until } from './until'

GlobalRegistrator.register()
const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { PluginsDialog } = await import('../../src/plugins-dialog')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const categories = [
  'Productivity',
  'Communication',
  'Developer Tools',
  'Data & Analytics',
  'Business & Operations',
  'Finance',
  'Creativity',
  'Education & Research',
  'Scientific Research',
  'Security',
] as const

function pluginAt(index: number): WorkspacePlugin {
  const name = `Plugin ${String(index).padStart(3, '0')}`
  const position = Math.floor(index / categories.length)
  return {
    auth: 'workspace',
    capabilities: [`${name} capability`],
    category: categories[index % categories.length]!,
    description: position < 3 ? `${name} needle match` : `${name} ordinary row`,
    iconKey: `icon-${index}`,
    id: `plugin:fixture:${index}`,
    installationStatus: index % 4 === 0 ? 'installed' : 'available',
    installed: index % 4 === 0,
    kind: index % 2 === 0 ? 'skill' : 'connector',
    keywords: ['fixture', `kw-${index}`],
    name,
    ownership: 'public',
    publisher: 'Fixture',
    source: 'fixture',
    surfaces: index % 2 === 0 ? ['skill'] : ['mcp'],
    ...(index < 6
      ? {
          productGroupingKey: [
            'gmail',
            'github',
            'google-drive',
            'google-calendar',
            'notion',
            'slack',
          ][index],
        }
      : {}),
  }
}

function readCounts(plugins: readonly WorkspacePlugin[]) {
  const reads: Record<string, number> = {}
  const wrapped = plugins.map(
    (plugin) =>
      new Proxy(plugin, {
        get(target, property, receiver) {
          if (typeof property === 'string') reads[property] = (reads[property] ?? 0) + 1
          return Reflect.get(target, property, receiver)
        },
      })
  )
  const reset = () => {
    for (const key of Object.keys(reads)) delete reads[key]
  }
  return { wrapped, reads, reset }
}

const queryInput = () =>
  document.querySelector<HTMLInputElement>('input[aria-label="Search plugins"]')!
const setQuery = (value: string) => {
  const input = queryInput()
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}
const statusText = () =>
  [...document.querySelectorAll<HTMLElement>('[role="status"]')]
    .map((node) => node.textContent?.trim() ?? '')
    .join('|')
const rowFor = (id: string) =>
  [...document.querySelectorAll<HTMLElement>('[data-catalog-entry-id]')].find(
    (node) => node.getAttribute('data-catalog-entry-id') === id
  )

test('a warm search reuses projected entries and keeps unchanged row logos without rereading plugin fields', async () => {
  const { wrapped, reads, reset } = readCounts(
    Array.from({ length: 120 }, (_, index) => pluginAt(index))
  )
  const provider = {
    cacheIdentity: () => 'projection-fixture',
    list: async () => wrapped,
    requestInstall: async () => wrapped,
  }
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(() => <PluginsDialog open onClose={() => {}} provider={provider} />, root)
  await until(() => statusText().includes('120 plugins'), 'the full catalog')

  // Warm the search haystacks for every listed plugin through one full scan.
  setQuery('warm')
  await until(() => statusText().includes('0 plugins'), 'the warm scan')
  setQuery('')
  await until(() => statusText().includes('120 plugins'), 'the cleared search')
  await promisesSettled()

  const rowBefore = rowFor('plugin:fixture:10')!
  const logoBefore = rowBefore.querySelector('.plugin-logo')
  expect(logoBefore).not.toBeNull()

  reset()
  setQuery('needle')
  await until(() => statusText().includes('30 plugins'), 'the matching search')
  await promisesSettled()

  // Only the filter eligibility and grouping fields may be read: the projection fields are cached,
  // and no new preview row (which would create a new logo) should appear from the narrowed set.
  expect(reads.installationStatus).toBe(120)
  expect(reads.category).toBe(30)
  for (const field of ['id', 'name', 'description', 'publisher', 'installed']) {
    expect(reads[field] ?? 0).toBe(0)
  }

  const rowAfter = rowFor('plugin:fixture:10')
  expect(rowAfter).toBe(rowBefore)
  expect(rowAfter!.querySelector('.plugin-logo')).toBe(logoBefore)
  expect(rowAfter!.querySelector('.plugin-logo')).not.toBeNull()

  dispose()
  root.remove()
})

test('a fresh plugin record with the same id is projected from its new values', async () => {
  const first: WorkspacePlugin = {
    auth: 'workspace',
    capabilities: ['Run first'],
    category: 'Productivity',
    description: 'First description oldmarker',
    iconKey: 'first',
    id: 'plugin:fixture:changed',
    installationStatus: 'available',
    installed: false,
    kind: 'connector',
    name: 'First plugin',
    ownership: 'public',
    publisher: 'Fixture',
    source: 'fixture',
    surfaces: ['mcp'],
  }
  const second: WorkspacePlugin = {
    ...first,
    description: 'Second description newmarker',
    installationStatus: 'installed',
    installed: true,
    name: 'Second plugin',
  }
  let current: readonly WorkspacePlugin[] = [first]
  const provider = {
    cacheIdentity: () => 'changed-fixture',
    list: async () => current,
    requestInstall: async () => current,
  }
  const [open, setOpen] = createSignal(true)
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => <PluginsDialog open={open()} onClose={() => {}} provider={provider} />,
    root
  )
  await until(
    () => document.body.textContent?.includes('First plugin') === true,
    'the first record'
  )

  current = [second]
  setOpen(false)
  await promisesSettled()
  setOpen(true)
  await until(
    () => document.body.textContent?.includes('Second plugin') === true,
    'the fresh record'
  )
  expect(document.body.textContent).toContain('Second description newmarker')
  expect(document.body.textContent).not.toContain('First description')

  setQuery('newmarker')
  await until(() => statusText().includes('1 plugin'), 'the fresh search match')
  setQuery('oldmarker')
  await until(() => statusText().includes('0 plugins'), 'the retired search text')

  dispose()
  root.remove()
})
