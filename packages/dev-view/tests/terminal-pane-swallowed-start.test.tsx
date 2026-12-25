// The Dec 10 Dev clip: on Arch, systemd's /etc/profile.d/80-systemd-osc-context.sh sets PS0 to emit
// OSC 3008, and with it the shell's "command started" mark never reaches the pane. An agent started
// from the pane (the launch menu, the command input, a new terminal's first command) then lost its
// mark at once: the toolbar, the tab and Home showed "Terminal bash". The pane now names the agent it
// started until the shell draws its next prompt. The DOM is registered before the components load
// because Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DevStreamFrame } from '@adea-ai/types/dev-runtime'

import type { CliAgent } from '../src/terminal/agents'
import type { TerminalStreamHandlers, TerminalStreamSocket } from '../src/terminal/transport'

GlobalRegistrator.register()
// happy-dom has no font loading; the terminal waits on it before measuring glyphs.
if (!('fonts' in document))
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: { check: () => true, load: async () => [] },
  })

const { render } = await import('@solidjs/web')
const { TerminalPane } = await import('../src/terminal/terminal-pane')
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

function mount(initialCommand: string) {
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
  const reported: Array<string | undefined> = []
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <TerminalPane
        connect={connect}
        fromSequence="0"
        heartbeatMode="server_only"
        initialCommand={initialCommand}
        onAgent={(agent: CliAgent | undefined) => reported.push(agent?.name)}
      />
    ),
    container
  )
  return {
    ready: () => until(() => handlers !== undefined, 'the stream'),
    output: (text: string) =>
      handlers!.onFrame({
        type: 'data',
        sequence: String(sequence++),
        bytes: encoder.encode(text),
      } as DevStreamFrame),
    agent: () => reported.at(-1),
    done: () => {
      dispose()
      container.remove()
    },
  }
}

test('an agent started from the pane keeps its mark when the shell never reports its start', async () => {
  const pane = mount('claude')
  await pane.ready()
  // The shell draws its first prompt and runs the agent, but the start mark never comes.
  pane.output(event('S', 'bash;shell') + event('A', '') + '~/storefront $ ')
  pane.output('claude\r\nWelcome to Claude Code\r\n')
  await settle(100)
  expect(pane.agent()).toBe('Claude Code')
  // The agent quits: the shell's next prompt ends it.
  pane.output(event('A', '') + '~/storefront $ ')
  await until(() => pane.agent() === undefined, 'the mark to clear at the next prompt')
  pane.done()
})
