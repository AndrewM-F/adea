// The terminal pane without a pointer: getting out of it, finding text, stepping between command
// blocks and using their actions, and what a screen reader is told. The DOM is registered before
// the components load because Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DevStreamFrame } from '@adea-ai/types/dev-runtime'

import type { TerminalStreamHandlers, TerminalStreamSocket } from '../src/terminal/transport'

GlobalRegistrator.register()
if (!('fonts' in document))
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: { check: () => true, load: async () => [] },
  })

const { render } = await import('@solidjs/web')
const { TerminalPane } = await import('../src/terminal/terminal-pane')
const { setShortcutPlatform } = await import('../src/shortcuts')
const { setTerminalAppearance, setTerminalView, updateToolbarPreferences } =
  await import('../src/terminal/toolbar-preferences')
const { pause, until } = await import('./until')

let cleanup: (() => void) | undefined
beforeEach(() => {
  setShortcutPlatform('linux')
  jest.useFakeTimers()
})
afterEach(() => {
  cleanup?.()
  cleanup = undefined
  updateToolbarPreferences((saved) =>
    setTerminalAppearance(setTerminalView(saved, 'adea'), { screenReader: false })
  )
  setShortcutPlatform(undefined)
  jest.useRealTimers()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = (ms = 30) => pause(ms)
const event = (kind: string, payload: string) => `\x1b]6974;${kind};${payload}\x07`

function press(target: Element, key: string, modifiers: KeyboardEventInit = {}) {
  target.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers })
  )
}
const CTRL_SHIFT = { ctrlKey: true, shiftKey: true }

async function openPane() {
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
  const after = document.createElement('button')
  after.textContent = 'After the pane'
  document.body.append(container, after)
  const dispose = render(
    () => <TerminalPane connect={connect} fromSequence="0" heartbeatMode="server_only" />,
    container
  )
  cleanup = () => {
    dispose()
    container.remove()
    after.remove()
  }
  await until(() => handlers !== undefined, 'the stream')
  await settle()
  const output = async (text: string) => {
    handlers!.onFrame({
      type: 'data',
      sequence: String(sequence++),
      bytes: new TextEncoder().encode(text),
    } as DevStreamFrame)
    await settle()
  }
  const find = <T extends HTMLElement = HTMLElement>(selector: string) =>
    container.querySelector<T>(selector)!
  return { container, after, output, find }
}

/** Two finished commands, then the prompt. */
const session =
  event('S', 'zsh;adea') +
  event('A', '') +
  event('C', 'ls -la') +
  'one\r\n' +
  event('D', '0') +
  event('A', '') +
  event('C', 'false') +
  'two\r\n' +
  event('D', '1') +
  event('A', '')

const describedBy = (container: Element, element: Element) =>
  (element.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => container.querySelector(`[id="${id}"]`)?.textContent)
    .join(' ')

test('a burst of output keeps the block header in step once the prompt scrolls away', async () => {
  updateToolbarPreferences((saved) => setTerminalView(saved, 'adea'))
  const { container, output } = await openPane()
  await output(event('S', 'zsh;adea') + event('A', '') + event('C', 'seq 1 120'))
  await output(Array.from({ length: 120 }, (_, index) => `${index + 1}\r\n`).join(''))
  await settle(120)
  const sticky = container.querySelector('[data-terminal-sticky-header]')
  expect(sticky?.textContent).toContain('seq 1 120')
})

test('the leave shortcut takes focus out of a running program, then out of the pane', async () => {
  const { container, after, output, find } = await openPane()
  await output(event('S', 'zsh;adea') + event('A', '') + event('C', 'sleep 60'))
  const grid = find<HTMLTextAreaElement>('.xterm-helper-textarea')
  grid.focus()
  expect(describedBy(container, grid)).toContain('Press Ctrl+Shift+M to leave the terminal.')

  press(grid, 'M', { ...CTRL_SHIFT, code: 'KeyM', keyCode: 77 })
  const toolbar = find('[data-terminal-agent-toolbar="bottom"]')
  expect(toolbar.contains(document.activeElement)).toBe(true)

  press(document.activeElement!, 'M', { ...CTRL_SHIFT, code: 'KeyM' })
  expect(document.activeElement === after).toBe(true)
})

test('Shell view has no toolbar: leaving goes to what follows the pane', async () => {
  updateToolbarPreferences((saved) => setTerminalView(saved, 'shell'))
  const { after, find } = await openPane()
  const grid = find<HTMLTextAreaElement>('.xterm-helper-textarea')
  grid.focus()
  press(grid, 'M', { ...CTRL_SHIFT, code: 'KeyM', keyCode: 77 })
  expect(document.activeElement === after).toBe(true)
})

test('at the prompt the grid is no Tab stop, so Shift+Tab is not sent back to the input', async () => {
  const { output, find } = await openPane()
  await output(session)
  const grid = find<HTMLTextAreaElement>('.xterm-helper-textarea')
  expect(grid.tabIndex).toBe(-1)
  await output(event('C', 'sleep 60'))
  expect(grid.tabIndex).toBe(0)
  expect(find('[aria-label="Command input"]').tabIndex).toBe(-1)
})

test('Find takes the keys as it opens, and Escape closes it from any of its controls', async () => {
  const { output, find } = await openPane()
  await output(session)
  const input = find('[aria-label="Command input"]')
  input.focus()
  press(input, 'F', { ...CTRL_SHIFT, code: 'KeyF' })
  await settle()
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Search terminal')

  const matchCase = find('[aria-label="Match case (Aa)"]')
  matchCase.focus()
  press(matchCase, 'Escape')
  await settle()
  expect(find('[role="search"]')).toBeNull()
  expect(document.activeElement === find('[aria-label="Command input"]')).toBe(true)
})

test('block keys work from the command input, say the block and show its actions', async () => {
  const { container, output, find } = await openPane()
  await output(session)
  const input = find<HTMLTextAreaElement>('[aria-label="Command input"]')
  input.focus()
  press(input, 'ArrowUp', CTRL_SHIFT)
  await settle()
  expect(find('[data-terminal-block-actions] [role="toolbar"]').getAttribute('aria-label')).toBe(
    'Block: false'
  )
  const said = () =>
    [...container.querySelectorAll('[aria-live="polite"]')].map((node) => node.textContent).join()
  expect(said()).toContain('false, Exit 1')
  press(input, 'ArrowUp', CTRL_SHIFT)
  await settle()
  expect(said()).toContain('ls -la, Done')

  // The keys reach the block's actions, and Escape gives the selection up without losing focus.
  const reuse = find('[aria-label="Put command in the input"]')
  reuse.focus()
  press(reuse, 'Escape')
  await settle()
  expect(find('[data-terminal-block-actions]')).toBeNull()
  expect(document.activeElement === input).toBe(true)
})

test('the lit completion is announced while the input keeps the focus', async () => {
  const { container, output, find } = await openPane()
  await output(session)
  const input = find<HTMLTextAreaElement>('[aria-label="Command input"]')
  expect(input.hasAttribute('aria-controls')).toBe(false)
  const live = () => find('.dev-terminal-sr[aria-live="polite"]').textContent ?? ''
  expect(live()).toBe('')
  input.focus()
  input.value = 'git '
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  press(input, 'Tab')
  await settle()
  const list = find('[aria-label="Completions"]')
  expect(input.getAttribute('aria-controls')).toBe(list.id)
  const lit = () => container.querySelector('[data-active="true"] code')?.textContent ?? 'none'
  expect(live()).toStartWith(`${lit()}, 1 of `)
  const first = lit()
  press(input, 'ArrowDown')
  await settle()
  expect(lit()).not.toBe(first)
  expect(live()).toStartWith(`${lit()}, 2 of `)
  expect(document.activeElement).toBe(input)
  press(input, 'Escape')
  await settle()
  expect(live()).toBe('')
})

test('the Screen reader setting puts the output in the accessibility tree', async () => {
  const { container, find } = await openPane()
  const grid = find('.xterm-helper-textarea')
  expect(find('.xterm-accessibility')).toBeNull()
  expect(describedBy(container, grid)).toContain('turn on Screen reader')
  updateToolbarPreferences((saved) => setTerminalAppearance(saved, { screenReader: true }))
  await settle()
  expect(find('.xterm-accessibility [role="list"]')).not.toBeNull()
  expect(describedBy(container, grid)).not.toContain('turn on Screen reader')
})
