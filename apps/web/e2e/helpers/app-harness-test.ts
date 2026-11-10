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
import { test as base } from '@playwright/test'

import { buildHarnesses, type BuiltHarnesses } from './bundled-harness-server'

export { expect } from '@playwright/test'

/** Where a page loads the built harness files, on its own origin. */
export const BUNDLE_PREFIX = '/__adea-harness-bundle/'

// A harness entry the app's dev server would serve from the file system.
const HARNESS_ENTRY = /^\/@fs(\/.+\/apps\/web\/e2e\/helpers\/[\w.-]+-app\.tsx)$/

type HarnessBuilds = {
  /** The build for one harness entry, made the first time a page asks for it. */
  get(entry: string): Promise<{ id: number; built: BuiltHarnesses }>
  /** The build that serves a BUNDLE_PREFIX path. */
  byId(id: number): BuiltHarnesses | undefined
}

export const test = base.extend<{ bundledAppHarness: void }, { harnessBuilds: HarnessBuilds }>({
  harnessBuilds: [
    // oxlint-disable-next-line no-empty-pattern -- Playwright requires the fixture argument shape.
    async ({}, use) => {
      const pending = new Map<string, Promise<{ id: number; built: BuiltHarnesses }>>()
      const done = new Map<number, BuiltHarnesses>()
      await use({
        get(entry) {
          let build = pending.get(entry)
          if (!build) {
            const id = pending.size
            build = buildHarnesses(
              { [entry]: entry },
              { app: true, base: `${BUNDLE_PREFIX}${id}/` }
            ).then((built) => {
              done.set(id, built)
              return { id, built }
            })
            pending.set(entry, build)
          }
          return build
        },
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
})
