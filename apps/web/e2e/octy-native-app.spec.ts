import type { Page } from '@playwright/test'
import { resolve } from 'node:path'

import { expect, test } from './helpers/app-harness-test'

// Octy inside its iPhone and Android app, with the app's bridge simulated as the native
// side injects it: links, the back button and the version gate. It does not prove a real device.

const json = (body: unknown) => ({ contentType: 'application/json', json: body })

async function mockAccount(page: Page) {
  await page.route('**/api/workspaces', (route) => route.fulfill(json([])))
  await page.route('**/api/auth/get-session', (route) => route.fulfill(json(null)))
  // The app keeps Home's document for offline use; the e2e Worker has no sign-in to serve it with.
  await page.route('**/home', (route) => route.fulfill({ contentType: 'text/html', body: '' }))
}

/** The bridge as the app injects it: the plugins' method lists and the native side's answers. */
async function simulateApp(page: Page, launchUrl?: string) {
  await page.addInitScript((url) => {
    const listeners: Record<string, (event: unknown) => void> = {}
    const calls: string[] = []
    const answers: Record<string, (options: { enabled?: boolean }) => unknown> = {
      getLaunchUrl: () => (url ? { url } : undefined),
      minimizeApp: () => void calls.push('minimize'),
      impact: () => void calls.push('tap'),
      checkPermissions: () => ({ receive: calls.includes('allow') ? 'granted' : 'prompt' }),
      requestPermissions: () => {
        calls.push('allow')
        return { receive: 'granted' }
      },
      refresh: () => void calls.push('refresh'),
      setProgress: (options) => void calls.push(`progress:${options.enabled}`),
    }
    Object.assign(window, {
      octyApp: { calls, emit: (name: string, event: unknown) => listeners[name]?.(event) },
      androidBridge: {},
      Capacitor: {
        PluginHeaders: [
          {
            name: 'App',
            methods: [
              { name: 'addListener', rtype: 'callback' },
              { name: 'removeListener', rtype: 'promise' },
              { name: 'getLaunchUrl', rtype: 'promise' },
              { name: 'minimizeApp', rtype: 'promise' },
            ],
          },
          { name: 'Haptics', methods: [{ name: 'impact', rtype: 'promise' }] },
          {
            name: 'PushNotifications',
            methods: [
              { name: 'checkPermissions', rtype: 'promise' },
              { name: 'requestPermissions', rtype: 'promise' },
            ],
          },
          {
            name: 'Glance',
            methods: [
              { name: 'refresh', rtype: 'promise' },
              { name: 'setProgress', rtype: 'promise' },
            ],
          },
        ],
        nativePromise: async (_plugin: string, method: string, options: { enabled?: boolean }) =>
          answers[method]?.(options),
        nativeCallback: async (
          _plugin: string,
          _method: string,
          options: { eventName: string },
          listener: (event: unknown) => void
        ) => {
          listeners[options.eventName] = listener
          calls.push(`listen:${options.eventName}`)
          return options.eventName
        },
      },
    })
  }, launchUrl)
}

type AppWindow = typeof window & {
  octyApp: { calls: string[]; emit(name: string, event: unknown): void }
}
const calls = (page: Page) => page.evaluate(() => (window as AppWindow).octyApp.calls)
const emit = (page: Page, name: string, event: unknown) =>
  page.evaluate(([n, e]) => (window as AppWindow).octyApp.emit(n as string, e), [name, event])

/** Octy's pages without the sign-in gate, as in remote-access.spec.ts. */
async function open(page: Page, path: string) {
  await page.route('**/__remote-access**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body><div id="harness-root"></div></body></html>',
    })
  )
  await page.goto(`/__remote-access?page=${encodeURIComponent(path)}`)
  await start(page)
}

async function start(page: Page) {
  const entry = resolve(process.cwd(), 'apps/web/e2e/helpers/remote-access-harness-app.tsx')
  await page.addScriptTag({ type: 'module', content: `import '${'/@fs' + entry}'` })
}

const title = (page: Page) => page.getByRole('banner').getByRole('heading')
const tab = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Octy' }).getByRole('link', { name })

test.describe('in the app', () => {
  test.use({
    userAgent: 'Mozilla/5.0 (Linux; Android 16) OctyShell/1 (dev)',
    viewport: { width: 390, height: 844 },
  })

  test('opens the link that started it once, then links from other apps', async ({ page }) => {
    await mockAccount(page)
    await simulateApp(page, 'octy-dev://machines')
    await open(page, '/home')
    await expect(title(page)).toHaveText('Machines')
    await tab(page, 'Tasks').click()
    await expect(title(page)).toHaveText('Tasks')
    await expect.poll(() => calls(page)).toContain('tap')
    await page.reload()
    await start(page)
    await expect.poll(() => calls(page)).toContain('listen:backButton')
    await expect(title(page)).toHaveText('Home')
    await emit(page, 'appUrlOpen', { url: 'octy-dev://connections' })
    await expect(title(page)).toHaveText('Connections')
    await emit(page, 'appUrlOpen', { url: 'https://evil.test/home' })
    await emit(page, 'appUrlOpen', { url: 'octy-dev://auth/sign-in' })
    await expect(title(page)).toHaveText('Connections')
  })

  test('follows the phone from light to dark while it stays open', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' })
    await mockAccount(page)
    await simulateApp(page)
    await open(page, '/home')
    await expect(title(page)).toHaveText('Home')
    const dark = () => page.evaluate(() => document.documentElement.classList.contains('dark'))
    expect(await dark()).toBe(false)
    await page.emulateMedia({ colorScheme: 'dark' })
    await expect.poll(dark).toBe(true)
  })

  test('keeps sign-in clear of the clock and the home bar', async ({ page }) => {
    const session = await page.context().newCDPSession(page)
    await session.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34 } })
    await page.goto('/auth/sign-in')
    const eyebrow = await page.locator('.auth-eyebrow').boundingBox()
    expect(eyebrow?.y).toBeGreaterThanOrEqual(59 + 16)
    const panel = page.locator('.auth-panel')
    expect(await panel.evaluate((element) => getComputedStyle(element).paddingBottom)).toBe('58px')
  })

  test('back closes the drawer, then goes back, and leaves from Home', async ({ page }) => {
    await mockAccount(page)
    await simulateApp(page)
    await open(page, '/home')
    await expect.poll(() => calls(page)).toContain('listen:backButton')
    await tab(page, 'Tasks').click()
    await expect(title(page)).toHaveText('Tasks')
    await page.getByRole('button', { name: 'Conversations', exact: true }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await emit(page, 'backButton', { canGoBack: true })
    await expect(page.getByRole('dialog')).toBeHidden()
    await expect(title(page)).toHaveText('Tasks')
    await emit(page, 'backButton', { canGoBack: true })
    await expect(title(page)).toHaveText('Home')
    expect(await calls(page)).not.toContain('minimize')
    await emit(page, 'backButton', { canGoBack: true })
    await expect.poll(() => calls(page)).toContain('minimize')
  })
})

test.describe('in an app that gets no notifications', () => {
  test.use({
    userAgent: 'Mozilla/5.0 (Linux; Android 16) OctyShell/2 (preview)',
    viewport: { width: 390, height: 844 },
  })

  test('work in progress still turns on, for this phone alone', async ({ page }) => {
    await mockAccount(page)
    await simulateApp(page)
    await open(page, '/settings/notifications')
    await expect(page.getByText('No notifications here')).toBeVisible()
    const progress = page.getByRole('switch', { name: 'Work in progress' })
    await expect(progress).not.toBeChecked()
    await expect.poll(() => calls(page)).not.toContain('allow')
    await page.getByText('Work in progress', { exact: true }).scrollIntoViewIfNeeded()
    await progress.click({ force: true })
    await expect(progress).toBeChecked()
    await expect.poll(() => calls(page)).toContain('progress:true')
    const told = await calls(page)
    expect(told.indexOf('allow')).toBeLessThan(told.indexOf('progress:true'))
    await progress.click({ force: true })
    await expect(progress).not.toBeChecked()
    await expect.poll(() => calls(page)).toContain('progress:false')
  })
})

test.describe('in an app too old for this client', () => {
  test.use({ userAgent: 'Mozilla/5.0 (Linux; Android 16) OctyShell/0 (production)' })

  test('asks for an update instead of opening', async ({ page }) => {
    await mockAccount(page)
    await open(page, '/home')
    await expect(page.getByText('Update Octy')).toBeVisible()
    await expect(page.getByRole('navigation')).toHaveCount(0)
  })
})

test.describe('in a phone browser', () => {
  test.use({
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1',
    viewport: { width: 390, height: 844 },
  })

  test('offline stays under the top bar, clear of the page, until the server is back', async ({
    page,
    consoleGuard,
  }) => {
    consoleGuard.expect({
      why: 'the test takes the server away',
      offline: true,
    })
    await mockAccount(page)
    await page.route('**/api/workspaces', (route) => route.abort('internetdisconnected'))
    await open(page, '/tasks')
    const retry = page.getByRole('button', { name: 'Retry' })
    const heading = await title(page).boundingBox()
    const line = await retry.boundingBox()
    expect(line!.y).toBeGreaterThanOrEqual(heading!.y + heading!.height)
    const notice = page
      .getByRole('region', { name: 'Notifications' })
      .getByText("You're offline", { exact: true })
    await expect(notice).toBeVisible()
    await expect(notice).toBeHidden({ timeout: 15_000 })
    await expect(retry).toBeVisible()
    await mockAccount(page)
    await retry.click()
    await expect(retry).toBeHidden()
  })

  test('Settings says how to install Octy', async ({ page }) => {
    await mockAccount(page)
    await open(page, '/settings')
    await expect(page.getByText('Add to Home Screen')).toBeVisible()
  })
})
