// Starting the first conversation disables the field while it runs. When the start is refused the
// field is there again, and the keyboard must be back in it rather than at the top of the page.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { delegateEvents, render } = await import('@solidjs/web')
delegateEvents(['click', 'input', 'keydown', 'beforeinput'])
const { flush: applyWrites } = await import('solid-js')
const { FirstRunOnboarding } = await import('../src/chat/onboarding/first-run-onboarding')
const { ChatRuntimeError } = await import('../src/chat/model/commands')

const settle = () => new Promise((resolve) => setTimeout(resolve, 5))
const field = () => document.querySelector<HTMLTextAreaElement>('#dev-onboarding-prompt')

let dispose: (() => void) | undefined
afterAll(() => GlobalRegistrator.unregister())
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})

async function startAndFail(reason: Error) {
  const answer = Promise.withResolvers<{ runtimeSessionId: string }>()
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <FirstRunOnboarding
        facts={{ harness: { state: 'ready' }, projectReady: true }}
        port={{
          installHarness: () => Promise.reject(new Error('not in this test')),
          harnessInstallStatus: () => Promise.reject(new Error('not in this test')),
          createConversation: () => answer.promise,
        }}
        onAction={() => undefined}
        onConversation={() => undefined}
      />
    ),
    host
  )
  await settle()
  expect(document.activeElement).toBe(field())
  field()!.value = 'Fix the build'
  field()!.dispatchEvent(new Event('input', { bubbles: true }))
  applyWrites()
  field()!.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  )
  applyWrites()
  await settle()
  expect(field()!.disabled).toBe(true)
  // The browser takes focus off a disabled field when it next draws; happy-dom leaves it there.
  field()!.blur()
  answer.reject(reason)
  await settle()
  applyWrites()
  await settle()
}

test('a refused start leaves the keyboard in the first message', async () => {
  await startAndFail(new Error('offline'))
  expect(field()!.disabled).toBe(false)
  expect(document.activeElement).toBe(field())
})

test('a start that needs an account moves the keyboard to Sign in', async () => {
  await startAndFail(
    new ChatRuntimeError({ code: 'auth_required', retryable: true, message: 'Sign in' })
  )
  expect(document.activeElement?.textContent).toBe('Sign in')
})
