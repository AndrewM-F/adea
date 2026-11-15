// The child-process WebView host, against a real Chrome when this machine has one.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSubprocessWebView } from '../shell/src/dev-runtime/browser/webview-host'

function findChrome(): string | undefined {
  const candidates = [
    process.env.ADEA_TEST_CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ]
  const playwright = process.env.PLAYWRIGHT_BROWSERS_PATH ?? '/opt/pw-browsers'
  if (existsSync(playwright))
    for (const entry of readdirSync(playwright))
      if (/^chromium-\d+$/.test(entry))
        candidates.push(join(playwright, entry, 'chrome-linux64', 'chrome'))
  return candidates.find((path): path is string => Boolean(path) && existsSync(path!))
}

const chrome = findChrome()

describe('subprocess WebView host', () => {
  test.skipIf(!chrome)(
    'drives Chrome from a child process: calls, getters, events and close',
    async () => {
      const directory = mkdtempSync(join(tmpdir(), 'adea-webview-host-'))
      const view = createSubprocessWebView({
        width: 800,
        height: 600,
        headless: true,
        backend: {
          type: 'chrome',
          url: false,
          argv: ['--disable-background-networking', '--no-sandbox'],
          path: chrome,
        } as never,
        dataStore: { directory },
        console: () => {},
      })
      try {
        const frames: unknown[] = []
        view.addEventListener('Network.requestWillBeSent', (event) => frames.push(event.data))
        await view.navigate('about:blank')
        await view.cdp('Page.enable')
        await view.cdp('Network.enable')
        await view.navigate('data:text/html,<title>Host</title><p id="p">ok</p>')
        expect(view.url.startsWith('data:text/html')).toBe(true)
        expect(await view.evaluate('document.querySelector("#p").textContent')).toBe('ok')
        await Bun.sleep(200)
        expect(frames.length).toBeGreaterThan(0)
        const shot = await view.screenshot({ encoding: 'buffer', format: 'png' })
        expect(Buffer.isBuffer(shot)).toBe(true)
        expect(shot.subarray(1, 4).toString()).toBe('PNG')
        await expect(view.cdp('No.suchMethod')).rejects.toThrow()
      } finally {
        view.close()
        rmSync(directory, { recursive: true, force: true })
      }
      await expect(view.navigate('about:blank')).rejects.toThrow('exited')
    },
    60_000
  )

  test('a child that cannot start rejects calls instead of hanging', async () => {
    const view = createSubprocessWebView(
      {
        width: 1,
        height: 1,
        headless: true,
        backend: { type: 'chrome', url: false },
        dataStore: { directory: tmpdir() },
        console: () => {},
      },
      '/usr/bin/false'
    )
    await expect(view.navigate('about:blank')).rejects.toThrow()
  })
})
