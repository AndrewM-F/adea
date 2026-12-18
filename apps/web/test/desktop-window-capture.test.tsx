// Window capture in an ADEA window (adea#406): while a window is being picked, Escape cancels the
// pick before any dialog sees it, and a pick the shortcut started that ends without an image is
// reported as a toast. Settings reports its own Capture now.
import { afterAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const toasts: string[] = []
const shown = (title: string) => toasts.push(title)
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    error: shown,
    warning: shown,
    info: shown,
    success: shown,
    dismiss: () => undefined,
  },
}))

const handlers = new Map<string, (payload: unknown) => void>()
const commands: string[] = []
Reflect.set(window, '__adeaDesktop', {
  invoke: async (cmd: string) => {
    commands.push(cmd)
    return { cancelled: true }
  },
  listen: async (event: string, handler: (payload: unknown) => void) => {
    handlers.set(event, handler)
    return () => handlers.delete(event)
  },
})

const { render } = await import('@solidjs/web')
const { DesktopWindowCapture } = await import('../src/components/desktop-window-capture')

afterAll(async () => {
  void mock.module(TOAST_MODULE, () => realToastModule)
  Reflect.deleteProperty(window, '__adeaDesktop')
  await GlobalRegistrator.unregister()
})

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
async function waitFor(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await tick()
  expect(check()).toBe(true)
}
const state = (payload: Record<string, unknown>) =>
  handlers.get('desktop-window-capture-state')!({ payload })
function escape(): boolean {
  let reachedPage = false
  const seen = () => {
    reachedPage = true
  }
  document.addEventListener('keydown', seen)
  document.body.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  )
  document.removeEventListener('keydown', seen)
  return reachedPage
}

test('Escape cancels a pick in progress, and is left alone otherwise', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(() => <DesktopWindowCapture />, container)
  await waitFor(() => handlers.has('desktop-window-capture-state'))

  expect(escape()).toBe(true)
  expect(commands).toEqual([])

  state({ capturing: true, windowId: 'main', origin: 'shortcut' })
  // The pane or dialog underneath does not also close.
  expect(escape()).toBe(false)
  await waitFor(() => commands.includes('desktop_window_capture_cancel'))

  state({ capturing: false, windowId: 'main', origin: 'shortcut', status: 'cancelled' })
  commands.length = 0
  expect(escape()).toBe(true)
  expect(commands).toEqual([])
  expect(toasts).toEqual([])
  dispose()
})

test('a shortcut pick that ends without an image is a toast in the window it reports to', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(() => <DesktopWindowCapture />, container)
  await waitFor(() => handlers.has('desktop-window-capture-state'))

  state({ capturing: false, windowId: 'main', origin: 'shortcut', status: 'empty' })
  expect(toasts).toEqual(['No image was captured.'])
  // Another window's pick, and Settings' own Capture now, are reported elsewhere.
  state({ capturing: false, windowId: 'popout-1', origin: 'shortcut', status: 'timeout' })
  state({ capturing: false, windowId: 'main', origin: 'settings', status: 'timeout' })
  expect(toasts).toEqual(['No image was captured.'])
  dispose()
})
