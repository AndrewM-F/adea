// The boot chunk must hold every page route module the route tree imports (adea-ai/adea#267).
// A route module left out lands in the entry chunk, which imports boot, so boot's route tree
// reads the route before it exists and every page fails to hydrate.
import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { BOOT_PAGE_ROUTE_MODULES } from '../start/client-bundle'

const start = join(import.meta.dir, '..', 'src', 'start')

/** The route modules routeTree.gen.ts imports, as the absolute ids the bundler sees. */
function routeTreeImports(): string[] {
  const tree = readFileSync(join(start, 'routeTree.gen.ts'), 'utf8')
  return [...tree.matchAll(/from '\.\/(routes\/[^']+)'/g)].map((match) => {
    const base = join(start, match[1]!)
    const file = ['.tsx', '.ts'].map((extension) => base + extension).find(existsSync)
    if (!file) throw new Error(`route module not found: ${match[1]}`)
    return file.replaceAll('\\', '/')
  })
}

test('every page route the route tree imports is held in the boot chunk', () => {
  const imports = routeTreeImports()
  const pages = imports.filter((module) => !module.includes('/routes/api/'))
  expect(pages.length).toBeGreaterThan(5)
  for (const id of pages) expect([id, BOOT_PAGE_ROUTE_MODULES.test(id)]).toEqual([id, true])
  // The routes that once fell out, so the boot route tree read them before they existed.
  for (const route of ['auth/delete-account.tsx', 'auth/reset-password.tsx', 'auth/sign-in.tsx'])
    expect(pages.some((module) => module.endsWith(`/routes/${route}`))).toBe(true)
})

test('server routes and lazily split route components stay out of boot', () => {
  for (const id of routeTreeImports().filter((module) => module.includes('/routes/api/')))
    expect([id, BOOT_PAGE_ROUTE_MODULES.test(id)]).toEqual([id, false])
  const page = join(start, 'routes', 'auth', 'sign-in.tsx').replaceAll('\\', '/')
  expect(BOOT_PAGE_ROUTE_MODULES.test(`${page}?tsr-split=component`)).toBe(false)
})
