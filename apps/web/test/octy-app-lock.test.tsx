import { afterAll, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

const PIXEL = 'Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36'
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15'

GlobalRegistrator.register({
  url: 'https://octy.test/settings/security',
  settings: { navigator: { userAgent: `${PIXEL} OctyShell/3 (preview)` } },
})

// The app's side of the bridge: the phone asks the person, who cancels the first time.
const answers = [false, true]
let enabled = false
const state = () => ({ available: true, enabled })
Object.assign(window, {
  androidBridge: {},
  Capacitor: {
    PluginHeaders: [
      {
        name: 'AppLock',
        methods: [
          { name: 'getState', rtype: 'promise' },
          { name: 'setEnabled', rtype: 'promise' },
        ],
      },
    ],
    nativePromise: async (_plugin: string, method: string, options: { enabled: boolean }) => {
      if (method === 'setEnabled' && answers.shift()) enabled = options.enabled
      return state()
    },
  },
})

const { render } = await import('@solidjs/web')
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import('@tanstack/solid-router')
const { RemoteShell } = await import('../src/components/remote/remote-shell')
const { SecurityPage } = await import('../src/components/remote/settings/security-page')
const { appLockDetail, appLockSupported } = await import('../src/lib/native/app-lock')

const request = spyOn(globalThis, 'fetch').mockImplementation(
  (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch
)

afterAll(async () => {
  request.mockRestore()
  await GlobalRegistrator.unregister()
})

async function until<T>(read: () => T | null | undefined | false): Promise<T> {
  const deadline = Date.now() + 3000
  for (;;) {
    const found = read()
    if (found) return found
    if (Date.now() > deadline) throw new Error(document.body.textContent?.slice(0, 400))
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('only an Android app that carries the lock offers it', () => {
  expect(appLockSupported(`${PIXEL} OctyShell/3 (preview)`)).toBe(true)
  expect(appLockSupported(`${PIXEL} OctyShell/2 (preview)`)).toBe(false)
  expect(appLockSupported(`${IPHONE} OctyShell/3 (preview)`)).toBe(false)
  expect(appLockSupported(PIXEL)).toBe(false)
  expect(appLockDetail({ available: false, enabled: false })).toBe(
    'Set a screen lock on this phone first'
  )
})

test('the switch follows what the phone answers, not the tap', async () => {
  const root = createRootRoute({
    component: () => (
      <RemoteShell>
        <SecurityPage />
      </RemoteShell>
    ),
  })
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await router.load()
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => <RouterProvider router={router} />, host)
  try {
    const lock = () => host.querySelector<HTMLInputElement>('input[aria-label="App lock"]')
    const settled = () => until(() => lock() && !lock()!.disabled && lock())
    expect((await settled()).checked).toBe(false)
    expect(host.textContent).toContain('Open Octy with your fingerprint, face or PIN')
    ;(await settled()).click()
    await until(() => answers.length === 1)
    expect((await settled()).checked).toBe(false)
    ;(await settled()).click()
    await until(() => answers.length === 0)
    await until(() => lock()?.checked && !lock()!.disabled)
  } finally {
    dispose()
  }
})
