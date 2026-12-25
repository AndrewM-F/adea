// Dec 13 feedback: "Kiro-cli agent sessions are still not fully recognized. I now see the pane
// header is updated correctly and doesn't say Terminal, but the terminal toolbar bottom-left
// button still shows the terminal logo instead of the Kiro logo." The header read Core's
// foreground report in any shell state; the toolbar (and the session tab, which reads what the
// toolbar reports) only while the shell reported a command running. Both now read one foreground
// report, so the toolbar's button, the tab and the header name the same agent. The DOM is
// registered before the components load because Solid's browser build decides what it is when it
// is imported.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DevStreamFrame } from '@adea-ai/types/dev-runtime'

import type { CliAgent } from '../src/terminal/agents'
import type { TerminalStreamHandlers, TerminalStreamSocket } from '../src/terminal/transport'

GlobalRegistrator.register()
// happy-dom has no font loading; the terminal waits on it before measuring glyphs, and an open menu
// listens to it.
if (!('fonts' in document))
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: Object.assign(new EventTarget(), { check: () => true, load: async () => [] }),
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

const menuOpen = () => document.querySelector('[role="menu"]') !== null

function mount(agentProgram?: CliAgent) {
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
  const agents: (CliAgent | undefined)[] = []
  const foregrounds: (string | undefined)[] = []
  let sequence = 0
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <TerminalPane
        connect={connect}
        fromSequence="0"
        heartbeatMode="server_only"
        onAgent={(agent) => agents.push(agent)}
        onForeground={(program) => foregrounds.push(program)}
        {...(agentProgram ? { agentProgram } : {})}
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
    /** The agent the toolbar's bottom-left button shows; undefined for the terminal icon. */
    buttonAgent: () =>
      container.querySelector('[data-terminal-launch-menu]')?.getAttribute('data-agent') ??
      undefined,
    /** Opens the button's menu, reads the item with this label, and closes it. */
    menuItem: async (label: string) => {
      const trigger = container.querySelector<HTMLElement>('[data-terminal-launch-menu]')!
      const press = () => {
        trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
        trigger.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }))
        trigger.click()
      }
      press()
      await until(menuOpen, 'the menu')
      const item = document.querySelector(`[role="menuitem"][aria-label="${label}"]`)
      document
        .querySelector('[role="menu"]')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await until(() => !menuOpen(), 'the menu closed')
      return item
    },
    lastAgent: () => agents.at(-1)?.id,
    lastForeground: () => foregrounds.at(-1),
    done: () => {
      dispose()
      container.remove()
    },
  }
}

test("an agent only the foreground names shows on the toolbar's button, as on the header", async () => {
  const pane = mount()
  await pane.ready()
  // The shell reports its prompt but swallows the command's start: only Core names Kiro.
  pane.output(event('S', 'zsh;adea') + event('P', '/repo') + event('A', ''))
  await until(() => pane.buttonAgent() === undefined && pane.lastAgent() === undefined, 'a shell')
  pane.output(event('F', 'kiro-cli-chat'))
  await until(() => pane.buttonAgent() === 'kiro', 'the Kiro button')
  // The session tab (what the toolbar reports) and the header (the foreground) agree.
  expect(pane.lastAgent()).toBe('kiro')
  expect(pane.lastForeground()).toBe('kiro-cli-chat')
  pane.output(event('F', ''))
  await until(() => pane.buttonAgent() === undefined, 'the terminal icon again')
  expect(pane.lastAgent()).toBeUndefined()
  expect(pane.lastForeground()).toBeUndefined()
  pane.done()
})

test("a command's end drops the foreground it ran with before Core's next report", async () => {
  const pane = mount()
  await pane.ready()
  pane.output(event('S', 'zsh;adea') + event('P', '/repo') + event('A', '') + event('C', 'dv'))
  pane.output(event('F', 'devin'))
  await until(() => pane.buttonAgent() === 'devin', 'the Devin button')
  pane.output(event('D', '0') + event('A', ''))
  await until(() => pane.buttonAgent() === undefined, 'the terminal icon')
  expect(pane.lastAgent()).toBeUndefined()
  expect(pane.lastForeground()).toBeUndefined()
  // Core names it again (a new run): it shows again.
  pane.output(event('C', 'dv'))
  await until(() => pane.buttonAgent() === 'devin', 'the Devin button again')
  expect(pane.lastForeground()).toBe('devin')
  pane.done()
})

// Dec 18 device re-run on Arch (omarchy), after !1819: a Claude Code session's pane header and tab
// still read "Terminal". The shell's hooks swallowed the harness's "command started" mark, so its
// block stayed at the prompt the host typed it at, and Core's foreground named no agent (not
// Claude Code's versioned file, which !1819 handles, and `node` for Pi). The session was launched
// as that harness and its run is live in the terminal: the pane names it until the shell draws its
// next prompt, which it does only once the harness quit.
test("the host's harness is named at the prompt it was typed at, whatever Core puts in front", async () => {
  const claudeCode: CliAgent = { id: 'claude-code', name: 'Claude Code' }
  const pane = mount(claudeCode)
  await pane.ready()
  pane.output(event('S', 'bash;adea') + event('P', '/repo') + event('A', ''))
  await until(() => pane.lastAgent() === 'claude-code', 'the harness named with no foreground')
  pane.output(event('F', 'node'))
  await settle()
  expect(pane.lastAgent()).toBe('claude-code')
  // The harness quit: the shell's next prompt, and nothing in front.
  pane.output(event('F', '') + event('A', ''))
  await until(() => pane.lastAgent() === undefined, 'a shell again')
  pane.done()
})

// adea#450 device run on Arch: just after Antigravity's first launch the toolbar named it, but its
// menu had no End. A start mark that never arrives does that: the block stays at its prompt, and End
// was offered only for a block that ran or a harness the host launched.
test('an agent the shell never reported starting can still be ended from the menu', async () => {
  const pane = mount()
  await pane.ready()
  pane.output(event('S', 'bash;adea') + event('P', '/repo') + event('A', ''))
  await until(() => pane.lastAgent() === undefined, 'a shell')
  await settle()
  expect(await pane.menuItem('End Antigravity')).toBeNull()
  pane.output(event('F', 'agy'))
  await until(() => pane.buttonAgent() === 'antigravity', 'the Antigravity button')
  expect(await pane.menuItem('End Antigravity')).not.toBeNull()
  // Back at the shell, there is nothing to end.
  pane.output(event('F', ''))
  await until(() => pane.buttonAgent() === undefined, 'the terminal icon again')
  expect(await pane.menuItem('End Antigravity')).toBeNull()
  pane.done()
})
