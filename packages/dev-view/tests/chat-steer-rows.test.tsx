// What the thread draws for corrections after a host restart (adea#456): the window that sent one
// keeps its words, another window says only that an earlier one was lost, and nothing without
// words can be sent again. The DOM is registered before the components load.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { ChatSteers, createSteerBinding } = await import('../src/chat/chat-steer')

afterAll(() => GlobalRegistrator.unregister())

test('lost, unknown and offered corrections each say so, and only known words can be sent', () => {
  const rows = [
    { commandId: 'a', state: 'lost', status: 'Lost: the host restarted', nextTurnOffered: false },
    {
      commandId: 'b',
      text: 'use rg',
      state: 'unknown',
      status: 'May not have arrived',
      nextTurnOffered: false,
    },
    {
      commandId: 'c',
      text: 'skip e2e',
      state: 'failed',
      status: 'The turn ended first',
      nextTurnOffered: true,
    },
  ] as const
  const sent: string[] = []
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ChatSteers
        binding={
          {
            view: () => ({ rows, pending: false }),
            offersNextTurn: (row: { nextTurnOffered: boolean }) => row.nextTurnOffered,
            sendNextTurn: (row: { text: string }) => void sent.push(row.text),
          } as never
        }
      />
    ),
    host
  )
  flush()
  const items = [...host.querySelectorAll('[data-chat-steer]')]
  expect(items.map((item) => item.getAttribute('data-chat-steer'))).toEqual([
    'lost',
    'unknown',
    'failed',
  ])
  expect(items[0]!.textContent).toBe('Earlier correctionLost: the host restarted')
  expect(items[1]!.textContent).toBe('use rgMay not have arrived')
  const buttons = host.querySelectorAll('button')
  expect(buttons).toHaveLength(1)
  buttons[0]!.click()
  expect(sent).toEqual(['skip e2e'])
  dispose()
})

const snapshot = {
  runtimeSessionId: 'session-1',
  generation: 1,
  capability: { mode: 'unsupported', reason: 'turn_not_running' },
  commands: [
    {
      commandId: 'offered-1',
      sequence: 0,
      mode: 'immediate',
      text: 'skip e2e',
      state: 'failed',
      failure: 'turn_ended',
      nextTurnOffered: true,
    },
  ],
}

test('an offered correction is sent as the next message once, and offered again if that failed', async () => {
  const sent: string[] = []
  let refuse = true
  let settle: (() => void) | undefined
  const mount = () => {
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(() => {
      const binding = createSteerBinding({
        port: { read: async () => snapshot, send: async () => snapshot } as never,
        identity: { runtimeSessionId: 'session-1', generation: 1 },
        sendNextTurn: async (text) => {
          sent.push(text)
          await new Promise<void>((resolve) => (settle = resolve))
          if (refuse) throw new Error('The agent is not connected.')
        },
      })
      return <ChatSteers binding={binding} />
    }, host)
    const drawn = async () => {
      for (let turn = 0; turn < 5; turn += 1) await Promise.resolve()
      flush()
      return host.querySelector('button')
    }
    return { drawn, dispose }
  }
  const first = mount()
  const offer = await first.drawn()
  expect(offer?.textContent).toBe('Send as next message')
  offer!.click()
  offer!.click()
  // Not offered while it is on its way, and a double press sends it once.
  expect(await first.drawn()).toBeNull()
  expect(sent).toEqual(['skip e2e'])
  settle?.()
  const again = await first.drawn()
  expect(again).not.toBeNull()
  refuse = false
  again!.click()
  await first.drawn()
  settle?.()
  expect(await first.drawn()).toBeNull()
  expect(sent).toEqual(['skip e2e', 'skip e2e'])
  first.dispose()
  // The host still offers it when the session is shown again; it was sent.
  const second = mount()
  expect(await second.drawn()).toBeNull()
  second.dispose()
})

const offered = (pending: boolean) => ({
  rows: [{ commandId: 'c', text: 'skip e2e', state: 'failed', nextTurnOffered: true }],
  pending,
})

test('Send as next message keeps the focus while the corrections are read again', () => {
  const [view, setView] = createSignal(offered(false))
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <ChatSteers binding={{ view, offersNextTurn: () => true } as never} />,
    host
  )
  try {
    flush()
    const send = host.querySelector('button')!
    send.focus()
    setView(offered(true))
    flush()
    expect(host.querySelector('button') === send).toBe(true)
    expect(document.activeElement === send).toBe(true)
  } finally {
    dispose()
    host.remove()
  }
})

test('reading a correction again keeps its row, so its new state is announced and focus stays', () => {
  const row = { commandId: 'c', text: 'skip e2e', state: 'failed', nextTurnOffered: true }
  const [rows, setRows] = createSignal([{ ...row, status: 'Waiting' }])
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ChatSteers
        binding={
          {
            view: () => ({ rows: rows(), pending: false }),
            offersNextTurn: () => true,
          } as never
        }
      />
    ),
    host
  )
  flush()
  const status = host.querySelector('[role="status"]')!
  const send = host.querySelector('button')!
  send.focus()
  setRows([{ ...row, status: 'The turn ended first' }])
  flush()
  expect(status.isConnected).toBe(true)
  expect(status.textContent).toBe('The turn ended first')
  expect(document.activeElement === send).toBe(true)
  dispose()
  host.remove()
})
