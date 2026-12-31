// First install, boot warm: an optional view is requested only after opt-in (#536).
//
// `src/components/workspace-entry.tsx` warms chunks the moment it loads — before any rail,
// any App Library click and any preference write — by reading the stored rail preferences and
// resolving the requested destination. That pass is the one place a fresh profile can pull an
// optional view's bytes: the Virtual shell and both Agent Sim designer entries are imported
// directly from it. The decision itself is pure (`resolveWorkspaceApp`), but nothing pins the
// wiring. An ungated warm still passes the dev package boundary test (which pins only the
// Dev package), the client bundle budgets test (chunk bytes, not which chunks a first
// install fetches) and `start/browser/entry.e2e.ts` (its first-load trace rejects only the
// model-viewer/three/agent-sim patterns, never `workspace-shell-*`).
//
// So the real entry module runs here in a fresh profile whose storage has never held a rail
// record, following an old link into the Virtual view and both designer surfaces
// (`?view=virtual&roomDesigner=1&characterDesigner=1` — the strongest first-install request),
// with the warm targets spied through `mock.module`. The exact set of requested modules is the
// assertion: the navigation entry and the Chat surface warm — the pass ran, and an un-enabled
// deep link resolves to the Chat default — while the Virtual shell and the designer entries are
// never requested. The first-install and opt-in assertions use separate test processes so
// their mocked modules and browser storage cannot cross-contaminate each other.
import { afterAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
window.happyDOM.setURL('https://adea.test/?view=virtual&roomDesigner=1&characterDesigner=1')

/** Every chunk the entry's warm pass can import at load, as it is named on disk. */
const warmTargets = [
  'workspace-navigation-entry',
  'conventional-workspace-entry',
  'home-app-view',
  'workspace-shell',
  'room-designer-entry',
  'character-designer-entry',
] as const

/** The chunk imports the entry actually performed, in request order. */
const requested: string[] = []
// The Agent, Home and Virtual views are their apps' main regions in packages/apps (as built, which
// is what the entry's `@adea-ai/apps` import resolves to here); the rest are web components.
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

/** Let Bun's dynamic module loader finish imports started by the entry module. */
async function settleDynamicImports() {
  // Let fire-and-forget import() calls reach the module loader, then await each
  // module observed by its mock factory instead of waiting an arbitrary duration.
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  await Promise.all([...new Set(requested)].map((name) => import(specifier(name))))
}

afterAll(async () => {
  if (previousIdleCallback === undefined) delete globalThis.requestIdleCallback
  else globalThis.requestIdleCallback = previousIdleCallback
  await GlobalRegistrator.unregister()
})

test('a first install warms Chat only and never requests an optional view before opt-in', async () => {
  requested.length = 0
  idleCallbacks = []
  await import('../src/components/workspace-entry')
  await settleDynamicImports()

  // Navigation is needed immediately and Chat remains a legitimate fallback warm.
  expect(requested).toEqual(['workspace-navigation-entry', 'conventional-workspace-entry'])
  expect(idleCallbacks).toHaveLength(1)

  idleCallbacks.shift()?.()
  await settleDynamicImports()
  // The idle Chat import deduplicates; no Virtual or designer chunk was requested.
  expect(requested).toEqual(['workspace-navigation-entry', 'conventional-workspace-entry'])
})
