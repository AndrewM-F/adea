// Dec 4 feedback: a new tab flashed the shell's prompt (a folder and a session id) and the typed
// harness command for about a second before the agent's TUI took over. A pane the host is starting
// a harness in stays blank, as it was while attaching, until the harness's command starts; then the
// prompt and the typed line are cleared away and the harness fades in. A harness that is the
// terminal's program (no wrapper shell) shows as soon as it is clear no shell event is coming. The
// DOM is registered before the components load because Solid's browser build decides what it is
// when it is imported.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DevStreamFrame } from '@adea-ai/types/dev-runtime'

import type { TerminalStreamHandlers, TerminalStreamSocket } from '../src/terminal/transport'

GlobalRegistrator.register()
// happy-dom has no font loading; the terminal waits on it before measuring glyphs.
if (!('fonts' in document))
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: { check: () => true, load: async () => [] },
  })

const { render } = await import('@solidjs/web')
const { TerminalPane, HARNESS_LAUNCH_SHELL_WAIT_MS } = await import('../src/terminal/terminal-pane')
const { pause } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = (ms = 30) => pause(ms)
const encoder = new TextEncoder()
const event = (kind: string, payload: string) => `\x1b]6974;${kind};${payload}\x07`

async function until(check: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return
    await settle(10)
  }
  throw new Error(`timed out waiting for ${what}`)
}

function mount(launchingHarness: boolean) {
  let handlers: TerminalStreamHandlers | undefined
  const connect = (next: TerminalStreamHandlers): TerminalStreamSocket => {
    handlers = next
    queueMicrotask(() =>
      next.onFrame({
        type: 'opened',
        protocol: 'terminal-bytes-v1',
        generation: 1,
        nextSequence: '0',
      } as DevStreamFrame)
    )
    return { bufferedAmount: 0, open: true, send: () => undefined, close: () => undefined }
  }
  let sequence = 0
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <TerminalPane
        connect={connect}
        fromSequence="0"
        heartbeatMode="server_only"
        launchingHarness={launchingHarness}
      />
    ),
    container
  )
  const pane = () => container.querySelector<HTMLElement>('.dev-terminal-pane')!
  return {
    ready: () => until(() => handlers !== undefined, 'the stream'),
    output: (text: string) =>
      handlers!.onFrame({
        type: 'data',
        sequence: String(sequence++),
        bytes: encoder.encode(text),
      } as DevStreamFrame),
    covered: () => pane().hasAttribute('data-launching'),
    rows: () => container.querySelector('.xterm-rows')?.textContent ?? '',
    done: () => {
      dispose()
      container.remove()
    },
  }
}

test('a harness typed at the first prompt shows from its command start, without the prompt', async () => {
  const pane = mount(true)
  await pane.ready()
  await settle()
  expect(pane.covered()).toBe(true)
  pane.output(event('S', 'zsh;shell') + event('A', '') + '~/repo session-1234 % ')
  pane.output('claude --session-id 1234\r\n')
  await settle(HARNESS_LAUNCH_SHELL_WAIT_MS / 3)
  expect(pane.covered()).toBe(true)
  pane.output(event('C', 'claude --session-id 1234') + 'Welcome to the harness')
  await until(() => !pane.covered(), 'the harness to show')
  await until(() => pane.rows().includes('Welcome'), 'the harness output')
  expect(pane.rows()).not.toContain('session-1234')
  pane.done()
})

test('a harness that is the terminal program shows once no shell event comes', async () => {
  const pane = mount(true)
  await pane.ready()
  pane.output('Harness drawing')
  await settle()
  expect(pane.covered()).toBe(true)
  await until(() => !pane.covered(), 'the program to show')
  pane.done()
})

test('an ordinary terminal is never covered', async () => {
  const pane = mount(false)
  await pane.ready()
  await settle()
  expect(pane.covered()).toBe(false)
  pane.done()
})
