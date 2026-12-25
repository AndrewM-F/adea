import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { toast } from '@adea-ai/ui/components/ui/toast'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { Toaster } = await import('@adea-ai/ui/components/ui/toast')
const { showDesktopSurfaceMirrorFailure } = await import('../src/components/desktop-surface-notice')
const { registerDesktopWindowOpacity } = await import('../src/lib/desktop-platform-services')
const {
  chooseWindowOpacity,
  chooseWindowTransparency,
  registerWindowOpacityService,
  reportWindowOpacity,
} = await import('@adea-ai/workspace-ui/window-opacity')

let dispose: (() => void) | undefined
let restoreError: (() => void) | undefined
let restoreDismiss: (() => void) | undefined

async function waitFor(check: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 3000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

afterEach(() => {
  dispose?.()
  dispose = undefined
  restoreError?.()
  restoreError = undefined
  restoreDismiss?.()
  restoreDismiss = undefined
  delete window.__adeaDesktop
  registerWindowOpacityService(undefined)
  document.body.innerHTML = ''
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('shows a persistent shared error toast with a retry action and dismiss callback', () => {
  let options: Parameters<typeof toast.show>[0] | undefined
  const error = spyOn(toast, 'show').mockImplementation((nextOptions) => {
    options = nextOptions
    return 37
  })
  restoreError = () => error.mockRestore()
  const dismiss = spyOn(toast, 'dismiss').mockImplementation(() => undefined)
  restoreDismiss = () => dismiss.mockRestore()

  let retries = 0
  const hide = showDesktopSurfaceMirrorFailure(() => retries++)

  expect(options!.title).toBe("Couldn't save window opacity")
  expect(options!.tone).toBe('destructive')
  expect(options!.persistent).toBe(true)
  expect(options!.description).toContain('Change it in Appearance settings.')

  const container = document.createElement('div')
  document.body.appendChild(container)
  // The toast builds its action when it inserts the card, so the option is a builder.
  expect(typeof options!.action).toBe('function')
  dispose = render(() => options!.action!(), container)
  const tryAgain = [...container.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'Try again'
  )
  expect(tryAgain).toBeDefined()
  tryAgain!.click()
  expect(retries).toBe(1)

  hide()
  expect(dismiss).toHaveBeenCalledWith(37)
})

test('renders the retry notice in the shared toaster', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  dispose = render(() => <Toaster />, container)
  let retries = 0
  const hide = showDesktopSurfaceMirrorFailure(() => retries++)
  await waitFor(
    () => document.body.textContent?.includes("Couldn't save window opacity") === true,
    'The surface notice did not render'
  )
  const retry = [...document.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'Try again'
  )
  expect(retry).toBeDefined()
  retry!.click()
  expect(retries).toBe(1)
  hide()
})

test('an exhausted mirror exposes a working retry through the desktop adapter', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  dispose = render(() => <Toaster />, container)
  let online = false
  let revision = 0
  let saved: Record<string, unknown> | null = null
  window.__adeaDesktop = {
    async invoke(command, args) {
      if (!online) throw new Error('offline')
      if (command === 'desktop_preferences_snapshot')
        return { revision: String(revision), preferences: saved }
      if (command === 'desktop_preferences_compare_save') {
        saved = args?.preferences as Record<string, unknown>
        return { updated: true, revision: String(++revision) }
      }
      throw new Error(`Unexpected command: ${command}`)
    },
    async listen() {
      return () => {}
    },
  }
  registerDesktopWindowOpacity()
  reportWindowOpacity({
    choice: 'system',
    system: null,
    systemSource: null,
    effective: 'opaque',
    available: true,
  })
  flush()
  chooseWindowOpacity('glassy')
  await waitFor(
    () => document.body.textContent?.includes("Couldn't save window opacity") === true,
    'The failed mirror did not show a notice'
  )
  online = true
  const retry = [...document.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'Try again'
  )
  expect(retry).toBeDefined()
  retry!.click()
  await waitFor(
    () => (saved as Record<string, unknown> | null)?.windowOpacity === 'glassy',
    'Retry did not save the window opacity'
  )
  expect(saved).toMatchObject({ windowOpacity: 'glassy' })
})

test('an opacity slider that could not be saved says so', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  dispose = render(() => <Toaster />, container)
  window.__adeaDesktop = {
    async invoke() {
      throw new Error('offline')
    },
    async listen() {
      return () => {}
    },
  }
  registerDesktopWindowOpacity()
  reportWindowOpacity({
    choice: 'transparent',
    system: null,
    systemSource: null,
    effective: 'transparent',
    available: true,
  })
  flush()
  chooseWindowTransparency(0.8)
  await waitFor(
    () => document.body.textContent?.includes("Couldn't save window opacity") === true,
    'The failed slider save did not show a notice'
  )
})
