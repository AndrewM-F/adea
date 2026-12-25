// A framed app follows its sidecar: the frame asks for its state, and every later change reaches it.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

const { MessageChannel: NativeMessageChannel } = globalThis
GlobalRegistrator.register({ url: 'http://127.0.0.1:1/' })
globalThis.MessageChannel = NativeMessageChannel

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { AppFrame } = await import('../../src/frame-host')
const { AppHostProvider, createAppHost } = await import('../../src/host')

type AppSidecarState = import('../../src/host').AppSidecarState
type WindowToFrame = import('../../src/frame-protocol').WindowToFrame

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('a sidecar that starts after the frame asked for it reaches the frame', async () => {
  const [sidecar, setSidecar] = createSignal<AppSidecarState>({ status: 'starting' })
  const host = createAppHost({
    app: { id: 'dev.example.notes', name: 'Notes' },
    sidecar: () => sidecar,
  })
  const source = {
    id: 'dev.example.notes',
    name: 'Notes',
    frameUrl: '/app/__frame',
    moduleUrl: '/app/main.js',
    base: '/app/',
    sdk: 1,
    grants: [],
    runtime: '/runtime.js',
  }
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <AppHostProvider host={host}>
        <AppFrame source={source} region={{ kind: 'main' }} />
      </AppHostProvider>
    ),
    root
  )
  flush()
  const iframe = root.querySelector('iframe')!
  // The app's document shows only inside the holder page, whose policy keeps it there.
  expect(iframe.hasAttribute('src')).toBe(false)
  expect(iframe.getAttribute('srcdoc')).toContain('frame-src http://127.0.0.1:1/app/__frame;')
  const booted = Promise.withResolvers<MessagePort>()
  Object.defineProperty(iframe, 'contentWindow', {
    value: {
      postMessage: (_: unknown, __: string, [port]: MessagePort[]) => booted.resolve(port!),
    },
  })
  iframe.dispatchEvent(new Event('load'))
  const port = await booted.promise
  const seen: (string | undefined)[] = []
  const running = Promise.withResolvers<void>()
  port.addEventListener('message', (event: MessageEvent<WindowToFrame>) => {
    if (event.data.type !== 'state') return
    const status = event.data.state.sidecars['']?.status
    seen.push(status)
    if (status === 'running') running.resolve()
    else if (status === 'starting' && seen.length === 1) {
      setSidecar({ status: 'running', info: {} })
      flush()
    }
  })
  port.start()
  port.postMessage({ type: 'call', id: 1, name: 'watchSidecar', args: [] })
  await running.promise
  expect(seen.at(-1)).toBe('running')
  port.close()
  dispose()
})

test('the frames of one app say which part of it each is', () => {
  const source = {
    id: 'dev.example.notes',
    name: 'Notes',
    frameUrl: '/app/__frame',
    moduleUrl: '/app/main.js',
    base: '/app/',
    sdk: 1,
    grants: [],
    runtime: '/runtime.js',
  }
  const host = createAppHost({ app: { id: 'dev.example.notes', name: 'Notes' } })
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <AppHostProvider host={host}>
        <AppFrame source={source} region={{ kind: 'main' }} />
        <AppFrame source={source} region={{ kind: 'sidebar' }} />
        <AppFrame source={source} region={{ kind: 'utilities' }} />
      </AppHostProvider>
    ),
    root
  )
  flush()
  expect([...root.querySelectorAll('iframe')].map((frame) => frame.title)).toEqual([
    'Notes',
    'Notes sidebar',
    'Notes utilities',
  ])
  dispose()
  root.remove()
})
