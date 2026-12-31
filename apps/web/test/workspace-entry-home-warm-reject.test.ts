// Failed Home warm must not trigger an unhandled rejection or drop the idle Agent fallback.
import { afterAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
window.happyDOM.setURL('https://adea.test/?app=home')

const requested: string[] = []
const appViews: Record<string, string> = {
  'conventional-workspace-entry':
    '../../../packages/apps/dist/agent/conventional-workspace-entry.js',
  'home-app-view': '../../../packages/apps/dist/home/home-app-view.js',
  'workspace-shell': '../../../packages/apps/dist/virtual/workspace-shell.js',
}
const specifier = (name: string) =>
  new URL(appViews[name] ?? `../src/components/${name}.tsx`, import.meta.url).pathname

for (const name of [
  'workspace-navigation-entry',
  'conventional-workspace-entry',
  'workspace-shell',
]) {
  mock.module(specifier(name), () => {
    requested.push(name)
    return { [name]: () => null }
  })
}
mock.module(specifier('home-app-view'), () => {
  requested.push('home-app-view')
  throw new Error('simulated offline Home chunk failure')
})

let idleCallbacks: Array<() => void> = []
const previousIdleCallback = globalThis.requestIdleCallback
globalThis.requestIdleCallback = ((callback: IdleRequestCallback) => {
  idleCallbacks.push(() => callback({ didTimeout: false, timeRemaining: () => 50 }))
  return idleCallbacks.length
}) as typeof requestIdleCallback

afterAll(async () => {
  if (previousIdleCallback === undefined) delete globalThis.requestIdleCallback
  else globalThis.requestIdleCallback = previousIdleCallback
  await GlobalRegistrator.unregister()
})

test('Home warm failure still schedules idle Agent fallback without unhandled rejection', async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  try {
    requested.length = 0
    idleCallbacks = []
    await import('../src/components/workspace-entry')
    await new Promise<void>((resolve) => setTimeout(resolve, 20))

    expect(unhandled).toEqual([])
    expect(requested).toEqual(['workspace-navigation-entry', 'home-app-view'])
    expect(idleCallbacks).toHaveLength(1)

    idleCallbacks.shift()?.()
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    expect(unhandled).toEqual([])
    expect(requested).toEqual([
      'workspace-navigation-entry',
      'home-app-view',
      'conventional-workspace-entry',
    ])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})
