// Settings › Keyboard shortcuts, driven the way a person uses it: search narrows the list, Change
// listens for the next keys and applies them, a taken chord is refused with its reason, Escape
// cancels, and Reset puts a chord back. The DOM is registered before the components load because
// Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { matchShortcut, resetShortcuts, setShortcutChord, setShortcutPlatform } =
  await import('@adea-ai/dev-view/shortcuts')
// Written against Linux's defaults (Ctrl+Shift for the Dev chords, Alt with the tab numbers).
setShortcutPlatform('linux')
const { KeyboardShortcutsSettings } = await import('../../src/keyboard-shortcuts-settings')

const disposers: Array<() => void> = []
beforeEach(() => resetShortcuts())
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  resetShortcuts()
})
afterAll(async () => {
  setShortcutPlatform(undefined)
  await GlobalRegistrator.unregister()
})

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`the page never showed ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const press = (init: KeyboardEventInit) =>
  window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))

function mount() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(() => <KeyboardShortcutsSettings />, container))
  const button = (name: string) =>
    container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)
  return { container, button }
}

const CHANGE_UNREAD = 'Change the shortcut for Mark the channel unread'
const RESET_UNREAD = 'Reset the shortcut for Mark the channel unread'

describe('Keyboard shortcuts page', () => {
  test('lists every chord, and every row can be changed', () => {
    const { container, button } = mount()
    expect(container.textContent).toContain('Search the workspace')
    expect(container.textContent).toContain('Move the focused pane')
    const rows = container.querySelectorAll('[data-slot="settings-row"]')
    const changes = container.querySelectorAll('button[aria-label^="Change the shortcut for"]')
    expect(rows.length).toBeGreaterThan(20)
    expect(changes.length).toBe(rows.length)
    expect(button('Change the shortcut for Search the workspace')).not.toBeNull()
    expect(button(CHANGE_UNREAD)).not.toBeNull()
  })

  test('a group row takes the new modifiers for all of its chords', async () => {
    const { container, button } = mount()
    button('Change the shortcut for Go to tab')!.click()
    await waitFor(() => container.textContent!.includes('Press the new modifiers'), 'the prompt')
    press({ key: '1', code: 'Digit1', ctrlKey: true, altKey: true })
    await waitFor(() => button('Reset the shortcut for Go to tab') !== null, 'the Reset button')
    expect(
      matchShortcut({ key: '7', code: 'Digit7', ctrlKey: true, altKey: true }, 'dev.tab-7')
    ).toBe(true)
    button('Reset the shortcut for Go to tab')!.click()
    await waitFor(() => button('Reset the shortcut for Go to tab') === null, 'the reset')
    expect(matchShortcut({ key: '7', code: 'Digit7', altKey: true }, 'dev.tab-7')).toBe(true)
  })

  test('an app-wide chord moves too', async () => {
    const { container, button } = mount()
    button('Change the shortcut for Search the workspace')!.click()
    await waitFor(() => container.textContent!.includes('Press the new keys'), 'the prompt')
    press({ key: 'y', ctrlKey: true, shiftKey: true })
    await waitFor(
      () => button('Reset the shortcut for Search the workspace') !== null,
      'the Reset button'
    )
    expect(matchShortcut({ key: 'y', ctrlKey: true, shiftKey: true }, 'app.search')).toBe(true)
  })

  test('Change listens, applies the next chord, and Reset puts it back', async () => {
    const { container, button } = mount()
    button(CHANGE_UNREAD)!.click()
    await waitFor(() => container.textContent!.includes('Press the new keys'), 'the prompt')
    press({ key: 'y', ctrlKey: true })
    await waitFor(() => button(RESET_UNREAD) !== null, 'the Reset button')
    expect(container.textContent).not.toContain('Press the new keys')
    const group = container.querySelector('[aria-label$="Y"]')
    expect(group).not.toBeNull()
    button(RESET_UNREAD)!.click()
    await waitFor(() => button(RESET_UNREAD) === null, 'the chord reset')
  })

  test('a taken chord is refused with its reason and the row keeps listening; Escape cancels', async () => {
    const { container, button } = mount()
    button(CHANGE_UNREAD)!.click()
    await waitFor(() => container.textContent!.includes('Press the new keys'), 'the prompt')
    press({ key: 'k', ctrlKey: true })
    await waitFor(() => container.textContent!.includes('Already used by'), 'the refusal')
    expect(button(RESET_UNREAD)).toBeNull()
    press({ key: 'x' })
    await waitFor(() => container.textContent!.includes('Hold a modifier'), 'the plain-key note')
    press({ key: 'Escape' })
    await waitFor(() => !container.textContent!.includes('Hold a modifier'), 'the cancel')
    expect(button(CHANGE_UNREAD)!.textContent).toBe('Change')
  })

  test('Reset all appears once something changed and clears every change', async () => {
    const { container, button } = mount()
    const resetAll = () =>
      [...container.querySelectorAll('button')].find((b) => b.textContent === 'Reset all')
    expect(resetAll()).toBeUndefined()
    button(CHANGE_UNREAD)!.click()
    await waitFor(() => container.textContent!.includes('Press the new keys'), 'the prompt')
    press({ key: 'y', ctrlKey: true })
    await waitFor(() => resetAll() !== undefined, 'Reset all')
    resetAll()!.click()
    await waitFor(() => button(RESET_UNREAD) === null && resetAll() === undefined, 'the reset')
  })

  test('a shortcut can be turned off, shows Off, and Reset brings it back', async () => {
    const { container, button } = mount()
    button('Turn off the shortcut for Close the focused pane')!.click()
    await waitFor(
      () => button('Reset the shortcut for Close the focused pane') !== null,
      'the Reset button'
    )
    expect(button('Turn off the shortcut for Close the focused pane')).toBeNull()
    expect(container.textContent).toContain('Off')
    expect(matchShortcut({ key: 'W', ctrlKey: true, shiftKey: true }, 'dev.close-pane')).toBe(false)
    button('Reset the shortcut for Close the focused pane')!.click()
    await waitFor(
      () => button('Turn off the shortcut for Close the focused pane') !== null,
      'the reset'
    )
  })

  test('a chord the desktop takes first is named on its row', async () => {
    const { container } = mount()
    setShortcutChord('dev.new-terminal', { meta: true, key: 'enter' })
    await waitFor(() => container.textContent!.includes('Omarchy'), 'the desktop warning')
  })

  test('Tab is not recorded: it stops the listening and moves on as from any control', async () => {
    for (const shiftKey of [false, true]) {
      const { container, button } = mount()
      button(CHANGE_UNREAD)!.click()
      await waitFor(() => container.textContent!.includes('Press the new keys'), 'the prompt')
      const tab = new KeyboardEvent('keydown', {
        key: 'Tab',
        shiftKey,
        bubbles: true,
        cancelable: true,
      })
      window.dispatchEvent(tab)
      expect(tab.defaultPrevented).toBe(false)
      await waitFor(() => !container.textContent!.includes('Press the new keys'), 'the cancel')
      expect(button(RESET_UNREAD)).toBeNull()
    }
  })

  test('focus on another control stops the listening, so its keys are its own', async () => {
    const { container, button } = mount()
    button(CHANGE_UNREAD)!.click()
    await waitFor(() => container.textContent!.includes('Press the new keys'), 'the prompt')
    container.querySelector<HTMLInputElement>('input')!.focus()
    await waitFor(() => !container.textContent!.includes('Press the new keys'), 'the cancel')
  })

  test('what a listening row asks, and why it refused, is announced', async () => {
    const { container, button } = mount()
    const status = () => container.querySelector('[role="status"]')?.textContent ?? ''
    expect(status()).toBe('')
    button(CHANGE_UNREAD)!.click()
    await waitFor(() => status().includes('Press the new keys'), 'the announced prompt')
    press({ key: 'k', ctrlKey: true })
    await waitFor(() => status().includes('Already used by'), 'the announced refusal')
    press({ key: 'Escape' })
    await waitFor(() => status() === '', 'the cancel')
  })

  test('Turn off, Reset and Reset all leave focus on a control that stays', async () => {
    const { container, button } = mount()
    const act = (name: string) => {
      const pressed =
        button(name) ??
        [...container.querySelectorAll('button')].find((b) => b.textContent === name)!
      pressed.focus()
      pressed.click()
      return pressed
    }
    const off = act('Turn off the shortcut for Mark the channel unread')
    await waitFor(() => !off.isConnected, 'the button leaving')
    expect(document.activeElement === button(CHANGE_UNREAD)).toBe(true)
    const reset = act(RESET_UNREAD)
    await waitFor(() => !reset.isConnected, 'the button leaving')
    expect(document.activeElement === button(CHANGE_UNREAD)).toBe(true)
    act('Turn off the shortcut for Mark the channel unread')
    await waitFor(() => button(RESET_UNREAD) !== null, 'the change')
    const all = act('Reset all')
    await waitFor(() => !all.isConnected, 'the button leaving')
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Search shortcuts')
  })
})
