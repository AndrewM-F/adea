import { expect } from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer, type ViteDevServer } from 'vite'
import solid from '@solidjs/vite-plugin'
import { test } from './helpers/app-harness-test'

let server: ViteDevServer | undefined
let cacheDir = ''
let url = ''
test.beforeAll(async () => {
  const root = resolve(process.cwd(), 'apps/web')
  const harness = '/@fs' + resolve(root, 'e2e/helpers/lead-turn-controls-harness-app.tsx')
  // A private optimizer cache. The managed dev server owns node_modules/.vite; this instance must
  // not rewrite the dependency hashes that a running app has already requested.
  cacheDir = mkdtempSync(join(tmpdir(), 'adea-lead-turn-controls-vite-'))
  server = await createServer({
    configFile: false,
    root,
    cacheDir,
    logLevel: 'error',
    plugins: [
      solid(),
      {
        name: 'lead-turn-mounted-fixture',
        configureServer(fixture) {
          fixture.middlewares.use('/__lead-controls', (_request, response) => {
            response.setHeader('Content-Type', 'text/html')
            response.end(
              `<html><body><div id="harness-root"></div><script type="module" src="${harness}"></script></body></html>`
            )
          })
        },
      },
    ],
    resolve: { dedupe: ['solid-js'], conditions: ['solid', 'browser', 'development'] },
    server: { host: '127.0.0.1', port: 0, strictPort: true },
  })
  await server.listen()
  const address = server.httpServer?.address()
  if (!address || typeof address === 'string') throw new Error('Lead fixture did not bind')
  url = `http://127.0.0.1:${address.port}/__lead-controls`
})
test.afterAll(async () => {
  await server?.close()
  rmSync(cacheDir, { recursive: true, force: true })
})

test('cancellation appears after a running observation and follows busy and terminal updates', async ({
  page,
}) => {
  await page.goto(url)
  const surface = page.getByRole('region', { name: 'Workspace lead turn' })
  const cancel = page.getByRole('button', { name: 'Request cancellation', exact: true })
  await expect(cancel).toHaveCount(0)
  await page.getByRole('button', { name: 'Resolve running observation' }).click()
  await expect(surface.getByText('Running', { exact: true })).toBeVisible()
  await expect(cancel).toBeVisible()
  await cancel.click()
  await expect(page.getByLabel('Cancellation requests')).toHaveText('1')
  await expect(cancel).toHaveCount(0)
  await page.getByRole('button', { name: 'Acknowledge cancellation request' }).click()
  await expect(surface.getByText('Cancelling', { exact: true })).toBeVisible()
  await expect(cancel).toBeVisible()
  await page.getByRole('button', { name: 'Observe completion next' }).click()
  await page.getByRole('button', { name: 'Refresh status' }).click()
  await expect(surface.getByText('Completed', { exact: true })).toBeVisible()
  await expect(cancel).toHaveCount(0)
  await expect(page.getByLabel('Cancellation requests')).toHaveText('1')
})

test('a turn refused for its requested payer says nothing ran and offers no start', async ({
  page,
}) => {
  await page.goto(`${url}?payerRefused`)
  await page.getByRole('button', { name: 'Resolve running observation' }).click()
  const surface = page.getByRole('region', { name: 'Workspace lead turn' })
  await expect(
    surface.getByText(
      'The payer you picked can’t pay for this turn. Nothing ran. Send again with another payer or model.',
      { exact: true }
    )
  ).toBeVisible()
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Request cancellation', exact: true })).toHaveCount(
    0
  )
})
