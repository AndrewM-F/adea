// Playwright `test` for specs that mount an e2e harness through the app's dev server.
//
// Those specs load `/@fs/.../apps/web/e2e/helpers/<name>-app.tsx` from the app's dev server,
// which answers with the harness's unbundled module graph: thousands of requests per page load,
// repeated for every test because each test gets a fresh browser context. This `test` answers
// that one harness request instead with a module that loads the harness built once per worker
// with the app's client compile (bundled-harness-server.ts). The page, its routes, the app's
// stylesheet and every other dev-server module stay as they were.
//
// The built files are answered on the page's own origin under BUNDLE_PREFIX; loading them from
// the loopback bundle server instead is refused by Chromium's local network access checks.
import { test as base } from '../support/fixtures'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import { buildHarnesses, type BuiltHarnesses } from './bundled-harness-server'

export { expect } from '../support/fixtures'

/** Where a page loads the built harness files, on its own origin. */
export const BUNDLE_PREFIX = '/__adea-harness-bundle/'

// A harness entry the app's dev server would serve from the file system.
const HARNESS_ENTRY = /^\/@fs(\/.+\/apps\/web\/e2e\/helpers\/[\w.-]+-app\.tsx)$/

type HarnessBuilds = {
  /**
   * Builds a spec's harnesses before its test body. The worker's first call builds, in one
   * compile, every harness its run names (runHarnessEntries); later calls find theirs built.
   */
  prepare(specFile: string): Promise<void>
  /** The build for one harness entry, made the first time a page asks for it if not prepared. */
  get(entry: string): Promise<{ id: number; built: BuiltHarnesses }>
  /** The build that serves a BUNDLE_PREFIX path. */
  byId(id: number): BuiltHarnesses | undefined
}

// Harness entries a spec names, as the app's dev server would serve them: in its own source, or
// in a local helper it imports that builds the harness page (helpers/*-harness.ts).
function specHarnessEntries(specFile: string): string[] {
  const source = readFileSync(specFile, 'utf8')
  const helpers = [...source.matchAll(/from '(\.\/helpers\/[\w.-]+)'/g)]
    .map((match) => resolve(dirname(specFile), `${match[1]}.ts`))
    .filter((helper) => existsSync(helper))
  const texts = [source, ...helpers.map((helper) => readFileSync(helper, 'utf8'))]
  const names = new Set(texts.flatMap((text) => text.match(/[\w.-]+-app\.tsx/g) ?? []))
  return [...names]
    .map((name) => resolve(process.cwd(), 'apps/web/e2e/helpers', name))
    .filter((entry) => existsSync(entry))
}

// Every harness the specs of this run name. scripts/e2e/e2e-playwright.mjs passes the run's spec
// files in ADEA_E2E_SPECS; without it (a spec run by hand) the set is the requesting spec's own.
// One compile of all of them costs about two single-harness compiles, because the harnesses share
// the app's module graph: 21 harnesses build in about 11 s, against 5 to 6 s each one by one.
function runHarnessEntries(specFile: string): string[] {
  const specs = (process.env.ADEA_E2E_SPECS ?? '')
    .split('\n')
    .filter(Boolean)
    .map((spec) => resolve(process.cwd(), spec))
    .filter((spec) => existsSync(spec) && readFileSync(spec, 'utf8').includes('app-harness-test'))
  if (!specs.includes(specFile)) specs.push(specFile)
  return [...new Set(specs.flatMap(specHarnessEntries))]
}

export const test = base.extend<
  { bundledAppHarness: void; prebuiltAppHarness: void },
  { harnessBuilds: HarnessBuilds }
>({
  harnessBuilds: [
    // oxlint-disable-next-line no-empty-pattern -- Playwright requires the fixture argument shape.
    async ({}, use) => {
      const pending = new Map<string, Promise<{ id: number; built: BuiltHarnesses }>>()
      const done = new Map<number, BuiltHarnesses>()
      let builds = 0
      const buildAll = (entries: string[]) => {
        const id = builds++
        const build = buildHarnesses(Object.fromEntries(entries.map((entry) => [entry, entry])), {
          app: true,
          base: `${BUNDLE_PREFIX}${id}/`,
        }).then((built) => {
          done.set(id, built)
          return { id, built }
        })
        for (const entry of entries) pending.set(entry, build)
        return build
      }
      const get = (entry: string) => pending.get(entry) ?? buildAll([entry])
      let batched = false
      await use({
        async prepare(specFile) {
          if (!batched) {
            batched = true
            const missing = runHarnessEntries(specFile).filter((entry) => !pending.has(entry))
            // A harness that fails to compile fails the shared compile, so each entry then
            // builds on its own and only the specs that name the broken harness fail.
            if (missing.length)
              await buildAll(missing).catch(() => {
                for (const entry of missing) pending.delete(entry)
              })
          }
          await Promise.all(specHarnessEntries(specFile).map(get))
        },
        get,
        byId: (id) => done.get(id),
      })
      for (const built of done.values()) built.dispose()
    },
    { scope: 'worker' },
  ],
  bundledAppHarness: [
    async ({ context, harnessBuilds }, use) => {
      await context.route(
        (url) => HARNESS_ENTRY.test(url.pathname),
        async (route) => {
          const entry = HARNESS_ENTRY.exec(new URL(route.request().url()).pathname)![1]!
          const { id, built } = await harnessBuilds.get(decodeURIComponent(entry))
          const module = built.modules.get(decodeURIComponent(entry))!
          const prefix = `${BUNDLE_PREFIX}${id}/`
          // The dev server's module applied the harness's styles before the harness ran, so this
          // one waits for its stylesheets to load and then imports the built entry in its place.
          const body = [
            `await Promise.all(${JSON.stringify(module.css.map((file) => prefix + file))}.map((href) => {`,
            `  const link = document.createElement('link')`,
            `  link.rel = 'stylesheet'`,
            `  link.href = href`,
            `  const loaded = new Promise((settle) => { link.onload = settle; link.onerror = settle })`,
            `  document.head.append(link)`,
            `  return loaded`,
            `}))`,
            // A dynamic import, so the harness runs only after its styles apply.
            `await import(${JSON.stringify(prefix + module.file)})`,
          ].join('\n')
          await route.fulfill({ status: 200, contentType: 'text/javascript', body })
        }
      )
      await context.route(`**${BUNDLE_PREFIX}**`, async (route) => {
        const rest = new URL(route.request().url()).pathname.slice(BUNDLE_PREFIX.length)
        const slash = rest.indexOf('/')
        const built = harnessBuilds.byId(Number(rest.slice(0, slash)))
        const file = built?.file(decodeURIComponent(rest.slice(slash)))
        if (!file) return route.fulfill({ status: 404, body: 'Not found' })
        return route.fulfill({ status: 200, contentType: file.contentType, body: file.body })
      })
      await use()
    },
    { auto: true },
  ],
  // A worker builds a harness the first time a page asks for it. On a loaded runner that build
  // can outlast the spec's first 15 s expectation, and a failed test restarts the worker, so its
  // retry rebuilds and fails the same way. Building the spec's harnesses before the test body,
  // under this fixture's own time budget, leaves the test's expectations to the page alone.
  prebuiltAppHarness: [
    async ({ harnessBuilds }, use, testInfo) => {
      await harnessBuilds.prepare(testInfo.file)
      await use()
    },
    { auto: true, timeout: 180_000 },
  ],
})
