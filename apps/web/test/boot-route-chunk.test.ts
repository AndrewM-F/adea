// The boot chunk must hold every page route module the route tree imports (adea-ai/adea#267).
// A route module left out lands in the entry chunk, which imports boot, so boot's route tree
// reads the route before it exists and every page fails to hydrate.
import { expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, posix } from 'node:path'

import { BOOT_PAGE_ROUTE_MODULES, entryFoundationGroups } from '../start/client-bundle'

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

const themesModule = (name: string) => `/node_modules/@adea-ai/themes/dist/${name}`
const uiLibModule = (name: string) => `/node_modules/@adea-ai/ui/src/lib/${name}.ts`

// The theme chunk loads before the chunks that paint with it. A module its files import but no
// startup group names lands in whichever chunk uses it first. ui 0.183.8's contrast-tokens landed
// beside the theme library, which imports the theme chunk back: the accent list was read before it
// existed, and the app stayed on "Opening workspace" with every build check green. theme-types may
// keep a chunk of its own: it imports nothing, so it cannot import the theme chunk back.
test('a startup group names every ui module the theme chunk imports', () => {
  const lib = join(import.meta.dir, '../../../node_modules/@adea-ai/ui/src/lib')
  const patterns = entryFoundationGroups.flatMap(({ modules }) => [...modules])
  const theme = entryFoundationGroups.find(({ name }) => name === 'theme')!
  const names = readdirSync(lib)
    .filter((file) => file.endsWith('.ts'))
    .map((file) => file.slice(0, -'.ts'.length))
    .filter((name) => theme.modules.some((pattern) => pattern.test(uiLibModule(name))))
  expect(names).toContain('theme-css')
  for (const name of names) {
    const source = readFileSync(join(lib, `${name}.ts`), 'utf8')
    for (const [, imported] of source.matchAll(
      /^(?:import|export)(?! type)[^'"]*?from '\.\/([\w.-]+)'/gm
    )) {
      if (imported === 'theme-types') continue
      expect([
        name,
        imported,
        patterns.some((pattern) => pattern.test(uiLibModule(imported!))),
      ]).toEqual([name, imported!, true])
    }
  }
})

// The themes package splits its own files too: 0.13.48 moved colour maths into render.js and
// step-search.js, which left the theme chunk and stopped the app the same way.
test('a startup group names every themes module the theme chunk imports', () => {
  const ui = realpathSync(join(import.meta.dir, '../../../node_modules/@adea-ai/ui'))
  const dist = join(ui, '..', 'themes', 'dist')
  const patterns = entryFoundationGroups.flatMap(({ modules }) => [...modules])
  const theme = entryFoundationGroups.find(({ name }) => name === 'theme')!
  const names = [...new Bun.Glob('**/*.js').scanSync(dist)]
    .map((name) => name.replaceAll('\\', '/'))
    .filter((name) => theme.modules.some((pattern) => pattern.test(themesModule(name))))
  expect(names).toContain('oklch.js')
  const missing = names.flatMap((name) =>
    [
      ...readFileSync(join(dist, name), 'utf8').matchAll(
        /^(?:import|export)[^'"]*?from '(\.[^']+)'/gm
      ),
    ]
      .map(([, imported]) => posix.join(posix.dirname(name), imported!))
      .filter((imported) => !patterns.some((pattern) => pattern.test(themesModule(imported))))
      .map((imported) => `${name} imports ${imported}`)
  )
  expect(missing).toEqual([])
})
