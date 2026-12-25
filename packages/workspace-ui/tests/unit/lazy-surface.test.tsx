// A part of the app that loads on demand and cannot costs only itself: the rest of the page stays,
// a toast says so, its opener is closed, and opening it again loads it again.
import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const dismissed: number[] = []
const toasts: { title: string; options?: { description?: string } }[] = []
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    error: (title: string, options?: { description?: string }) => toasts.push({ title, options }),
    dismiss: (id: number) => dismissed.push(id),
  },
}))

const { render } = await import('@solidjs/web')
const { createSignal, Errored, flush, Loading, Show } = await import('solid-js')
const { Textarea } = await import('@adea-ai/ui/components/ui/textarea')
const { lazy } = await import('@adea-ai/app-ui/lib/lazy-surface')

type PanelProps = { open?: boolean; onOpenChange?: (open: boolean) => void; onClose?: () => void }
const Panel = (_props: PanelProps) => <p data-panel="">Panel</p>
/** A chunk that loads only while `up`, like a file on a server the device may not reach. */
const chunk = () => {
  const state = { up: false, loads: 0 }
  const load = async () => {
    state.loads += 1
    if (!state.up) throw new TypeError('Failed to fetch dynamically imported module')
    return { default: Panel }
  }
  return { state, load }
}

const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const panel = () => document.querySelector('[data-panel]')
const text = () => document.body.textContent ?? ''
const page = (content: () => unknown) => () => (
  <Errored fallback={() => <p>Unable to open ADEA</p>}>
    <p>The rest</p>
    <Loading fallback={<p>Loading</p>}>{content() as never}</Loading>
  </Errored>
)

let dispose: (() => void) | undefined
let warn: typeof console.warn
beforeEach(() => {
  toasts.length = 0
  dismissed.length = 0
  warn = console.warn
  console.warn = () => undefined
})
afterEach(() => {
  dispose?.()
  console.warn = warn
  document.body.innerHTML = ''
})
afterAll(async () => {
  void mock.module(TOAST_MODULE, () => realToastModule)
  await GlobalRegistrator.unregister()
})

test('a sheet that cannot load closes with a toast, and the next press opens it', async () => {
  const { state, load } = chunk()
  const Sheet = lazy(load)
  const [open, setOpen] = createSignal(false)
  dispose = render(
    page(() => (
      <Show when={open()}>
        <Sheet open={open()} onOpenChange={setOpen} />
      </Show>
    )),
    document.body
  )
  await settle()
  setOpen(true)
  await settle()
  expect(text()).toContain('The rest')
  expect(text()).not.toContain('Unable to open ADEA')
  expect(open()).toBe(false)
  expect(toasts.map((entry) => entry.title)).toEqual(['Couldn’t open that'])

  state.up = true
  setOpen(true)
  await settle()
  expect(panel()).not.toBeNull()
  expect(state.loads).toBe(2)
  expect(toasts).toHaveLength(1)
})

test('the toast goes once the part that failed loads, and not for another part', async () => {
  const failing = chunk()
  const other = chunk()
  const Failing = lazy(failing.load)
  const Other = lazy(other.load)
  const [showing, setShowing] = createSignal<'failing' | 'other' | undefined>()
  dispose = render(
    page(() => (
      <>
        <Show when={showing() === 'failing'}>
          <Failing onOpenChange={() => setShowing(undefined)} />
        </Show>
        <Show when={showing() === 'other'}>
          <Other />
        </Show>
      </>
    )),
    document.body
  )
  // A failure nobody was told about is not the one the toast is for.
  await Other.preload()
  setShowing('failing')
  await settle()
  expect(toasts).toHaveLength(1)
  dismissed.length = 0
  other.state.up = true
  setShowing('other')
  await settle()
  expect(panel()).not.toBeNull()
  expect(dismissed).toEqual([])

  failing.state.up = true
  setShowing('failing')
  await settle()
  expect(dismissed).toHaveLength(1)
})

test('text typed elsewhere stays as it was when a surface cannot load', async () => {
  const Sheet = lazy(chunk().load)
  const [open, setOpen] = createSignal(false)
  dispose = render(
    page(() => (
      <>
        <Textarea aria-label="Message" />
        <Show when={open()}>
          <Sheet open={open()} onOpenChange={setOpen} />
        </Show>
      </>
    )),
    document.body
  )
  const field = document.querySelector('textarea')!
  field.value = 'half a thought'
  setOpen(true)
  await settle()
  expect(toasts).toHaveLength(1)
  expect(document.querySelector('textarea')).toBe(field)
  expect(field.isConnected).toBe(true)
  expect(field.value).toBe('half a thought')
})

test('the toast says to check the connection offline, and to save text before a reload', async () => {
  for (const [onLine, description] of [
    [false, 'Check your connection.'],
    // A deploy replaced the file: only a reload gets the new one, and the person picks when.
    [true, 'Save unsent text, then reload ADEA.'],
  ] as const) {
    Object.defineProperty(navigator, 'onLine', { value: onLine, configurable: true })
    const Pane = lazy(chunk().load)
    toasts.length = 0
    dispose = render(
      page(() => <Pane />),
      document.body
    )
    await settle()
    expect(toasts.map((entry) => entry.options?.description)).toEqual([description])
    expect(toasts[0]?.options).not.toHaveProperty('action')
    dispose()
  }
  Reflect.deleteProperty(navigator, 'onLine')
})

test('a dialog closes through the callback it names, and never through one it does not', async () => {
  const closed: string[] = []
  const Named = lazy(chunk().load, { dismiss: (props) => props.onClose?.() })
  const Unnamed = lazy(chunk().load)
  dispose = render(
    page(() => (
      <>
        <Named onClose={() => closed.push('named')} />
        <Unnamed onClose={() => closed.push('unnamed')} />
      </>
    )),
    document.body
  )
  await settle()
  expect(closed).toEqual(['named'])
})

test('a pane that stays on screen loads by itself once the device is back online', async () => {
  const { state, load } = chunk()
  const Pane = lazy(load)
  dispose = render(
    page(() => <Pane />),
    document.body
  )
  await settle()
  expect(panel()).toBeNull()
  state.up = true
  window.dispatchEvent(new Event('online'))
  await settle()
  expect(panel()).not.toBeNull()
})

test('loading ahead of the first press fails without a toast and is tried again', async () => {
  const { state, load } = chunk()
  const Pane = lazy(load)
  await Pane.preload()
  expect(toasts).toEqual([])
  state.up = true
  dispose = render(
    page(() => <Pane />),
    document.body
  )
  await settle()
  expect(panel()).not.toBeNull()
  expect(toasts).toEqual([])
})

test('a closed dialog kept on the page fails quietly and loads when it opens', async () => {
  const { state, load } = chunk()
  const Dialog = lazy(load)
  const [open, setOpen] = createSignal(false)
  dispose = render(
    page(() => <Dialog open={open()} onOpenChange={setOpen} />),
    document.body
  )
  await settle()
  expect(toasts).toEqual([])
  state.up = true
  setOpen(true)
  await settle()
  expect(panel()).not.toBeNull()
  expect(toasts).toEqual([])
})

test('an error thrown by a loaded surface still reaches the error boundary', async () => {
  const Broken = lazy(async () => ({
    default: (): never => {
      throw new Error('a bug')
    },
  }))
  const error = console.error
  console.error = () => undefined
  dispose = render(
    page(() => <Broken />),
    document.body
  )
  await settle()
  flush()
  console.error = error
  expect(text()).toContain('Unable to open ADEA')
  expect(toasts).toEqual([])
})
