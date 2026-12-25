// A message the CLI never took waits in chat as unsent, with Send again. The words exist nowhere
// else, so when the terminal has closed by the time the person presses it, they must stay.
import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { createRoot, flush } from 'solid-js'

import { createTuiConversation, resetTuiTurns, tuiTurns } from '../src/chat/tui-conversation'
import type { TuiBridge } from '../src/terminal/tui-bridge'

beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
  resetTuiTurns()
})

/** Lets a send wait out its echo checks without waiting for real. */
async function settle(work: Promise<void>) {
  // Longer than both echo waits of one send.
  for (let step = 0; step < 100; step += 1) {
    jest.advanceTimersByTime(50)
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve()
  }
  await work
  flush()
}

test('Send again on a terminal that closed keeps the message, still unsent', async () => {
  let open = true
  const screen = { lines: ['Trust this folder?'], top: 0, alternate: false }
  const bridge = {
    screen: () => screen,
    bracketedPaste: () => false,
    write: () => open,
    onChange: () => () => {},
  } as unknown as TuiBridge
  const { chat, dispose } = createRoot((stop) => ({
    dispose: stop,
    chat: createTuiConversation({
      runtimeSessionId: () => 'session-a',
      sessionKey: () => 'session-a',
      bridge: () => bridge,
    }),
  }))
  await settle(chat.send('fix the parser'))
  const [unsent] = tuiTurns('session-a')
  expect(unsent).toMatchObject({ text: 'fix the parser', unsent: true })

  open = false
  await settle(chat.resend(unsent!.id))
  expect(tuiTurns('session-a').map((turn) => [turn.text, turn.unsent])).toEqual([
    ['fix the parser', true],
  ])

  // Twice in a row it is still one message.
  await settle(chat.resend(unsent!.id))
  expect(tuiTurns('session-a')).toHaveLength(1)
  dispose()
})
