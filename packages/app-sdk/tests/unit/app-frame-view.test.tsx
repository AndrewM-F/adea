// The window's side of one app view: what shows before the app drew, and what the frame passes on.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

const { MessageChannel: NativeMessageChannel } = globalThis
GlobalRegistrator.register({ url: 'http://127.0.0.1:1/' })
globalThis.MessageChannel = NativeMessageChannel

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { AppFrame } = await import('../../src/frame-host')
const { AppHostProvider, createAppHost } = await import('../../src/host')

type FrameToWindow = import('../../src/frame-protocol').FrameToWindow

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

/** An app view whose document has loaded, and the port its runtime would hold. */
async function openFrame(storage = new Map<string, unknown>()) {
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
  const host = createAppHost({
    app: { id: source.id, name: source.name },
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => void storage.set(key, value),
      delete: async (key) => void storage.delete(key),
    },
  })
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
  const booted = Promise.withResolvers<MessagePort>()
  Object.defineProperty(iframe, 'contentWindow', {
    value: {
      postMessage: (_: unknown, __: string, [port]: MessagePort[]) => booted.resolve(port!),
    },
  })
  iframe.dispatchEvent(new Event('load'))
  const port = await booted.promise
  let answered = Promise.withResolvers<void>()
  port.addEventListener('message', (event: MessageEvent) => {
    if (event.data.type === 'reply') answered.resolve()
  })
  port.start()
  return {
    root,
    iframe,
    /** Sends a message, then a call: once that is answered, the message was handled. */
    async send(message: FrameToWindow) {
      answered = Promise.withResolvers()
      port.postMessage(message)
      port.postMessage({ type: 'call', id: 1, name: 'secretKeys', args: [] })
      await answered.promise
      flush()
    },
    /** Leaves the view, as switching to another app does. */
    leave() {
      dispose()
      root.remove()
    },
    close() {
      port.close()
      dispose()
      root.remove()
    },
  }
}

test('a loading bar shows, and not the bare frame, until the app drew its view', async () => {
  const { root, iframe, send, close } = await openFrame()
  expect(root.querySelector('[role="progressbar"]')).not.toBeNull()
  // The empty document paints white over a dark window until it has ADEA's look.
  expect(iframe.className).toContain('opacity-0')
  await send({ type: 'ready' })
  expect(root.querySelector('[role="progressbar"]')).toBeNull()
  expect(iframe.className).not.toContain('opacity-0')
  close()
})

test("a press in the app reaches the window, which closes ADEA's open menu", async () => {
  const { iframe, send, close } = await openFrame()
  let pressed: EventTarget | null = null
  const listen = (event: Event) => {
    pressed = event.target
  }
  document.addEventListener('pointerdown', listen, true)
  await send({ type: 'press' })
  document.removeEventListener('pointerdown', listen, true)
  expect(pressed === iframe).toBe(true)
  close()
})

test('a shortcut typed in a text field of the app says so to the window', async () => {
  const key = {
    key: 'b',
    code: 'KeyB',
    altKey: false,
    ctrlKey: true,
    metaKey: false,
    shiftKey: false,
    repeat: false,
  }
  for (const editable of [true, false]) {
    const { iframe, send, close } = await openFrame()
    let role: string | null | undefined
    iframe.addEventListener('keydown', () => {
      role = iframe.getAttribute('role')
    })
    await send({ type: 'key', key, editable })
    expect(role).toBe(editable ? 'textbox' : null)
    expect(iframe.hasAttribute('role')).toBe(false)
    close()
  }
})

test('what an app saves as its view closes is stored', async () => {
  const stored = new Map<string, unknown>()
  const { send, leave } = await openFrame(stored)
  leave()
  await send({ type: 'call', id: 2, name: 'storageSet', args: ['draft', 'last words'] })
  expect(stored.get('draft')).toBe('last words')
})

test('an app that could not open opens again in a new frame', async () => {
  const { root, iframe, send, close } = await openFrame()
  await send({ type: 'failed', message: 'the module did not announce itself' })
  expect(root.querySelector('iframe')).toBeNull()
  root.querySelector('button')!.click()
  flush()
  const again = root.querySelector('iframe')!
  expect(again === iframe).toBe(false)
  let boots = 0
  Object.defineProperty(again, 'contentWindow', { value: { postMessage: () => boots++ } })
  again.dispatchEvent(new Event('load'))
  const booted = Promise.withResolvers<void>()
  setTimeout(booted.resolve)
  await booted.promise
  expect(boots).toBe(1)
  close()
})

test('an app that fails after it opened says so', async () => {
  const { root, send, close } = await openFrame()
  await send({ type: 'ready' })
  expect(root.querySelector('iframe')).not.toBeNull()
  await send({ type: 'failed', message: 'kaboom' })
  expect(root.querySelector('iframe')).toBeNull()
  expect(root.textContent).toContain('Notes stopped working')
  expect(root.textContent).toContain('kaboom')
  close()
})
