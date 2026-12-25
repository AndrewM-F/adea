// ADEA view's command input is the only input at an idle prompt: the grid's blank prompt line is
// the shell's own (PS1) line editor, which only Shell view uses. A click on the output hands focus
// to the command input; while a command runs the grid keeps it, so the program reads the keys. A
// pane that attaches after the shell's first prompt gets its folder, branch and shell from the
// host's replayed state, so the chips show before any command runs. The DOM is registered before
// the components load because Solid's browser build decides what it is when it is imported.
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
    () => container.querySelector('[data-chip="branch"]') !== null,
    'the branch chip from the replayed state'
  )
  expect(container.querySelector('[data-chip="cwd"]')?.textContent).toContain('repo')
  expect(container.querySelector('[data-chip="branch"]')?.textContent).toContain('main')
  expect(shells.at(-1)).toBe('zsh')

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
