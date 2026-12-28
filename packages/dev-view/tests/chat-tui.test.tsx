// Chat UI for any agent CLI (Andrew, Dec 4): "It displays any agent TUI in our optimized clean chat
// interface. This needs to work with any harness CLI." A session whose CLI runs in a terminal with
// no structured driver used to show "This session runs in the terminal." with Send disabled. With
// the terminal mounted under the chat, chat types into the CLI and shows its reply as a turn.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { ChatView } = await import('../src/chat/chat-view')
const { transcriptWindow } = await import('../src/chat/model/transcript')
const { registerTuiBridge } = await import('../src/terminal/tui-bridge')
const { handTextToTerminal, resetTuiTurns, tuiTurns } = await import('../src/chat/tui-conversation')
const { keepLaunchText, launchText, queueTuiPrompt } = await import('../src/chat/first-message')

afterAll(() => GlobalRegistrator.unregister())

const event = (seq: number, kind: string, payload: Record<string, unknown> = {}): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: `event-${seq}`,
    runtimeSessionId: 'session-a',
    generation: 2,
    seq: String(seq),
    occurredAt: '2026-12-04T00:00:00Z',
    receivedAt: '2026-12-04T00:00:00Z',
    source: 'host',
    sourceEventId: `source-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind,
    harnessRunId: 'run-a',
    payload: { harnessRunId: 'run-a', ...payload },
  }) as unknown as RuntimeEvent

const terminalLaunch = [
  event(1, 'run.created', { terminalId: 'terminal-a', terminalGeneration: 1 }),
  event(2, 'run.starting', {
    executableLabel: 'aider',
    transport: 'pty_process',
    terminalId: 'terminal-a',
    terminalGeneration: 1,
  }),
  event(3, 'session.starting'),
]
const identity = { runtimeSessionId: 'session-a', generation: 2 }

const conversation = {
  runtimeSessionId: 'session-a',
  scope: { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' },
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  title: 'A conversation',
  status: 'preparing',
  archived: false,
  projection: 'structured',
  generation: 2,
  version: 2,
  activeHarnessRunId: 'run-a',
  draft: '',
  draftBlocks: [],
  events: terminalLaunch,
  retention: { maxEvents: 1_000, complete: true },
}

const model = {
  openTranscript: async () => ({
    state: () => transcriptWindow(terminalLaunch, { ...identity, fromSequence: '1', limit: 1_000 }),
    subscribe: () => () => {},
    deliveredThrough: () => undefined,
    loadOlder: async () => {},
    hasOlder: () => false,
    close: () => {},
  }),
  send: async () => {
    throw new Error('chat must type into the CLI, not send through the runtime')
  },
  cancel: async () => {},
  runState: async () => 'starting' as const,
}

/**
 * A CLI in a terminal: it echoes what is typed and answers on Enter, like a line-mode REPL. With
 * `dropFirst`, it loses the first thing typed, as a CLI that is still starting does. With `menu`,
 * it first asks its own question, which takes keys only and drops typed text until Enter answers.
 */
function fakeCli(
  answer: (line: string) => string,
  options: { dropFirst?: boolean; menu?: boolean } = {}
) {
  const lines = options.menu
    ? ['Trust this folder?', '> 1. Trust and continue', '  2. Back']
    : ['aider v1', '> ']
  let asking = options.menu ?? false
  const listeners = new Set<() => void>()
  const written: string[] = []
  let typed = ''
  let drop = options.dropFirst ?? false
  const draw = () => {
    for (const listener of listeners) listener()
  }
  const bridge = {
    write: (text: string) => {
      written.push(text)
      if (asking) {
        if (text === '\r') {
          asking = false
          lines.splice(0, lines.length, 'aider v1', '> ')
        }
      } else if (text === '\r') {
        lines.push(answer(typed), '> ')
        typed = ''
      } else if (drop) drop = false
      else if (!text.startsWith('\x1b')) {
        typed += text
        lines[lines.length - 1] = `> ${typed}`
      }
      draw()
      return true
    },
    bracketedPaste: () => false,
    screen: () => ({ lines: [...lines], top: 0, alternate: false }),
    onChange: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  return { bridge, written, draw }
}

const wait = (ms: number) => jest.advanceTimersByTimeAsync(ms)

async function until(check: () => boolean, ms = 5_000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timed out')
    await wait(20)
    flush()
  }
}

let cleanup: (() => void)[] = []
// The CLI's quiet, echo and settle waits run on a fake clock the test moves.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  for (const step of cleanup.splice(0)) step()
  resetTuiTurns()
  jest.useRealTimers()
})

function mount() {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ChatView
        conversation={conversation as never}
        model={model as never}
        onJumpToTerminal={() => {}}
      />
    ),
    host
  )
  cleanup.push(() => {
    dispose()
    host.remove()
  })
  return host
}

const announced = (host: HTMLElement) => host.querySelector('p.sr-only[role="status"]')?.textContent

test('chat types into a CLI with no driver and shows its reply as a turn', async () => {
  const cli = fakeCli((line) => `You said: ${line}`)
  cleanup.push(registerTuiBridge('terminal-a', cli.bridge))
  const host = mount()
  await until(() => host.querySelector('[data-chat-tui]') !== null)
  expect(host.textContent).not.toContain('This session runs in the terminal.')

  const textarea = host.querySelector('textarea')!
  expect(textarea.disabled).toBe(false)
  textarea.value = 'hello there'
  textarea.dispatchEvent(new InputEvent('input', { bubbles: true }))
  textarea.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  )

  await until(() => cli.written.includes('\r'))
  expect(cli.written).toEqual(['hello there', '\r'])
  await until(() =>
    (host.querySelector('[data-chat-tui-reply]')?.textContent ?? '').includes('You said')
  )
  const reply = host.querySelector('[data-chat-tui-reply]')!
  expect(reply.textContent).toContain('You said: hello there')
  expect(reply.textContent).not.toContain('aider v1')
  // The screen goes still: the CLI is done with this message.
  await until(() => announced(host) === 'Assistant is responding')
  await until(() => reply.getAttribute('data-state') === 'done', 4_000)
  // The reply grew in a message marked busy, which a screen reader does not read as it changes.
  await until(() => announced(host) === 'Response finished')
})

test('an answered message lets go of the scrollback it was sent on', async () => {
  const cli = fakeCli((line) => `You said: ${line}`)
  cleanup.push(registerTuiBridge('terminal-a', cli.bridge))
  const host = mount()
  await until(() => host.querySelector('[data-chat-tui]') !== null)
  const textarea = host.querySelector('textarea')!
  const done = () => host.querySelectorAll('[data-chat-tui-reply][data-state="done"]').length
  for (const [index, text] of ['first', 'second', 'third'].entries()) {
    textarea.value = text
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true }))
    textarea.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    )
    await until(() => done() === index + 1, 8_000)
  }
  const turns = tuiTurns('session-a:terminal-a')
  expect(turns.map((turn) => turn.reply)).toEqual([
    'You said: first',
    'You said: second',
    'You said: third',
  ])
  // Only the newest turn may still need it.
  expect(turns.map((turn) => turn.before.lines.length > 0)).toEqual([false, false, true])
})

test('the keys under the newest reply go to the CLI', async () => {
  const cli = fakeCli(() => '1. Yes  2. No')
  cleanup.push(registerTuiBridge('terminal-a', cli.bridge))
  const host = mount()
  await until(() => host.querySelector('[data-chat-tui]') !== null)
  const textarea = host.querySelector('textarea')!
  textarea.value = 'delete it'
  textarea.dispatchEvent(new InputEvent('input', { bubbles: true }))
  textarea.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  )
  await until(() => host.querySelector('[data-chat-tui-keys]') !== null)
  host.querySelector<HTMLButtonElement>('[data-chat-tui-keys] button[aria-label="Down"]')!.click()
  host.querySelector<HTMLButtonElement>('[data-chat-tui-keys] button[aria-label="Escape"]')!.click()
  expect(cli.written.slice(-2)).toEqual(['\x1b[B', '\x1b'])
})

test('a first message left by a chat launch is typed in once the CLI has drawn and gone still', async () => {
  const cli = fakeCli((line) => `Answer to ${line}`)
  cleanup.push(registerTuiBridge('terminal-a', cli.bridge))
  queueTuiPrompt('session-a', 'first question')
  const host = mount()
  await until(() => host.querySelector('[data-chat-tui]') !== null)
  cli.draw()
  await until(() => cli.written.includes('\r'), 4_000)
  expect(cli.written).toEqual(['first question', '\r'])
  await until(() => (host.textContent ?? '').includes('Answer to first question'))
})

test('a first message waits until the shell runs the CLI, then is typed', async () => {
  const cli = fakeCli((line) => `Answer to ${line}`)
  let running = false
  cleanup.push(registerTuiBridge('terminal-a', { ...cli.bridge, programRunning: () => running }))
  queueTuiPrompt('session-a', 'first question')
  const host = mount()
  await until(() => host.querySelector('[data-chat-tui]') !== null)
  cli.draw()
  await wait(40_000)
  expect(cli.written).toEqual([])
  running = true
  cli.draw()
  await until(() => cli.written.includes('\r'), 5_000)
  expect(cli.written).toEqual(['first question', '\r'])
})

test('a first message whose CLI never starts is kept as unsent, and nothing is written', async () => {
  const cli = fakeCli((line) => `Answer to ${line}`)
  cleanup.push(registerTuiBridge('terminal-a', { ...cli.bridge, programRunning: () => false }))
  queueTuiPrompt('session-a', 'first question')
  const host = mount()
  await until(() => host.querySelector('[data-chat-tui]') !== null)
  cli.draw()
  await until(() => host.querySelector('[data-chat-tui-unsent]') !== null, 100_000)
  expect(host.textContent).toContain('first question')
  // Sending it again still waits for the CLI.
  const again = host.querySelector<HTMLButtonElement>('button[aria-label="Send again"]')!
  again.click()
  await wait(5_000)
  expect(cli.written).toEqual([])
  expect(host.querySelector('[data-chat-tui-unsent]')).not.toBeNull()
})

test('a message a starting CLI dropped is typed again before Enter', async () => {
  const cli = fakeCli((line) => `Got ${line}`, { dropFirst: true })
  cleanup.push(registerTuiBridge('terminal-a', cli.bridge))
  const host = mount()
  await until(() => host.querySelector('[data-chat-tui]') !== null)
  const textarea = host.querySelector('textarea')!
  textarea.value = 'are you there'
  textarea.dispatchEvent(new InputEvent('input', { bubbles: true }))
  textarea.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  )
  await until(() => cli.written.includes('\r'), 4_000)
  expect(cli.written).toEqual(['are you there', 'are you there', '\r'])
  await until(() => (host.textContent ?? '').includes('Got are you there'))
})

test('a message the CLI never showed is not submitted: its own question shows to answer', async () => {
  const cli = fakeCli((line) => `Got ${line}`, { menu: true })
  cleanup.push(registerTuiBridge('terminal-a', cli.bridge))
  const host = mount()
  await until(() => host.querySelector('[data-chat-tui]') !== null)
  const textarea = host.querySelector('textarea')!
  textarea.value = 'hello'
  textarea.dispatchEvent(new InputEvent('input', { bubbles: true }))
  textarea.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  )
  await until(() => host.querySelector('[data-chat-tui-unsent]') !== null, 5_000)
  // Enter would have answered the CLI's menu for the person.
  expect(cli.written).toEqual(['hello', 'hello'])
  const reply = host.querySelector('[data-chat-tui-reply]')!
  expect(reply.textContent).toContain('Trust this folder?')
  // As the screen shows it, so the marker on the option Enter picks stays.
  expect(reply.textContent).toContain('> 1. Trust and continue')
  host.querySelector<HTMLButtonElement>('[data-chat-tui-keys] button[aria-label="Enter"]')!.click()
  await until(() => cli.written.length === 3)
  host.querySelector<HTMLButtonElement>('[data-chat-tui-resend]')!.click()
  await until(() => (host.textContent ?? '').includes('Got hello'), 5_000)
  expect(cli.written.slice(3)).toEqual(['hello', '\r'])
  expect(host.querySelector('[data-chat-tui-unsent]')).toBeNull()
})

test('without its terminal mounted here, chat still points at the terminal', async () => {
  const host = mount()
  await until(() => (host.textContent ?? '').includes('This session runs in the terminal.'))
  expect(host.querySelector('[data-chat-tui]')).toBeNull()
})

/** `fakeCli` with an input that takes a paste as one block, as agent CLIs ask for. */
const pasteCli = (options: { menu?: boolean } = {}) => {
  const cli = fakeCli((line) => `Got ${line}`, options)
  const taken: string[] = []
  const bridge = {
    ...cli.bridge,
    bracketedPaste: () => true,
    write: (text: string) => {
      taken.push(text)
      return cli.bridge.write(text.replace('\x1b[200~', '').replace('\x1b[201~', ''))
    },
  }
  return { ...cli, bridge, taken }
}

test("text still being written goes into the agent's own input, not entered", async () => {
  const cli = pasteCli()
  keepLaunchText('session-a', 'half a thou')
  let typed = 0
  cleanup.push(
    handTextToTerminal({
      runtimeSessionId: 'session-a',
      bridge: cli.bridge,
      onTyped: () => (typed += 1),
    })
  )
  cli.draw()
  await until(() => typed === 1, 5_000)
  expect(cli.taken).toEqual(['\x1b[200~half a thou\x1b[201~'])
  expect(cli.bridge.screen().lines.at(-1)).toBe('> half a thou')
  expect(launchText('session-a')).toBe('')
})

test('unsent text waits out a question the CLI asks first, and is kept until the CLI shows it', async () => {
  const cli = pasteCli({ menu: true })
  keepLaunchText('session-a', 'half a thou')
  cleanup.push(handTextToTerminal({ runtimeSessionId: 'session-a', bridge: cli.bridge }))
  cli.draw()
  await until(() => cli.taken.length === 1, 5_000)
  await wait(5_000)
  expect(launchText('session-a')).toBe('half a thou')
  expect(cli.taken).not.toContain('\r')
  // The person answers the CLI's menu themselves.
  cli.bridge.write('\r')
  await until(() => launchText('session-a') === '', 10_000)
  expect(cli.bridge.screen().lines.at(-1)).toBe('> half a thou')
})

test('unsent text is never typed key by key: a CLI without pastes leaves it for chat', async () => {
  const cli = fakeCli((line) => `Got ${line}`)
  keepLaunchText('session-a', 'yes')
  cleanup.push(handTextToTerminal({ runtimeSessionId: 'session-a', bridge: cli.bridge }))
  cli.draw()
  await wait(30_000)
  expect(cli.written).toEqual([])
  expect(launchText('session-a')).toBe('yes')
})

test('a first message that was sent is typed and entered when the terminal took the pane', async () => {
  const cli = fakeCli((line) => `Got ${line}`)
  queueTuiPrompt('session-a', 'first question')
  cleanup.push(handTextToTerminal({ runtimeSessionId: 'session-a', bridge: cli.bridge }))
  cli.draw()
  await until(() => cli.written.includes('\r'), 5_000)
  expect(cli.written).toEqual(['first question', '\r'])
})
