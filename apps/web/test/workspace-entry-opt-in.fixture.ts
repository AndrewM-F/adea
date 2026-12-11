import { afterAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
window.happyDOM.setURL('https://adea.test/?view=virtual&roomDesigner=1&characterDesigner=1')
window.localStorage.setItem(
  'adea:rail-preferences:v1',
  JSON.stringify({ version: 1, order: ['virtual', 'agent', 'dev'], hidden: [] })
)

const warmTargets = [
  'workspace-navigation-entry',
  'conventional-workspace-entry',
  'workspace-shell',
  'room-designer-entry',
  'character-designer-entry',
] as const
const requested: string[] = []
// The Agent and Virtual views are their apps' main regions in packages/apps (as built, which is
// what the entry's `@adea-ai/apps` import resolves to here); the rest are web components.
const appViews: Record<string, string> = {
  'conventional-workspace-entry':
    '../../../packages/apps/dist/agent/conventional-workspace-entry.js',
  'workspace-shell': '../../../packages/apps/dist/virtual/workspace-shell.js',
}
const specifier = (name: string) =>
  new URL(appViews[name] ?? `../src/components/${name}.tsx`, import.meta.url).pathname
for (const name of warmTargets) {
  mock.module(specifier(name), () => {
    requested.push(name)
    return { [name]: () => null }
  })
}

let idleCallbacks: Array<() => void> = []
const previousIdleCallback = globalThis.requestIdleCallback
globalThis.requestIdleCallback = ((callback: IdleRequestCallback) => {
  idleCallbacks.push(() => callback({ didTimeout: false, timeRemaining: () => 50 }))
  return idleCallbacks.length
}) as typeof requestIdleCallback

async function settleDynamicImports() {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  await Promise.all([...new Set(requested)].map((name) => import(specifier(name))))
}

afterAll(async () => {
  if (previousIdleCallback === undefined) delete globalThis.requestIdleCallback
  else globalThis.requestIdleCallback = previousIdleCallback
  window.localStorage.removeItem('adea:rail-preferences:v1')
  await GlobalRegistrator.unregister()
})

test('a stored Virtual preference and designer URL opt-ins warm their targets', async () => {
  await import('../src/components/workspace-entry')
  await settleDynamicImports()

  expect(requested).toEqual([
    'workspace-navigation-entry',
    'workspace-shell',
    'room-designer-entry',
    'character-designer-entry',
  ])
  expect(idleCallbacks).toHaveLength(1)

  idleCallbacks.shift()?.()
  await settleDynamicImports()
  expect(requested).toEqual([
    'workspace-navigation-entry',
    'workspace-shell',
    'room-designer-entry',
    'character-designer-entry',
    'conventional-workspace-entry',
  ])
})
