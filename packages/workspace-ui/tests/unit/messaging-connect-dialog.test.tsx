// The pairing dialog while its state is re-read every three seconds: a pick reads the picked Agent,
// and a token being typed outlives every re-read. Timers run on a fake clock the tests move.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { MessagingConnection, MessagingConnections } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { MessagingConnectDialog } = await import('../../src/telegram-connect-dialog')

let dispose: (() => void) | undefined
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  jest.useRealTimers()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const agent = (id: string, name: string) => ({ id, name }) as AgentSummary
const bot = (over: Partial<MessagingConnection> = {}): MessagingConnection => ({
  id: 'binding-1',
  provider: 'telegram',
  username: 'octy_bot',
  paired: true,
  read: true,
  post: true,
  provedAt: 1,
  activity: 'ready',
  ...over,
})
const state = (...bindings: MessagingConnection[]): MessagingConnections => ({
  bindings,
  unsupported: [],
  telegramAvailable: true,
  available: { telegram: true, slack: true, discord: true },
})
const POLL = 3_000
const settle = () => jest.advanceTimersByTimeAsync(10)

const unused = async () => {
  throw new Error('unused')
}

function open(
  provider: 'telegram' | 'slack',
  list: (agentId: string) => Promise<MessagingConnections>,
  agents = [agent('agent-octy', 'Octy')],
  connect: () => Promise<{ id: string; link: string }> = unused
) {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <MessagingConnectDialog
        provider={provider}
        agents={agents}
        service={{ list, connect, pair: unused, configure: unused, revoke: unused }}
        onClose={() => undefined}
      />
    ),
    root
  )
}

test('picking another Agent reads that Agent at once', async () => {
  const asked: string[] = []
  open(
    'telegram',
    async (id) => {
      asked.push(id)
      return state(bot({ username: id === 'agent-two' ? 'second_bot' : 'octy_bot' }))
    },
    [agent('agent-octy', 'Octy'), agent('agent-two', 'Second')]
  )
  await settle()
  expect(document.body.textContent).toContain('@octy_bot')
  asked.length = 0
  const select = document.querySelector('select')!
  select.value = 'agent-two'
  select.dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
  expect(asked).toEqual(['agent-two'])
  expect(document.body.textContent).toContain('@second_bot')
  expect(document.body.textContent).not.toContain('@octy_bot')
})

const token = () => document.querySelector<HTMLInputElement>('input[name="token"]')
const disconnect = () =>
  [...document.querySelectorAll('button')].find(
    (button) => button.textContent === 'Disconnect Telegram'
  )!

test('a typed token outlives a re-read that changed another connection, and one that failed', async () => {
  let activity: MessagingConnection['activity'] = 'ready'
  let failing = false
  open('slack', async () => {
    if (failing) throw new Error('messaging_unavailable')
    return state(bot({ activity }))
  })
  await settle()
  token()!.value = 'typed'
  activity = 'offline'
  await jest.advanceTimersByTimeAsync(POLL)
  expect(token()?.value).toBe('typed')
  failing = true
  await jest.advanceTimersByTimeAsync(POLL)
  expect(token()?.value).toBe('typed')
})

test("a re-read keeps the focused button and shows the connection's new state", async () => {
  let activity: MessagingConnection['activity'] = 'waiting_for_reply'
  open('telegram', async () => state(bot({ activity })))
  await settle()
  const focused = disconnect()
  focused.focus()
  activity = 'ready'
  await jest.advanceTimersByTimeAsync(POLL)
  expect(document.body.textContent).toContain('Verified reply sent.')
  expect(disconnect()).toBe(focused)
  expect(document.activeElement).toBe(focused)
})

test('a pairing link that ran out is taken away', async () => {
  let bindings: MessagingConnection[] = []
  open(
    'telegram',
    async () => state(...bindings),
    [agent('agent-octy', 'Octy')],
    async () => {
      bindings = [bot({ paired: false, provedAt: null, activity: 'waiting_for_pairing' })]
      return { id: 'binding-1', link: 'https://t.me/octy_bot?start=code' }
    }
  )
  await settle()
  token()!.value = 'typed'
  document
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  expect(document.body.textContent).toContain('Pair in Telegram')
  bindings = [bot({ paired: false, provedAt: null, activity: 'expired' })]
  await jest.advanceTimersByTimeAsync(POLL)
  expect(document.body.textContent).toContain('pairing code expired')
  expect(document.body.textContent).not.toContain('Pair in Telegram')
})

test('a connection whose record is damaged says so and can only be disconnected', async () => {
  open('telegram', async () =>
    state(
      bot({
        username: '',
        paired: false,
        read: false,
        post: false,
        provedAt: null,
        activity: 'damaged',
      })
    )
  )
  await settle()
  const section = document.querySelector('[role="dialog"] section')!
  expect(section.textContent).toContain('can’t be read any more')
  expect(section.textContent).not.toContain('@')
  expect([...section.querySelectorAll('button')].map(({ textContent }) => textContent)).toEqual([
    'Disconnect Telegram',
  ])
})
