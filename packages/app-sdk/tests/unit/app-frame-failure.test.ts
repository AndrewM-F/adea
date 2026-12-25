// A downloaded app whose view breaks inside its frame: the frame says so to the window, which draws
// the reason and Try again over it. The whole frame client runs here, with the app as its module.
import { afterAll, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://127.0.0.1:4700/' })

const { flush } = await import('solid-js')
const { defineApp, fullWidth } = await import('../../src/define')
const { startAppFrame } = await import('../../src/frame-client')
const { FRAME_PROTOCOL } = await import('../../src/frame-protocol')
const { SHARED_MODULES_GLOBAL } = await import('../../src/shared-modules')
type AppViewLoader = import('../../src/define').AppViewLoader

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

/** Boots a frame for an app with this main view; resolves with the failure the window hears of. */
async function failureOf(version: string, main: AppViewLoader): Promise<string> {
  const app = defineApp({
    id: 'dev.example.notes',
    name: 'Notes',
    description: 'Quick notes.',
    icon: () => null,
    surface: 'dev',
    layout: fullWidth,
    main,
  })
  const append = spyOn(document.head, 'append').mockImplementation((...nodes: unknown[]) => {
    const { src } = nodes[0] as HTMLScriptElement
    const shared = (
      globalThis as unknown as Record<string, { announce(...args: unknown[]): void }>
    )[SHARED_MODULES_GLOBAL]!
    queueMicrotask(() => shared.announce(src, app))
  })
  const { port1, port2 } = new MessageChannel()
  const failed = Promise.withResolvers<string>()
  port1.addEventListener('message', ({ data }) => {
    if (data.type === 'failed') failed.resolve(data.message)
  })
  port1.start()
  await startAppFrame(port2, {
    protocol: FRAME_PROTOCOL,
    app: { id: app.id, name: app.name },
    region: { kind: 'main' },
    moduleUrl: `/__apps/dev.example.notes/${version}/app/main.js`,
    base: `/__apps/dev.example.notes/${version}/`,
    sdk: 1,
    grants: [],
    external: false,
    theme: { attributes: {}, stylesheets: [] },
    state: { active: true, settings: {}, sidecars: {} },
    localStorage: {},
  } as unknown as Parameters<typeof startAppFrame>[1])
  flush()
  const reason = await Promise.race([
    failed.promise,
    new Promise<string>((resolve) => setTimeout(resolve, 1_000, 'the window heard nothing')),
  ])
  append.mockRestore()
  port1.close()
  port2.close()
  return reason
}

test('a view that throws while it draws reaches the window', async () => {
  const logged = spyOn(console, 'error').mockImplementation(() => {})
  const reason = await failureOf('9.0.0', async () => () => {
    throw new Error('boom')
  })
  expect(reason).toBe('boom')
  logged.mockRestore()
})

test('a view that fails to load reaches the window', async () => {
  const reason = await failureOf('9.0.1', () => Promise.reject(new Error('no such file')))
  expect(reason).toBe('no such file')
})
