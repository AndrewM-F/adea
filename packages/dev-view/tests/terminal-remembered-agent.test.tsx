// #344 Q11: a Codex pane's header read "Terminal zsh". A pane that attaches to its terminal again
// (shown again, or after a relaunch) gets the screen repainted but none of the shell's reports, so
// it could not tell Codex was running and reported no agent, which wiped the mark the header
// reads. The agent each terminal last ran is now remembered and a pane attaching again starts from
// it, until the shell reports again. The DOM is registered before the components load because
// Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DevStreamFrame } from '@adea-ai/types/dev-runtime'

import type { CliAgent } from '../src/terminal/agents'
import type { TerminalStreamHandlers, TerminalStreamSocket } from '../src/terminal/transport'

GlobalRegistrator.register()
if (!('fonts' in document))
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: { check: () => true, load: async () => [] },
  })

const { render } = await import('@solidjs/web')
const { TerminalPane } = await import('../src/terminal/terminal-pane')
const {
  REMEMBERED_AGENTS_MAX,
  rememberedTerminalAgent,
  reportTerminalAgent,
  runningSessionAgent,
  runningTerminalAgent,
  setRememberedAgentStore,
} = await import('../src/terminal/running-agents')
const { pause } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

afterAll(async () => {
  setRememberedAgentStore(undefined)
  await GlobalRegistrator.unregister()
})

const codex: CliAgent = { id: 'codex', name: 'Codex' }
const settle = (ms = 30) => pause(ms)
const encoder = new TextEncoder()
const event = (kind: string, payload: string) => `\x1b]6974;${kind};${payload}\x07`

function memoryStore() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  }
}

test('the agent a terminal ran is remembered, and forgotten once it quits', () => {
  setRememberedAgentStore(memoryStore())
  reportTerminalAgent('term_remember', codex, 'rs_1')
  expect(rememberedTerminalAgent('term_remember')).toEqual(codex)
  reportTerminalAgent('term_remember', undefined)
  expect(rememberedTerminalAgent('term_remember')).toBeUndefined()
})

test('a relaunch reads the remembered agent back from storage for panes, tabs, and sidebar', () => {
  const store = memoryStore()
  const agy = { id: 'antigravity', name: 'Antigravity' }
  // What an earlier app run left behind; this run has no mark of its own for the terminal.
  store.setItem(
    'adea.dev.terminal-agents.v1',
    JSON.stringify([
      ['term_relaunch', codex],
      ['term_agy_relaunch', agy, 'rs_agy'],
    ])
  )
  setRememberedAgentStore(store)
  expect(rememberedTerminalAgent('term_relaunch')).toEqual(codex)
  expect(runningTerminalAgent('term_relaunch')).toEqual(codex)
  expect(runningTerminalAgent('term_agy_relaunch')).toEqual(agy)
  expect(runningSessionAgent(['rs_agy'])).toEqual(agy)
})

test('only the most recent terminals are remembered', () => {
  setRememberedAgentStore(memoryStore())
  for (let index = 0; index <= REMEMBERED_AGENTS_MAX; index++)
    reportTerminalAgent(`term_${index}`, codex)
  expect(rememberedTerminalAgent(`term_${REMEMBERED_AGENTS_MAX}`)).toEqual(codex)
  // The first is past the bound in storage; in memory it is still marked as running.
  reportTerminalAgent('term_0', undefined)
  expect(rememberedTerminalAgent('term_0')).toBeUndefined()
})

function mount(rememberedAgent: CliAgent | undefined) {
  let handlers: TerminalStreamHandlers | undefined
  const reported: (CliAgent | undefined)[] = []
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
        onAgent={(agent) => reported.push(agent)}
        {...(rememberedAgent ? { rememberedAgent } : {})}
      />
    ),
    container
  )
  return {
    ready: async () => {
      for (let attempt = 0; attempt < 200; attempt++) {
        if (handlers) return
        await settle(10)
      }
    },
    output: (text: string) =>
      handlers!.onFrame({
        type: 'data',
        sequence: String(sequence++),
        bytes: encoder.encode(text),
      } as DevStreamFrame),
    last: () => reported.at(-1),
    done: () => {
      dispose()
      container.remove()
    },
  }
}

test('a pane attaching again names the agent its terminal ran, until the shell reports', async () => {
  const pane = mount(codex)
  await pane.ready()
  // The repainted screen carries none of the shell's reports.
  pane.output('Codex is thinking')
  await settle()
  expect(pane.last()).toEqual(codex)
  // Back at the shell's prompt: the shell's own report is the authority again.
  pane.output(event('S', 'zsh;shell') + event('A', '') + '% ')
  await settle()
  expect(pane.last()).toBeUndefined()
  pane.done()
})

test('a pane with nothing remembered names no agent', async () => {
  const pane = mount(undefined)
  await pane.ready()
  pane.output('plain output')
  await settle()
  expect(pane.last()).toBeUndefined()
  pane.done()
})
