// What the thread draws for corrections after a host restart (adea#456): the window that sent one
// keeps its words, another window says only that an earlier one was lost, and nothing without
// words can be sent again. The DOM is registered before the components load.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { ChatSteers } = await import('../src/chat/chat-steer')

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
        binding={{ view: () => ({ rows, pending: false }) } as never}
        sendNextTurn={(text) => void sent.push(text)}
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
