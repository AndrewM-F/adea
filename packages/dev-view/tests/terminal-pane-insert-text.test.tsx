// What another pane hands a terminal goes in as text: no control characters, and no Enter where the
// program did not ask for bracketed paste.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DevStreamFrame } from '@adea-ai/types/dev-runtime'

import type { TerminalStreamHandlers } from '../src/terminal/transport'

GlobalRegistrator.register()
// happy-dom has no font loading; the terminal waits on it before measuring glyphs.
if (!('fonts' in document))
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: { check: () => true, load: async () => [] },
  })

const { render } = await import('@solidjs/web')
const { TerminalPane } = await import('../src/terminal/terminal-pane')
const { dispatchInsertText } = await import('../src/insert-text')
const { pause } = await import('./until')

beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('inserted text carries no control character and no Enter', async () => {
  const opened: TerminalStreamHandlers[] = []
  let written = ''
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <TerminalPane
        connect={(next) => {
          opened.push(next)
          queueMicrotask(() =>
            next.onFrame({
              type: 'opened',
              protocol: 'terminal-bytes-v1',
              generation: 1,
              nextSequence: '0',
            } as DevStreamFrame)
          )
          return {
            bufferedAmount: 0,
            open: true,
            send: (frame) => {
              if (frame.type === 'input') written += new TextDecoder().decode(frame.bytes)
            },
            close: () => undefined,
          }
        }}
        fromSequence="0"
        heartbeatMode="server_only"
      />
    ),
    container
  )
  for (let tries = 0; tries < 100 && opened.length === 0; tries += 1) await pause(10)
  await pause(50)
  // A program runs, so the text goes to the terminal rather than the command input.
  const output = (text: string, sequence: string) =>
    opened[0]!.onFrame({
      type: 'data',
      sequence,
      bytes: new TextEncoder().encode(text),
    } as DevStreamFrame)
  output('running', '0')
  await pause(50)
  const receiver = container.querySelector('[data-insert-text]')!
  expect(dispatchInsertText(receiver, 'one\x1b[201~\ntwo\n')).toBe(true)
  await pause(50)
  expect(written).toContain('one[201~ two ')
  expect(written).not.toContain('\r')

  written = ''
  output('\x1b[?2004h', '1')
  await pause(50)
  dispatchInsertText(receiver, 'one\x1b[201~\ntwo\n')
  await pause(50)
  expect(written).toContain('\x1b[200~one[201~\rtwo\r\x1b[201~')
  dispose()
  container.remove()
})
