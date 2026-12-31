// Home-on-launch boot warm: when Home is the chosen launch destination, warm Home eagerly and
// leave Agent to the idle fallback instead of paying for both up front.
import { afterAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
window.happyDOM.setURL('https://adea.test/')
window.localStorage.setItem(
  'adea:home-settings:v1',
  JSON.stringify({ version: 1, openOnLaunch: true })
)

const warmTargets = [
  'workspace-navigation-entry',
  'conventional-workspace-entry',
  'home-app-view',
  'workspace-shell',
] as const

const requested: string[] = []
const appViews: Record<string, string> = {
  'conventional-workspace-entry':
    '../../../packages/apps/dist/agent/conventional-workspace-entry.js',
  'home-app-view': '../../../packages/apps/dist/home/home-app-view.js',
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
  window.localStorage.removeItem('adea:home-settings:v1')
  await GlobalRegistrator.unregister()
})

test('Home-on-launch warms Home eagerly and defers Agent fallback until idle', async () => {
  requested.length = 0
  idleCallbacks = []
  await import('../src/components/workspace-entry')
  await settleDynamicImports()

  expect(requested).toEqual(['workspace-navigation-entry', 'home-app-view'])
  expect(idleCallbacks).toHaveLength(1)

  idleCallbacks.shift()?.()
  await settleDynamicImports()
  expect(requested).toEqual([
    'workspace-navigation-entry',
    'home-app-view',
    'conventional-workspace-entry',
  ])
})
