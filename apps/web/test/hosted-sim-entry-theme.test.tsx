// The hosted Agent Sim frame is a different origin, so it cannot see the app's `.dark` class. HQ
// hands it the theme over the bridge: a first-paint hint in the frame fragment, `host.theme` just
// before `host.launch`, and `host.theme` again whenever the app's theme changes, without a relaunch.
// The DOM is registered before Solid loads because its browser build decides what it is when it is
// imported.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

// happy-dom gives an iframe no window unless it loads a page. The frame here is a stand-in that
// records what the host posts to it.
type Post = { type: unknown; payload: unknown; origin: string }
const frameWindows = new WeakMap<
  object,
  { postMessage(message: unknown, origin: string): void; posted: Post[] }
>()
Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
  configurable: true,
  get() {
    let frame = frameWindows.get(this)
    if (!frame) {
      const posted: Post[] = []
      frame = {
        posted,
        postMessage: (message, origin) => {
          const { type, payload } = message as { type: unknown; payload: unknown }
          posted.push({ type, payload, origin })
        },
      }
      frameWindows.set(this, frame)
    }
    return frame
  },
})

const { render } = await import('@solidjs/web')
const { createApiClient } = await import('@adea-ai/api-client')
const { workspaceStore } = await import('@adea-ai/state')
const { HostedSimEntry } = await import('../src/components/hosted-sim-entry')

const SIM = 'https://sim.example.com'
let dispose: (() => void) | undefined
beforeEach(() => {
  workspaceStore.getState().setSelectedWorkspaceId('workspace-1')
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  document.documentElement.classList.remove('dark')
  workspaceStore.getState().setSelectedWorkspaceId(null)
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

async function mount() {
  const client = createApiClient({
    fetchImpl: (async (url: string | URL | Request) =>
      String(url).endsWith('/sim/config')
        ? Response.json({ frameOrigin: SIM })
        : Response.json({
            status: 'granted',
            code: 'c'.repeat(43),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            surface: 'hq',
            frameOrigin: SIM,
          })) as typeof fetch,
  })
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <HostedSimEntry client={client} />, host)
  await settle()
  const iframe = host.querySelector('iframe')
  if (!iframe) throw new Error('the Agent Sim frame did not mount')
  const frameWindow = iframe.contentWindow as unknown as { posted: Post[] }
  const posted = frameWindow.posted
  const fragment = new URLSearchParams(new URL(iframe.src).hash.slice(1))
  const fromFrame = (type: string, payload: unknown = {}) =>
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: SIM,
        source: frameWindow as never,
        data: {
          channel: 'adea.agent-sim.bridge',
          version: 1,
          bridgeId: fragment.get('bridgeId'),
          type,
          payload,
        },
      })
    )
  return { posted, fragment, fromFrame }
}

test('a dark app tells the frame before it launches, and the fragment hints it', async () => {
  document.documentElement.classList.add('dark')
  const sim = await mount()
  expect(sim.fragment.get('theme')).toBe('dark')
  sim.fromFrame('frame.ready')
  await settle()
  expect(sim.posted.map((post) => post.type)).toEqual(['host.theme', 'host.launch'])
  expect(sim.posted[0]).toEqual({ type: 'host.theme', payload: { theme: 'dark' }, origin: SIM })
})

test('a theme change reaches the running frame without a relaunch', async () => {
  const sim = await mount()
  expect(sim.fragment.get('theme')).toBe('light')
  sim.fromFrame('frame.ready')
  sim.fromFrame('frame.state', { state: 'running' })
  await settle()
  document.documentElement.classList.add('dark')
  await settle()
  document.documentElement.classList.add('unrelated')
  await settle()
  document.documentElement.classList.remove('dark')
  await settle()
  expect(sim.posted.map((post) => [post.type, post.payload])).toEqual([
    ['host.theme', { theme: 'light' }],
    ['host.launch', expect.anything()],
    ['host.theme', { theme: 'dark' }],
    ['host.theme', { theme: 'light' }],
  ])
})
