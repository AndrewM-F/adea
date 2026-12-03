import { afterAll, afterEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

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
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const notice = () => document.querySelector<HTMLElement>('[data-conversation-connection]')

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
  // Loading and error surfaces own an empty transcript; a device-local workspace has no stream.
  expect(
    conversationConnection({ stream: 'reconnecting', refreshFailed: true, historyShown: false })
  ).toBeUndefined()
})

test('a short drop never shows; a lasting one shows politely with Retry, and recovery clears it', () => {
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
  expect(notice()).toBeNull()

  setState('reconnecting')
  flush()
  jest.advanceTimersByTime(19)
  flush()
  expect(notice()).toBeNull()
  jest.advanceTimersByTime(1)
  flush()
  expect(notice()?.getAttribute('role')).toBe('status')
  expect(notice()?.querySelector('[data-slot="spinner"]')?.getAttribute('aria-label')).toBe(
    'Reconnecting'
  )
  expect(notice()?.textContent).not.toContain('…')

  // Moving from one problem to the other keeps the notice up without a second wait.
  setState('refresh-failed')
  flush()
  expect(notice()?.dataset.conversationConnection).toBe('refresh-failed')
  expect(notice()?.textContent).toContain('Showing earlier history.')
  notice()!.querySelector('button')!.click()
  expect(retries.count).toBe(1)

  setState(undefined)
  flush()
  expect(notice()).toBeNull()
})

test('without a grace period given, a drop waits three seconds before the notice shows', () => {
  jest.useFakeTimers()
  const { setState } = mount()
  setState('refresh-failed')
  flush()
  jest.advanceTimersByTime(2_999)
  flush()
  expect(notice()).toBeNull()
  jest.advanceTimersByTime(1)
  flush()
  expect(notice()?.dataset.conversationConnection).toBe('refresh-failed')
})
