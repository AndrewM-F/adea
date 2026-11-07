import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { createSignal } = await import('solid-js')
const { render } = await import('solid-js/web')
const { conversationConnection, ConversationConnectionNotice } =
  await import('../../src/conversation-connection')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const notice = () => document.querySelector<HTMLElement>('[data-conversation-connection]')
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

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

test('a short drop never shows; a lasting one shows politely with Retry, and recovery clears it', async () => {
  const [state, setState] = createSignal<'reconnecting' | 'refresh-failed' | undefined>()
  let retries = 0
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <ConversationConnectionNotice state={state()} graceMs={20} onRetry={() => (retries += 1)} />
    ),
    root
  )

  setState('reconnecting')
  await wait(5)
  setState(undefined)
  await wait(30)
  expect(notice()).toBeNull()

  setState('reconnecting')
  await wait(5)
  expect(notice()).toBeNull()
  await wait(30)
  expect(notice()?.getAttribute('role')).toBe('status')
  expect(notice()?.textContent).toContain('Reconnecting. New messages will appear')

  // Moving from one problem to the other keeps the notice up without a second wait.
  setState('refresh-failed')
  await wait(0)
  expect(notice()?.dataset.conversationConnection).toBe('refresh-failed')
  expect(notice()?.textContent).toContain('Showing the history loaded earlier.')
  notice()!.querySelector('button')!.click()
  expect(retries).toBe(1)

  setState(undefined)
  await wait(0)
  expect(notice()).toBeNull()
})
