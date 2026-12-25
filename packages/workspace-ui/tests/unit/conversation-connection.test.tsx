import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { clearRecordedToasts } = await import('./toast-recorder')
const { toast } = await import('@adea-ai/ui/components/ui/toast')
const { createSignal, flush } = await import('solid-js')
const { render } = await import('@solidjs/web')
const { conversationConnection, ConversationConnectionNotice } =
  await import('../../src/conversation-connection')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  jest.useRealTimers()
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

// The shared recorder keeps a toast's words. Each test also keeps which toasts are still up and
// their actions, so it can press Retry as a person would in the toast. The toast methods are put
// back after each test, since the toast module is shared by the whole run.
type Shown = { tone: string; title: string; action?: () => import('@solidjs/web').JSX.Element }
const realToast = { info: toast.info, warning: toast.warning, dismiss: toast.dismiss }
const up = new Map<number, Shown>()
beforeEach(() => {
  up.clear()
  for (const tone of ['info', 'warning'] as const) {
    toast[tone] = (title, options) => {
      const id = realToast[tone](title, options)
      up.set(id, { tone, title, action: options?.action })
      return id
    }
  }
  toast.dismiss = (id) => {
    up.delete(id)
    realToast.dismiss(id)
  }
})
afterEach(() => Object.assign(toast, realToast))

/** The connection toast that is up now, if one is. */
const notice = () => [...up.values()].at(-1)
const pressRetry = () => {
  const host = document.createElement('div')
  document.body.append(host)
  const disposeAction = render(notice()!.action!, host)
  host.querySelector('button')!.click()
  disposeAction()
}

function mount(graceMs?: number) {
  const [state, setState] = createSignal<'reconnecting' | 'refresh-failed' | undefined>()
  const retries = { count: 0 }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <ConversationConnectionNotice
        state={state()}
        graceMs={graceMs}
        onRetry={() => (retries.count += 1)}
      />
    ),
    root
  )
  return { setState, retries }
}

test('the notice speaks only over history already shown, a dropped stream first', () => {
  const shown = { refreshFailed: false, historyShown: true } as const
  expect(conversationConnection({ ...shown, stream: undefined })).toBeUndefined()
  expect(conversationConnection({ ...shown, stream: 'connecting' })).toBeUndefined()
  expect(conversationConnection({ ...shown, stream: 'live' })).toBeUndefined()
  expect(conversationConnection({ ...shown, stream: 'reconnecting' })).toBe('reconnecting')
  expect(conversationConnection({ ...shown, stream: 'live', refreshFailed: true })).toBe(
    'refresh-failed'
  )
  expect(conversationConnection({ ...shown, stream: 'reconnecting', refreshFailed: true })).toBe(
    'reconnecting'
  )
  // A stream that stopped is not reconnecting: what is shown is only earlier history.
  expect(conversationConnection({ ...shown, stream: 'stopped' })).toBe('refresh-failed')
  // Loading and error surfaces own an empty transcript; a device-local workspace has no stream.
  expect(
    conversationConnection({ stream: 'reconnecting', refreshFailed: true, historyShown: false })
  ).toBeUndefined()
})

test('a short drop never shows; a lasting one toasts with Retry, and recovery clears it', () => {
  jest.useFakeTimers()
  const { setState, retries } = mount(20)

  setState('reconnecting')
  flush()
  jest.advanceTimersByTime(5)
  flush()
  setState(undefined)
  flush()
  jest.advanceTimersByTime(30)
  flush()
  expect(notice()).toBeUndefined()

  setState('reconnecting')
  flush()
  jest.advanceTimersByTime(19)
  flush()
  expect(notice()).toBeUndefined()
  jest.advanceTimersByTime(1)
  flush()
  expect(notice()).toMatchObject({ tone: 'info', title: 'Reconnecting' })
  expect(notice()?.title).not.toContain('…')
  // A toast, so nothing is added above the composer.
  expect(document.body.textContent).toBe('')

  // Moving from one problem to the other replaces the toast without a second wait.
  setState('refresh-failed')
  flush()
  expect(up.size).toBe(1)
  expect(notice()).toMatchObject({ tone: 'warning' })
  expect(notice()?.title).toContain('Showing earlier history.')
  pressRetry()
  expect(retries.count).toBe(1)

  setState(undefined)
  flush()
  expect(notice()).toBeUndefined()
})

test('without a grace period given, a drop waits three seconds before the notice shows', () => {
  jest.useFakeTimers()
  const { setState } = mount()
  setState('refresh-failed')
  flush()
  jest.advanceTimersByTime(2_999)
  flush()
  expect(notice()).toBeUndefined()
  jest.advanceTimersByTime(1)
  flush()
  expect(notice()?.title).toBe('Couldn’t refresh. Showing earlier history.')
})
