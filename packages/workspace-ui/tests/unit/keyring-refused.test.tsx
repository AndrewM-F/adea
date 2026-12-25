// Linking an agent or a chat bot needs this computer's keyring to keep its key. When it refuses,
// the person is told that at once, not that the token or the network was at fault.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedToasts, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { ExternalAgentConnectDialog } = await import('../../src/external-agent-connect')
const { MessagingConnectDialog } = await import('../../src/telegram-connect-dialog')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function mount(view: Parameters<typeof render>[0]) {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(view, root)
}
const told = () => recordedToasts.map((toast) => `${toast.title} ${toast.description ?? ''}`).join()

// The desktop answers with a code for an agent, and as the message for a chat bot.
const refuse = async () => {
  throw Object.assign(new Error('credential_store_unavailable'), {
    code: 'credential_store_unavailable',
  })
}
const list = async () => ({ bindings: [], unsupported: [], telegramAvailable: true })

test('linking an agent says the keyring refused', async () => {
  mount(() => (
    <ExternalAgentConnectDialog
      open
      service={{ connect: refuse, saveWebhook: refuse, link: refuse, ping: refuse, unlink: refuse }}
      provider="openai_dot"
      onClose={() => undefined}
      onConnected={() => undefined}
      onOpenChat={() => undefined}
    />
  ))
  await until(() => recordedToasts.length > 0, 'the message')
  expect(told()).toContain('keyring did not save the key')
})

test('linking a chat bot says the keyring refused', async () => {
  mount(() => (
    <MessagingConnectDialog
      provider="telegram"
      agents={[{ id: 'agent-octy', name: 'Octy' } as never]}
      service={{ list, connect: refuse, pair: refuse, configure: refuse, revoke: refuse }}
      onClose={() => undefined}
    />
  ))
  await until(() => document.querySelector('input[name="token"]') !== null, 'the token field')
  const field = document.querySelector<HTMLInputElement>('input[name="token"]')!
  field.value = 'a-token'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  field.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await until(() => recordedToasts.length > 0, 'the message')
  expect(told()).toContain('keyring did not save the key')
})
