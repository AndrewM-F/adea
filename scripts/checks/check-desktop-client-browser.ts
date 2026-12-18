// Actual packaged client, synthetic bridge: entry and refused-bootstrap recovery
// only. No credentials, cloud calls, native authority, or PTY certification.
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, expect, type Browser } from '@playwright/test'
import { Effect } from 'effect'

import { hostNative, hostSync, runHostMain } from '../tooling/host-effect.ts'

declare global {
  interface Window {
    /** Every command the synthetic bridge was asked for, in order. */
    fixtureBridgeCalls: string[]
  }
}

const client = fileURLToPath(new URL('../../apps/web/dist-desktop/client/', import.meta.url))
const evidenceRoot = new URL('../../apps/web/dist-desktop/.checks/', import.meta.url)
const contentTypes: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
}

/** Checks the packaged client and the module evidence its build recorded. */
const inspectPackagedClient = hostNative(async () => {
  await readFile(resolve(client, 'index.html')) // Missing artifact is a failure, never a skip.
  const modules = JSON.parse(await readFile(new URL('client-modules.json', evidenceRoot), 'utf8'))
  const renderedModules = JSON.parse(
    await readFile(new URL('client-rendered-modules.json', evidenceRoot), 'utf8')
  ) as string[]
  expect(Array.isArray(modules) && modules.length > 0).toBe(true)
  expect(modules.every((id: unknown) => typeof id === 'string')).toBe(true)
  expect(Array.isArray(renderedModules) && renderedModules.length > 0).toBe(true)
  expect(renderedModules.every((id) => typeof id === 'string' && modules.includes(id))).toBe(true)
  expect(renderedModules.some((id) => id.endsWith('/terminal/fixture-terminal-pane.tsx'))).toBe(
    false
  )
  for (const component of ['desktop-workspace-entry', 'dev-session-chat']) {
    expect(
      renderedModules.some((id) => id.endsWith(`/apps/web/src/components/${component}.tsx`))
    ).toBe(true)
  }
})

/** The fixture server, owned by the scope: it is closed, and says so, when the check ends. */
const ownedServer = Effect.acquireRelease(
  hostSync(() =>
    createServer(async (request, response) => {
      try {
        const pathname = decodeURIComponent(new URL(request.url ?? '', 'http://127.0.0.1').pathname)
        if (pathname.startsWith('/api/')) {
          response.writeHead(503, { 'content-type': 'application/json' })
          response.end('{"error":"Synthetic backend unavailable"}')
          return
        }
        const path = resolve(client, pathname === '/' ? 'index.html' : `.${pathname}`)
        if (!path.startsWith(resolve(client) + sep)) throw new Error('Outside fixture root')
        const body = await readFile(path)
        response.writeHead(200, {
          'content-type': contentTypes[extname(path)] ?? 'application/octet-stream',
        })
        response.end(body)
      } catch {
        response.writeHead(404)
        response.end()
      }
    })
  ),
  (server) =>
    Effect.promise(
      () =>
        new Promise((complete) => {
          server.close(complete)
          server.closeAllConnections()
        })
    ).pipe(Effect.ensuring(Effect.sync(() => console.log('Owned packaged-client fixture closed'))))
)

/** The headless browser, owned by the scope and closed before the server. */
const ownedBrowser = Effect.acquireRelease(
  hostNative(() => chromium.launch({ headless: true })),
  (browser: Browser) => Effect.promise(() => browser.close())
)

/** Runs the packaged client against the synthetic bridge and checks the refused-bootstrap recovery. */
const checkPackagedClient = Effect.scoped(
  Effect.gen(function* () {
    yield* inspectPackagedClient
    const server = yield* ownedServer
    yield* hostNative(
      () =>
        new Promise<void>((complete, reject) => {
          server.once('error', reject)
          server.listen(0, '127.0.0.1', () => complete())
        })
    )
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    console.log(`Owned packaged-client fixture: PID ${process.pid}, ${origin}`)
    const browser = yield* ownedBrowser
    yield* hostNative(async () => {
      const context = await browser.newContext()
      await context.route('**/*', (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
      )
      await context.addInitScript(() => {
        window.fixtureBridgeCalls = []
        // The synthetic bridge is a test fake, not the app's own desktop shell, so it is typed here.
        const win = window as unknown as {
          __adeaDesktop: {
            invoke: (command: string) => Promise<unknown>
            listen: () => Promise<() => void>
          }
        }
        win.__adeaDesktop = {
          invoke: (command) => {
            window.fixtureBridgeCalls.push(command)
            if (command === 'adea_app_version') return Promise.resolve('synthetic')
            if (command === 'desktop_user_session_load' || command === 'desktop_auth_take_callback')
              return Promise.resolve(null)
            return Promise.reject(new Error('Synthetic bridge has no native authority'))
          },
          listen: () => Promise.resolve(() => undefined),
        }
      })
      const page = await context.newPage()
      const nativeRequests: string[] = []
      const errors: string[] = []
      page.on('request', (request) => {
        if (/\/desktop-workspace-entry-[^/]+\.js$/.test(new URL(request.url()).pathname))
          nativeRequests.push(request.url())
      })
      page.on('pageerror', (error) => errors.push(error.message))
      await page.goto(`${origin}/?view=agent`)
      await expect(
        page.getByRole('heading', { name: 'Your workspace, ready when you are.' })
      ).toBeVisible({ timeout: 15_000 })
      const retry = page.getByRole('button', { name: 'Try again' })
      await expect(retry).toBeVisible()
      expect(nativeRequests).toHaveLength(1)
      const loads = () =>
        page.evaluate(
          () =>
            window.fixtureBridgeCalls.filter(
              (command) => command === 'desktop_temporary_workspace_load'
            ).length
        )
      const before = await loads()
      expect(before).toBeGreaterThan(0)
      await retry.click()
      await expect.poll(loads).toBe(before + 1)
      await expect(retry).toBeVisible()
      expect(nativeRequests).toHaveLength(1)
      expect(errors).toEqual([])
    })
    console.log(
      'PASS: packaged native entry loaded once; refused bootstrap retries without remount'
    )
  })
)

await runHostMain(checkPackagedClient)
