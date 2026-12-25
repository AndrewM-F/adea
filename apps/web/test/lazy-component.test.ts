// The entry points' deferred loader: a part that did not load costs only itself and loads again when
// it is opened again. Only a part the app is nothing without is the route's to report.
import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const toasts: string[] = []
let dismissed = 0
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    error: (title: string) => toasts.push(title),
    dismiss: () => (dismissed += 1),
  },
}))
const SHEET_MODULE = '@adea-ai/workspace-ui/notifications-sheet'
let up = false
let loads = 0
const Sheet = () => {
  const sheet = document.createElement('div')
  sheet.dataset['sheet'] = ''
  return sheet as never
}
mock.module(SHEET_MODULE, () => ({
  get NotificationsSheet() {
    return missing()
  },
}))
const missing = () => {
  loads += 1
  if (!up) throw new TypeError('Failed to fetch dynamically imported module')
  return Sheet
}
const load = async () => missing()

const { createComponent, render } = await import('@solidjs/web')
const { createErrorBoundary } = await import('solid-js')
const { default: lazyComponent } = await import('../src/components/lazy-component')
const { NotificationsControl } = await import('../src/components/notifications-control')

let warn: typeof console.warn
beforeEach(() => {
  up = false
  dismissed = 0
  loads = 0
  toasts.length = 0
  warn = console.warn
  console.warn = () => undefined
})
const disposers: (() => void)[] = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  console.warn = warn
  document.body.innerHTML = ''
})
afterAll(async () => {
  void mock.module(TOAST_MODULE, () => realToastModule)
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
/** Draws `content` under the route's error page. */
function draw(content: () => unknown) {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () =>
      createErrorBoundary(
        () => content() as never,
        () => 'Unable to open ADEA'
      ),
    container
  )
  disposers.push(dispose)
  return { container, dispose }
}

test('the bell says its sheet could not open, closes, and opens it on the next press', async () => {
  const { container } = draw(() =>
    createComponent(NotificationsControl, {
      items: [],
      onAnswer: () => undefined,
      onOpenItem: () => undefined,
    })
  )
  const bell = container.querySelector<HTMLButtonElement>('button')!
  // Hovering loads it early; that failing says nothing yet.
  bell.dispatchEvent(new Event('pointerenter'))
  await settle()
  expect(toasts).toEqual([])
  bell.click()
  await settle()
  expect(container.textContent).not.toContain('Unable to open ADEA')
  expect(toasts).toEqual(['Couldn’t open that'])
  expect(bell.getAttribute('aria-expanded')).toBe('false')

  up = true
  // The bell ignores a press that lands just after its sheet closed.
  await new Promise((resolve) => setTimeout(resolve, 320))
  bell.click()
  await settle()
  expect(container.querySelector('[data-sheet]')).not.toBeNull()
  expect(toasts).toHaveLength(1)
  // What it said no longer holds.
  expect(dismissed).toBe(1)
  bell.click()
})

test('mounting again after a failure loads again, and loads once from then on', async () => {
  const Part = lazyComponent(load)
  const first = draw(() => createComponent(Part, {}))
  await settle()
  expect(toasts).toHaveLength(1)
  first.dispose()

  up = true
  const second = draw(() => createComponent(Part, {}))
  await settle()
  expect(second.container.querySelector('[data-sheet]')).not.toBeNull()
  draw(() => createComponent(Part, {}))
  await settle()
  expect(loads).toBe(2)
})

test('a part still on screen loads when the connection comes back', async () => {
  const Part = lazyComponent(load)
  const { container } = draw(() => createComponent(Part, {}))
  await settle()
  up = true
  window.dispatchEvent(new Event('online'))
  await settle()
  expect(container.querySelector('[data-sheet]')).not.toBeNull()
})

test('a part nobody opened fails without a toast', async () => {
  const Part = lazyComponent(load, { quiet: true })
  const { container } = draw(() => createComponent(Part, {}))
  await settle()
  expect(toasts).toEqual([])
  expect(container.textContent).toBe('')
})

test('an essential part is the route’s to report, and its retry loads again', async () => {
  const Part = lazyComponent(load, { essential: true })
  const first = draw(() => createComponent(Part, {}))
  await settle()
  expect(first.container.textContent).toBe('Unable to open ADEA')
  expect(toasts).toEqual([])
  first.dispose()

  up = true
  const second = draw(() => createComponent(Part, {}))
  await settle()
  expect(second.container.querySelector('[data-sheet]')).not.toBeNull()
})
