import {
  e2ePreparationCommands,
  runE2ePreparation,
  runInheritedCommand,
} from './e2e-preparation.ts'
import { startBrowserServer } from './e2e-browser-server.ts'

type BrowserServer = Awaited<ReturnType<typeof startBrowserServer>>

// A job that already runs inside the pinned Playwright image (GitLab CI, which has no Docker socket)
// sets ADEA_E2E_PREINSTALLED_BROWSERS=1: its browsers are installed, so nothing is downloaded and
// no browser container is started.
const preinstalledBrowsers = process.env.ADEA_E2E_PREINSTALLED_BROWSERS === '1'
// Other Linux CI uses the pinned browser environment; local runs retain their native browser setup.
const useBrowserImage =
  !preinstalledBrowsers &&
  process.platform === 'linux' &&
  (process.env.CI === 'true' || process.env.ADEA_E2E_BROWSER_IMAGE === '1')
let browser: BrowserServer | undefined
let interruption: NodeJS.Signals | undefined
const controller = new AbortController()
const signals: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM']
const handlers = new Map<NodeJS.Signals, () => void>(
  signals.map((signal) => [
    signal,
    () => {
      interruption ??= signal
      controller.abort()
    },
  ])
)
for (const [signal, handler] of handlers) process.on(signal, handler)
try {
  const preparation =
    useBrowserImage || preinstalledBrowsers
      ? runE2ePreparation(
          undefined,
          e2ePreparationCommands.filter(({ command }) => command !== 'bunx'),
          controller.signal
        )
      : runE2ePreparation(undefined, undefined, controller.signal)
  const results = await Promise.allSettled([
    preparation,
    useBrowserImage
      ? startBrowserServer(controller.signal).then((server) => {
          browser = server
        })
      : Promise.resolve(),
  ])
  const failures = results
    .filter((result) => result.status === 'rejected')
    .map((result) => result.reason)
  if (failures.length) throw new AggregateError(failures, 'E2E preparation failed')
  if (interruption) throw new Error(`E2E interrupted by ${interruption}`)

  await runInheritedCommand(
    'bun',
    ['scripts/e2e/e2e-playwright.ts'],
    controller.signal,
    browser ? { ...process.env, PW_TEST_CONNECT_WS_ENDPOINT: browser.endpoint } : process.env
  )
} finally {
  try {
    if (browser) await browser.close()
  } finally {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler)
  }
}
