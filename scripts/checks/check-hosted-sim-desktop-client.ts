// Actual built desktop UI; disposable API and bridge only. This checks app
// navigation/availability, not native authority or offline cloud execution.
import { chromium, expect } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { serveDesktopClient } from '../../apps/desktop/shell/src/client-assets'
import { installDesktopBridgeStub, stubWorkspaceApi } from '../fixtures/hosted-sim-desktop-fixture'
import { Effect } from 'effect'
import { hostNative, hostSync, runHostMain } from '../tooling/host-effect.ts'

const client = fileURLToPath(new URL('../../apps/web/dist-desktop/client/', import.meta.url))

/** Runs the built desktop client against the disposable API and bridge. */
const checkHostedSimDesktopClient = Effect.scoped(
  Effect.gen(function* () {
    let grants = 0
    const requests: string[] = []
    // The disposable API, owned by the scope and stopped after the browser closes.
    const server = yield* Effect.acquireRelease(
      hostSync(() =>
        Bun.serve({
          hostname: '127.0.0.1',
          port: 0,
          async fetch(request) {
            const path = new URL(request.url).pathname
            requests.push(path)
            if (path === '/api/sim/config')
              return Response.json({ frameOrigin: 'https://sim-unavailable.invalid' })
            if (path === '/api/sim/launch') {
              grants++
              return Response.json({ status: 'unavailable', reason: 'service_unavailable' })
            }
            return stubWorkspaceApi(path) ?? serveDesktopClient(request, client)
          },
        })
      ),
      (owned) => Effect.sync(() => owned.stop(true))
    )
    const origin = server.url.origin
    const browser = yield* Effect.acquireRelease(
      hostNative(() => chromium.launch({ headless: true })),
      (owned) => Effect.promise(() => owned.close())
    )
    yield* hostNative(async () => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
      await context.route('**/*', (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
      )
      await installDesktopBridgeStub(context)
      const page = await context.newPage()
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text())
      })
      try {
        const rail = page.locator('[data-global-rail]')
        const library = page.getByRole('main', { name: 'App Library', exact: true })
        const views = rail.getByRole('group', { name: 'Workspace views' }).locator('[data-row-id]')
        const simRequests = () => requests.filter((path) => path.startsWith('/api/sim/'))
        await page.goto(origin)
        await expect(rail.getByRole('button', { name: 'Agent view', exact: true })).toHaveAttribute(
          'aria-pressed',
          'true'
        )
        await expect(views).toHaveCount(2)
        await expect(views.nth(0)).toHaveAttribute('aria-label', 'Agent view')
        await expect(views.nth(1)).toHaveAttribute('aria-label', 'Dev view')
        await rail.getByRole('button', { name: 'Dev view', exact: true }).click()
        await expect(page.getByRole('region', { name: 'Developer workspace panes' })).toBeVisible({
          timeout: 30_000,
        })
        await page.goto(`${origin}/?view=virtual&characterDesigner=1&roomDesigner=1`)
        await expect(page).toHaveURL(/view=agent/)
        await expect(page.locator('[data-agent-sim-hosted], iframe')).toHaveCount(0)
        expect(simRequests()).toEqual([])
        expect(
          requests.filter((path) =>
            /hosted-sim-entry|room-designer-entry|character-designer-entry/.test(path)
          )
        ).toEqual([])

        await rail.getByRole('button', { name: 'App Library', exact: true }).click()
        for (const name of ['Virtual', 'Kanban', 'Source control'])
          await library.getByRole('button', { name: `Enable ${name}`, exact: true }).click()
        await expect(views).toHaveCount(5)
        expect(simRequests()).toEqual([])
        await page.reload()
        await expect(
          library.getByRole('button', { name: 'Open Virtual', exact: true })
        ).toBeVisible()
        await expect(views).toHaveCount(5)
        expect(simRequests()).toEqual([])
        for (const name of ['Virtual', 'Kanban', 'Source control'])
          await library.getByRole('button', { name: `Disable ${name}`, exact: true }).click()
        await page.goto(`${origin}/?view=virtual`)
        await expect(page).toHaveURL(/view=agent/)
        expect(simRequests()).toEqual([])

        // A real legacy record represents explicit existing choices, including
        // preserved unknown IDs and a deliberate hidden app; reading must not reset it.
        const legacy = {
          version: 1,
          order: ['virtual', 'dev', 'chat', 'kanban', 'source-control', 'app:future'],
          hidden: ['kanban', 'source-control', 'app:hidden'],
        }
        await page.evaluate((preferences) => {
          localStorage.setItem('adea:rail-preferences:v1', JSON.stringify(preferences))
        }, legacy)
        await page.reload()
        await expect(rail.getByRole('button', { name: 'Virtual view', exact: true })).toBeVisible()
        await expect(rail.getByRole('button', { name: 'Kanban', exact: true })).toHaveCount(0)
        expect(
          await page.evaluate(() => JSON.parse(localStorage.getItem('adea:rail-preferences:v1')!))
        ).toEqual(legacy)
        expect(simRequests()).toEqual([])
        await rail.getByRole('button', { name: 'Virtual view', exact: true }).click()
        await expect(
          page.getByText('Agent Sim is unavailable right now', { exact: true })
        ).toBeVisible({
          timeout: 30_000,
        })
        await rail.getByRole('button', { name: 'Agent view', exact: true }).click()
        await expect(page).toHaveURL(/view=agent/)
        await expect(page.locator('[data-agent-sim-hosted]')).toHaveCount(0)
        await rail.getByRole('button', { name: 'Dev view', exact: true }).click()
        await expect(page).toHaveURL(/view=dev/)
        await expect(page.getByRole('region', { name: 'Developer workspace panes' })).toBeVisible({
          timeout: 30_000,
        })
        await rail.getByRole('button', { name: 'Virtual view', exact: true }).click()
        await expect(
          page.getByText('Agent Sim is unavailable right now', { exact: true })
        ).toBeVisible()
        const beforeOffline = grants
        await context.setOffline(true)
        await expect(page.getByText('Agent Sim is offline', { exact: true })).toBeVisible()
        await rail.getByRole('button', { name: 'Agent view', exact: true }).click()
        await expect(page).toHaveURL(/view=agent/)
        await rail.getByRole('button', { name: 'Dev view', exact: true }).click()
        await expect(page).toHaveURL(/view=dev/)
        await expect(page.getByRole('region', { name: 'Developer workspace panes' })).toBeVisible()
        expect(grants).toBe(beforeOffline)
        expect(errors).toEqual([])
        console.log(
          JSON.stringify({
            evidence: 'actual built client with synthetic API/bridge; local only',
            freshChatDevOnly: true,
            optInPersistenceAndDisabledRouteFallback: true,
            legacyExplicitChoicesPreserved: true,
            noOptionalInitializationBeforeOpen: true,
            simUnavailableAndOffline: true,
            actualChatDevNavigation: true,
            grantsWhileOffline: 0,
          })
        )
      } catch (error) {
        console.error(JSON.stringify({ requests, errors }))
        console.error((await page.locator('body').innerText()).slice(0, 8000))
        throw error
      }
    })
  })
)

await runHostMain(checkHostedSimDesktopClient)
