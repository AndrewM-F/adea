// A browser with WebGL turned off, for the terminal specs that assert text on xterm's DOM renderer.
//
// The terminal pane tries WebGL first and falls back to the DOM renderer when no WebGL context is
// available (webglInitFailed). The text these specs assert is only in the DOM renderer, so each
// engine starts without WebGL:
// - Chromium: the command-line switches, as the lane always ran them (plus its local network access
//   check off, which refuses the loopback harness servers).
// - WebKit: has no such switch (its launcher refuses Chromium flags), so every canvas in the page
//   answers a WebGL context request with null, which is exactly what a canvas in a browser with
//   WebGL disabled answers. WebKit has no local network access check.
import type { Page, PlaywrightWorkerOptions } from '@playwright/test'

const CHROMIUM_NO_WEBGL_ARGS = [
  '--disable-webgl',
  '--disable-webgl2',
  '--disable-features=LocalNetworkAccessChecks',
]

type LaunchOptions = PlaywrightWorkerOptions['launchOptions']
type LaunchOptionsFixture = (
  args: { browserName: PlaywrightWorkerOptions['browserName'] },
  use: (options: LaunchOptions) => Promise<void>
) => Promise<void>

/** For `test.use`: the launch options of a browser without WebGL, per engine. */
export const noWebglLaunchOptions: [LaunchOptionsFixture, { scope: 'worker' }] = [
  async ({ browserName }, use) => {
    await use(browserName === 'chromium' ? { args: CHROMIUM_NO_WEBGL_ARGS } : {})
  },
  { scope: 'worker' },
]

/** Engines with no WebGL switch: make the page's canvases refuse WebGL before any script runs. */
export async function refuseWebgl(page: Page, browserName: string): Promise<void> {
  if (browserName === 'chromium') return
  await page.addInitScript(() => {
    const webgl = new Set(['webgl', 'webgl2', 'experimental-webgl'])
    for (const Canvas of [globalThis.HTMLCanvasElement, globalThis.OffscreenCanvas]) {
      if (!Canvas) continue
      const getContext = Canvas.prototype.getContext as (
        this: unknown,
        type: string,
        ...rest: unknown[]
      ) => unknown
      Object.defineProperty(Canvas.prototype, 'getContext', {
        configurable: true,
        writable: true,
        value(this: unknown, type: string, ...rest: unknown[]) {
          return webgl.has(type) ? null : getContext.call(this, type, ...rest)
        },
      })
    }
  })
}
