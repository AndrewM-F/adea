// ADEA view's command input is the only input at an idle prompt: the grid's blank prompt line is
// the shell's own (PS1) line editor, which only Shell view uses. A click on the output hands focus
// to the command input; while a command runs the grid keeps it, so the program reads the keys. A
// pane that attaches after the shell's first prompt gets its folder, branch and shell from the
// host's replayed state, so the chips show before any command runs. The DOM is registered before
// the components load because Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, beforeEach, expect, jest, spyOn, test } from 'bun:test'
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
const { TerminalPane } = await import('../src/terminal/terminal-pane')
const { setTerminalView, updateToolbarPreferences } =
  await import('../src/terminal/toolbar-preferences')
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

/** Names what has focus, so a failure reads as words rather than a DOM dump. */
const focused = (grid: Element) => {
  const active = document.activeElement
  if (active === grid) return 'grid'
  return active?.getAttribute('aria-label') ?? active?.tagName ?? 'nothing'
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return
    await settle(10)
  }
  throw new Error(`timed out waiting for ${what}`)
}

test('ADEA view: clicks on the output focus the command input, a running command keeps the grid', async () => {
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
  const output = (text: string) =>
    handlers!.onFrame({
      type: 'data',
      sequence: String(sequence++),
      bytes: encoder.encode(text),
    } as DevStreamFrame)
  const shells: (string | undefined)[] = []
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <TerminalPane
        connect={connect}
        fromSequence="0"
        heartbeatMode="server_only"
        branch="worktree-branch"
        onShell={(shell) => shells.push(shell)}
      />
    ),
    container
  )
  await until(() => handlers !== undefined, 'the stream')
  await settle()
  // The host's replayed state for a shell already at its prompt: no prompt mark comes with it.
  output(event('S', 'zsh;adea') + event('P', '/Users/me/repo') + event('G', 'main'))
  await until(
    () => container.querySelector('[data-chip="branch"]')?.textContent?.includes('main') === true,
    'the branch chip from the replayed state'
  )
  expect(container.querySelector('[data-chip="cwd"]')?.textContent).toContain('repo')
  expect(container.querySelector('[data-chip="branch"]')?.textContent).toContain('main')
  expect(shells.at(-1)).toBe('zsh')
  // `cd /tmp`: the shell says there is no branch, so the chip goes; it does not fall back to the
  // branch of the worktree the terminal opened in.
  output(event('P', '/tmp') + event('G', ''))
  await until(
    () => container.querySelector('[data-chip="branch"]') === null,
    'the branch chip to go'
  )
  output(event('P', '/Users/me/repo') + event('G', 'main'))
  await settle()

  const input = container.querySelector<HTMLTextAreaElement>('[aria-label="Command input"]')!
  const grid = container.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')!
  const surface = container.querySelector<HTMLElement>('[data-terminal-surface]')!
  expect(input).not.toBeNull()
  expect(grid).not.toBeNull()

  // A click on the output region focuses the command input, not the grid's hidden line.
  grid.focus()
  surface.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
  surface.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
  await settle()
  expect(document.activeElement).toBe(input)

  // A command runs: the grid keeps focus so the program reads the keys.
  output(event('A', '') + event('C', 'claude'))
  await settle()
  grid.focus()
  surface.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
  surface.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
  await settle()
  expect(document.activeElement).toBe(grid)
  dispose()
  container.remove()
})

test('ADEA view: a terminal running a program has no command input, so the program keeps the keys', async () => {
  // An agent the host started as this terminal's program (no shell), such as a harness launched
  // from a session whose installation Adea does not name: nothing reports a prompt, so the pane
  // cannot know when typing belongs to it. A program's own question — mise asking whether to trust
  // a config, a password, a TUI — must reach the program, so the grid keeps the keys throughout.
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
  const output = (text: string) =>
    handlers!.onFrame({
      type: 'data',
      sequence: String(sequence++),
      bytes: encoder.encode(text),
    } as DevStreamFrame)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(
    () => <TerminalPane connect={connect} fromSequence="0" heartbeatMode="server_only" />,
    container
  )
  await until(() => handlers !== undefined, 'the stream')
  await settle()
  const grid = container.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')!
  expect(grid).not.toBeNull()

  // The program asks a question on the normal screen (no wrapper events at all).
  output('? config files in /repo are not trusted. Trust them? (y/N) ')
  await settle()
  expect(container.querySelector('[aria-label="Command input"]')).toBeNull()
  expect(focused(grid)).toBe('grid')

  // A click on the output keeps them there: there is no input to hand them to.
  const surface = container.querySelector<HTMLElement>('[data-terminal-surface]')!
  surface.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
  surface.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
  await settle()
  expect(focused(grid)).toBe('grid')
  dispose()
  container.remove()
})

test('ADEA view: a full-screen program takes the keys from the command input', async () => {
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
  const output = (text: string) =>
    handlers!.onFrame({
      type: 'data',
      sequence: String(sequence++),
      bytes: encoder.encode(text),
    } as DevStreamFrame)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(
    () => <TerminalPane connect={connect} fromSequence="0" heartbeatMode="server_only" />,
    container
  )
  await until(() => handlers !== undefined, 'the stream')
  await settle()
  const grid = container.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')!
  // A wrapped shell at its prompt: the input has the keys.
  output(event('S', 'zsh;adea') + event('A', ''))
  await until(
    () => document.activeElement?.getAttribute('aria-label') === 'Command input',
    'the command input to take the keys'
  )
  const input = container.querySelector<HTMLTextAreaElement>('[aria-label="Command input"]')!
  expect(input).not.toBeNull()

  // The command it starts is a full-screen program: the input goes, and the grid takes the keys
  // rather than losing them to the body.
  const pane = container.querySelector<HTMLElement>('.dev-terminal-pane')!
  output(event('C', 'vim') + '\x1b[?1049h')
  await until(() => pane.dataset.altScreen === 'true', 'the alternate screen')
  await settle()
  expect(container.querySelector('[aria-label="Command input"]')).toBeNull()
  expect(focused(grid)).toBe('grid')
  dispose()
  container.remove()
})

test('ADEA view: the host harness running in the wrapper shell keeps the grid focused', async () => {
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
  const output = (text: string) =>
    handlers!.onFrame({
      type: 'data',
      sequence: String(sequence++),
      bytes: encoder.encode(text),
    } as DevStreamFrame)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <TerminalPane
        connect={connect}
        fromSequence="0"
        heartbeatMode="server_only"
        agentProgram={{ id: 'claude', name: 'Claude Code' }}
      />
    ),
    container
  )
  await until(() => handlers !== undefined, 'the stream')
  await settle()
  const grid = container.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')!
  const surface = container.querySelector<HTMLElement>('[data-terminal-surface]')!
  // The wrapper shell reaches its first prompt, then the host types the harness at it: once the
  // harness runs as the shell's block, the grid has the keys and keeps them.
  output(event('S', 'zsh;adea') + event('A', ''))
  await settle()
  output(event('C', 'claude'))
  await settle()
  expect(focused(grid)).toBe('grid')
  surface.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
  surface.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
  await settle()
  expect(focused(grid)).toBe('grid')
  // Focus that lands on the grid while the harness runs stays there.
  grid.focus()
  await settle()
  expect(focused(grid)).toBe('grid')
  dispose()
  container.remove()
})

// Live Dev View 2026-12-04: a click (and a held mouse button) in the output of a shell at its
// prompt gave the grid focus until the button came up, so its cursor showed and blinked beside
// the command input. Focus a press gives the grid goes back to the input in the same task.
test('ADEA view: a press in the output never leaves the grid focused at the prompt', async () => {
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
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(
    () => <TerminalPane connect={connect} fromSequence="0" heartbeatMode="server_only" />,
    container
  )
  await until(() => handlers !== undefined, 'the stream')
  await settle()
  handlers!.onFrame({
    type: 'data',
    sequence: '0',
    bytes: encoder.encode(event('S', 'zsh;adea') + event('A', '')),
  } as DevStreamFrame)
  await until(
    () => document.activeElement?.getAttribute('aria-label') === 'Command input',
    'the command input to take the keys'
  )
  const grid = container.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')!
  const surface = container.querySelector<HTMLElement>('[data-terminal-surface]')!
  // The button goes down and xterm focuses its textarea, as it does on mousedown.
  surface.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
  grid.focus()
  // Still held: the input has focus already, not after the button comes up.
  expect(focused(grid)).toBe('Command input')
  surface.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
  await settle()
  expect(focused(grid)).toBe('Command input')
  dispose()
  container.remove()
})

test('ADEA view: password prompt masks input, toggles visibility, submits to PTY, and skips history', async () => {
  let handlers: TerminalStreamHandlers | undefined
  const sent: string[] = []
  const decoder = new TextDecoder()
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
    return {
      bufferedAmount: 0,
      open: true,
      send: (frame) => {
        if (frame.type === 'input') sent.push(decoder.decode(frame.bytes))
      },
      close: () => undefined,
    }
  }
  let sequence = 0
  const output = (text: string) =>
    handlers!.onFrame({
      type: 'data',
      sequence: String(sequence++),
      bytes: encoder.encode(text),
    } as DevStreamFrame)
  const recordedCommands: string[] = []
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <TerminalPane
        connect={connect}
        fromSequence="0"
        heartbeatMode="server_only"
        onCommand={(command) => recordedCommands.push(command)}
      />
    ),
    container
  )
  await until(() => handlers !== undefined, 'the stream')
  await settle()

  // Start a running ssh command that prompts for a password.
  output(
    event('S', 'zsh;adea') + event('A', '') + event('C', 'ssh dev@prod') + "dev@prod's password: "
  )
  await until(
    () => container.querySelector<HTMLInputElement>('[aria-label="Password input"]') !== null,
    'the masked password input'
  )

  const passwordInput = container.querySelector<HTMLInputElement>('[aria-label="Password input"]')!
  const toggleButton = container.querySelector<HTMLButtonElement>('[aria-label="Show password"]')!
  expect(passwordInput.type).toBe('password')
  expect(passwordInput.placeholder).toBe("dev@prod's password")
  expect(toggleButton).not.toBeNull()
  expect(toggleButton.getAttribute('aria-pressed')).toBe('false')

  // Type into the password input and toggle visibility on/off.
  passwordInput.value = 's3cr3t!'
  passwordInput.dispatchEvent(new Event('input', { bubbles: true }))
  await settle(10)

  toggleButton.click()
  await settle(10)
  expect(passwordInput.type).toBe('text')
  expect(toggleButton.getAttribute('aria-label')).toBe('Hide password')
  expect(toggleButton.getAttribute('aria-pressed')).toBe('true')

  toggleButton.click()
  await settle(10)
  expect(passwordInput.type).toBe('password')
  expect(toggleButton.getAttribute('aria-label')).toBe('Show password')

  // Submit sends the password + carriage return directly to the PTY and never records history.
  passwordInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await until(
    () => container.querySelector('[aria-label="Password input"]') === null,
    'password input to clear after submit'
  )
  expect(sent).toEqual(['s3cr3t!\r'])
  expect(recordedCommands).not.toContain('s3cr3t!')

  // A retry prompt on a new line re-opens the masked password input.
  output("\r\nPermission denied, please try again.\r\ndev@prod's password: ")
  await until(
    () => container.querySelector<HTMLInputElement>('[aria-label="Password input"]') !== null,
    'the retry password input'
  )
  const retryInput = container.querySelector<HTMLInputElement>('[aria-label="Password input"]')!
  expect(retryInput.type).toBe('password')
  expect(retryInput.value).toBe('')

  // Ctrl+C interrupts the password prompt and sends ETX to the terminal.
  retryInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }))
  await until(
    () => container.querySelector('[aria-label="Password input"]') === null,
    'password input to clear after Ctrl+C'
  )
  expect(sent).toEqual(['s3cr3t!\r', '\x03'])

  dispose()
  container.remove()
})

test('a pane that opens behind an open dialog leaves the focus in the dialog', async () => {
  // The first project's terminal opens under the GitButler offer: what is typed there must not run
  // in the shell behind it.
  const dialog = document.createElement('div')
  dialog.setAttribute('role', 'alertdialog')
  const button = document.createElement('button')
  button.setAttribute('aria-label', 'Install GitButler')
  dialog.append(button)
  document.body.append(dialog)
  button.focus()
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <TerminalPane
        connect={(next) => {
          queueMicrotask(() =>
            next.onFrame({
              type: 'opened',
              protocol: 'terminal-bytes-v1',
              generation: 1,
              nextSequence: '0',
            } as DevStreamFrame)
          )
          return { bufferedAmount: 0, open: true, send: () => undefined, close: () => undefined }
        }}
        fromSequence="0"
        heartbeatMode="server_only"
      />
    ),
    container
  )
  await until(() => container.querySelector('.xterm-helper-textarea') !== null, 'the grid')
  await settle()
  expect(focused(container.querySelector('.xterm-helper-textarea')!)).toBe('Install GitButler')
  dispose()
  container.remove()
  dialog.remove()
})

/** A pane at a wrapped shell's first prompt, with what it sent and the keys to drive its input. */
async function openAtPrompt(
  props: Partial<Parameters<typeof TerminalPane>[0]> = {},
  /** What the shell reported so far; its first prompt is missing when it drew before the attach. */
  reported = event('S', 'zsh;adea') + event('A', '')
) {
  let handlers: TerminalStreamHandlers | undefined
  let sequence = 0
  const sent: string[] = []
  const connect = (next: TerminalStreamHandlers): TerminalStreamSocket => {
    handlers = next
    sequence = 0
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
        if (frame.type === 'input') sent.push(new TextDecoder().decode(frame.bytes))
      },
      close: () => undefined,
    }
  }
  const output = async (text: string) => {
    handlers!.onFrame({
      type: 'data',
      sequence: String(sequence++),
      bytes: encoder.encode(text),
    } as DevStreamFrame)
    await settle(60)
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <TerminalPane connect={connect} fromSequence="0" heartbeatMode="server_only" {...props} />
    ),
    container
  )
  await until(() => handlers !== undefined, 'the stream')
  await settle()
  await output(reported)
  const input = () => container.querySelector<HTMLTextAreaElement>('[aria-label="Command input"]')!
  const key = async (name: string) => {
    input().dispatchEvent(
      new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })
    )
    await settle(20)
  }
  const type = async (text: string) => {
    input().value = text
    input().dispatchEvent(new InputEvent('input', { bubbles: true }))
    await settle(20)
  }
  await until(() => input() !== null, 'the command input')
  return {
    sent,
    output,
    /** The stream drops and the host asks for a fresh start from the current screen. */
    reconnect: async () => {
      handlers!.onFrame({ type: 'resync', checkpointSequence: '0' } as DevStreamFrame)
      await settle(60)
    },
    container,
    input,
    key,
    type,
    close: () => {
      dispose()
      container.remove()
    },
  }
}

// Bug hunt 2026-12-25: with a prompt that takes a moment to draw, `echo two` then `echo three` ran
// only the last one.
test('ADEA view: every command sent before the next prompt runs, in order', async () => {
  const pane = await openAtPrompt()
  await pane.output(event('C', 'sleep 1') + event('D', '0'))
  pane.sent.length = 0
  for (const command of ['echo two', 'echo three']) {
    await pane.type(command)
    await pane.key('Enter')
  }
  expect(pane.sent).toEqual([])
  await pane.output(event('A', ''))
  expect(pane.sent).toEqual(['echo two\r'])
  await pane.output(event('C', 'echo two') + event('D', '0') + event('A', ''))
  expect(pane.sent).toEqual(['echo two\r', 'echo three\r'])
  pane.close()
})

test('ADEA view: bash gets paste marks only once it asked for them', async () => {
  const pane = await openAtPrompt({}, event('S', 'bash;adea') + event('A', ''))
  await pane.type('one\ntwo')
  await pane.key('Enter')
  expect(pane.sent).toEqual(['one\ntwo\r'])
  await pane.output(event('C', 'one') + event('D', '0') + event('A', '') + '\x1b[?2004h')
  await pane.type('one\ntwo')
  await pane.key('Enter')
  expect(pane.sent.at(-1)).toBe('\x1b[200~one\ntwo\x1b[201~\r')
  // Sent before the next prompt, while bash has them off for the command that just ran.
  await pane.output(event('C', 'one') + '\x1b[?2004l' + event('D', '0'))
  await pane.type('three\nfour')
  await pane.key('Enter')
  await pane.output(event('A', ''))
  expect(pane.sent.at(-1)).toBe('\x1b[200~three\nfour\x1b[201~\r')
  pane.close()
})

test('ADEA view: Tab writes a path with a space as one word', async () => {
  const asked: string[] = []
  const pane = await openAtPrompt({
    completePath: async (prefix) => {
      asked.push(prefix)
      return [{ value: 'my notes.txt', directory: false }]
    },
  })
  await pane.type('rm my\\ n')
  await pane.key('Tab')
  expect(asked.at(-1)).toBe('my n')
  expect(pane.input().value).toBe('rm my\\ notes.txt ')
  pane.close()
})

// The wrapper reports one line: zsh with the newlines as spaces, bash the first command only.
for (const [shell, reported] of [
  ['zsh', 'echo one echo two'],
  ['bash', 'echo one'],
] as const)
  test(`ADEA view: Up brings back a multi-line command whole (${shell})`, async () => {
    const pane = await openAtPrompt({}, event('S', `${shell};adea`) + event('A', ''))
    await pane.type('echo one\necho two')
    await pane.key('Enter')
    await pane.output(event('C', reported) + event('D', '0') + event('A', ''))
    await pane.key('ArrowUp')
    expect(pane.input().value).toBe('echo one\necho two')
    pane.close()
  })

test('ADEA view: attaching to a running command does not make it the newest in history', async () => {
  const ran: string[] = []
  const pane = await openAtPrompt(
    { onCommand: (command) => ran.push(command) },
    event('S', 'zsh;adea') + event('A', '') + event('C', 'bun dev')
  )
  expect(ran).toEqual([])
  await pane.output(event('D', '0') + event('A', '') + event('C', 'ls'))
  expect(ran).toEqual(['ls'])
  pane.close()
})

// Ctrl+C twice on a dev server: the second one lands while zsh or fish still draws its prompt, and
// that prompt is never reported. The next command waited for it forever and then had no block.
test('ADEA view: a command runs and is framed after a prompt the shell never reported', async () => {
  const pane = await openAtPrompt()
  await pane.output(event('C', 'bun dev') + '^C\r\n' + event('D', '130') + '^C\r\n')
  await pane.type('echo two')
  await pane.key('Enter')
  expect(pane.sent).toEqual([])
  await settle(2_000)
  expect(pane.sent).toEqual(['echo two\r'])
  await pane.output('echo two\r\n' + event('C', 'echo two'))
  expect(pane.input().placeholder).toContain('Running echo two')
  pane.close()
})

test('ADEA view: Down past the newest history entry brings back what was typed', async () => {
  const pane = await openAtPrompt({ commandHistory: ['echo older'] })
  await pane.type('half typed')
  await pane.key('ArrowUp')
  expect(pane.input().value).toBe('echo older')
  await pane.key('ArrowDown')
  expect(pane.input().value).toBe('half typed')
  pane.close()
})

// A large paste was added at the end of the input, whatever was selected or wherever the caret was.
test('ADEA view: the input takes a large paste itself, at the caret', async () => {
  const pane = await openAtPrompt()
  await pane.type('kept')
  const clipboardData = new DataTransfer()
  clipboardData.setData('text/plain', 'y'.repeat(10_001))
  const paste = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })
  pane.input().dispatchEvent(paste)
  await settle()
  expect(paste.defaultPrevented).toBe(false)
  expect(pane.input().value).toBe('kept')
  pane.close()
})

test('attached files reach a program as plain text unless it asked for paste marks', async () => {
  const pane = await openAtPrompt({ agentTools: { pickFiles: async () => ['/tmp/a b'] } })
  await pane.output(event('C', 'cat'))
  const attach = async () => {
    pane.sent.length = 0
    pane.container.querySelector<HTMLButtonElement>('[aria-label="Attach files"]')!.click()
    await settle(60)
  }
  await attach()
  expect(pane.sent).toEqual(["'/tmp/a b' "])
  // The program has the keys again, not the button: Enter there would open the chooser once more.
  expect(focused(pane.container.querySelector('.xterm-helper-textarea')!)).toBe('grid')
  await pane.output('\x1b[?2004h')
  await attach()
  expect(pane.sent).toEqual(["\x1b[200~'/tmp/a b' \x1b[201~"])
  pane.close()
})

// Bug hunt 2026-12-25: a selection dragged out of the terminal left it thinking the button was
// still down, so the next program that read keys never got them.
test('ADEA view: a program gets the keys after a drag that ended outside the terminal', async () => {
  const pane = await openAtPrompt()
  const grid = pane.container.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')!
  const surface = pane.container.querySelector<HTMLElement>('[data-terminal-surface]')!
  surface.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
  document.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
  pane.input().focus()
  await pane.output(event('C', 'cat'))
  expect(focused(grid)).toBe('grid')
  pane.close()
})

async function choose(view: 'adea' | 'shell'): Promise<void> {
  updateToolbarPreferences((saved) => setTerminalView(saved, view))
  await settle()
}

// The wrapper clears the prompt when the shell starts, so a terminal switched to Shell (PS1) while
// it was open had neither a prompt nor an input. A Shell one switched to ADEA would have two.
test('an open terminal keeps the view its shell started in when the setting changes', async () => {
  const pane = await openAtPrompt()
  try {
    await choose('shell')
    expect(pane.input()).not.toBeNull()
    await pane.output(event('S', 'zsh;shell') + event('A', ''))
    expect(pane.input()).toBeNull()
    await choose('adea')
    expect(pane.input()).toBeNull()
  } finally {
    await choose('adea')
    pane.close()
  }
})

test('opening search puts the keys in the search box, also when it is already open', async () => {
  const pane = await openAtPrompt()
  const search = async () => {
    pane.input().focus()
    pane.input().dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'F',
        code: 'KeyF',
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
    )
    await settle()
    return document.activeElement?.getAttribute('aria-label')
  }
  expect(await search()).toBe('Search terminal')
  expect(await search()).toBe('Search terminal')
  // A command that ends meanwhile hands the keys to the command input only from the grid.
  await pane.output(event('C', 'make') + event('D', '0') + event('A', ''))
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Search terminal')
  pane.close()
})

test('ADEA view: a password prompt that goes away hands the keys back', async () => {
  const pane = await openAtPrompt()
  await pane.output(event('C', 'read -t 3 -s x') + 'Password: ')
  await until(
    () => document.activeElement?.getAttribute('aria-label') === 'Password input',
    'the masked input to take the keys'
  )
  // It timed out: the script goes on, and still reads keys.
  await pane.output('\r\nPress any key')
  expect(focused(pane.container.querySelector('.xterm-helper-textarea')!)).toBe('grid')
  await pane.output(event('D', '0') + event('A', ''))
  expect(document.activeElement).toBe(pane.input())
  pane.close()
})

// Bug hunt 2026-12-25: a new shell sometimes drew its first prompt before the pane attached. Its
// first command was then not tracked, and a program reading keys (`cat`, `sudo`) never got them.
test('ADEA view: the first command of a shell already at its prompt gets the keys', async () => {
  const pane = await openAtPrompt({}, event('S', 'zsh;adea') + event('P', '/repo'))
  pane.input().focus()
  await pane.output('cat\r\n' + event('C', 'cat'))
  expect(focused(pane.container.querySelector('.xterm-helper-textarea')!)).toBe('grid')
  expect(pane.input().readOnly).toBe(true)
  await pane.output(event('D', '0') + event('A', ''))
  expect(document.activeElement).toBe(pane.input())
  pane.close()
})

// Review 2026-12-25: a command waiting for its prompt outlived a Ctrl+C, and a reconnect replays the
// prompt of the command that still runs, so the waiting line was typed into that program.
test('ADEA view: a command waiting for its prompt is dropped by Ctrl+C and never typed into a program', async () => {
  const pane = await openAtPrompt()
  const waiting = async () => {
    await pane.output(event('A', '') + event('C', 'true') + event('D', '0'))
    pane.sent.length = 0
    for (const command of ['cat', 'echo two']) {
      await pane.type(command)
      await pane.key('Enter')
    }
    await pane.output(event('A', ''))
    expect(pane.sent).toEqual(['cat\r'])
    await pane.output(event('C', 'cat'))
  }
  await waiting()
  await pane.reconnect()
  await pane.output(event('S', 'zsh;adea') + event('A', '') + event('C', 'cat'))
  expect(pane.sent).toEqual(['cat\r'])
  await pane.output(event('D', '0') + event('A', ''))
  expect(pane.sent).toEqual(['cat\r', 'echo two\r'])

  await waiting()
  pane.container
    .querySelector('.xterm-helper-textarea')!
    .dispatchEvent(
      Object.assign(
        new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true }),
        { keyCode: 67 }
      )
    )
  await settle(20)
  expect(pane.sent).toEqual(['cat\r', '\x03'])
  await pane.output(event('D', '130') + event('A', ''))
  expect(pane.sent).toEqual(['cat\r', '\x03'])
  pane.close()
})

// Review 2026-12-25: a reconnect (sleep, a dropped connection) clears the screen and paints it
// again, but the blocks of the old screen stayed at their old rows, so their frames, header and
// copy actions lay over whatever is on those rows now.
test('ADEA view: a reconnect leaves no block of the old screen behind', async () => {
  const pane = await openAtPrompt()
  await pane.output(
    '\r\n' + event('C', 'ls') + 'a\r\nb\r\n' + event('D', '0') + '\r\n' + event('A', '')
  )
  const frames = () =>
    [...pane.container.querySelectorAll<HTMLElement>('.dev-terminal-block-frame')].map(
      (frame) => frame.dataset.state
    )
  expect(frames()).toContain('done')
  await pane.reconnect()
  await pane.output(event('S', 'zsh;adea') + event('A', ''))
  await pane.output('$ ls\r\na\r\nb\r\n\r\n')
  expect(frames()).not.toContain('done')
  pane.close()
})

// Bug hunt 2026-12-25: scrolled up, a person ran a command and saw nothing of it.
test('ADEA view: running a command scrolls down to its output', async () => {
  const { Terminal } = await import('@xterm/xterm')
  // xterm scrolls by the sizes of its DOM, which happy-dom does not have, so only the call is seen.
  const scrolled = spyOn(Terminal.prototype, 'scrollToBottom')
  const pane = await openAtPrompt()
  await pane.type('echo hi')
  expect(scrolled).not.toHaveBeenCalled()
  await pane.key('Enter')
  expect(scrolled).toHaveBeenCalledTimes(1)
  scrolled.mockRestore()
  pane.close()
})
