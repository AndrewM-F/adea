// Settings › Keyboard shortcuts, driven the way a person uses it: search narrows the list, Change
// listens for the next keys and applies them, a taken chord is refused with its reason, Escape
// cancels, and Reset puts a chord back. The DOM is registered before the components load because
// Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { forwardMovedAppChords, matchShortcut, setShortcutPlatform, shortcutEntry } =
  await import('@adea-ai/dev-view/shortcuts')
const { resetShortcuts, setShortcutChord } = await import('@adea-ai/dev-view/shortcut-settings')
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

  test('Turn off, Reset and Reset all leave the focus on the page they act on', async () => {
    const { container, button } = mount()
    const change = button(CHANGE_UNREAD)!
    const off = button('Turn off the shortcut for Mark the channel unread')!
    off.focus()
    off.click()
    await waitFor(() => button(RESET_UNREAD) !== null, 'the shortcut off')
    expect(document.activeElement).toBe(change)
    const reset = button(RESET_UNREAD)!
    reset.focus()
    reset.click()
    await waitFor(() => button(RESET_UNREAD) === null, 'the reset')
    expect(document.activeElement).toBe(change)
    setShortcutChord('agent.mark-unread', null)
    const all = () =>
      [...container.querySelectorAll('button')].find((item) => item.textContent === 'Reset all')
    await waitFor(() => all() !== undefined, 'Reset all')
    all()!.focus()
    all()!.click()
    await waitFor(() => all() === undefined, 'everything reset')
    expect(container.contains(document.activeElement)).toBe(true)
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

  test('keys pressed for a new shortcut run nothing, and are the keys that are read', async () => {
    const { container, button } = mount()
    // The Agent view listens on the window before this page opens, and so does the listener that
    // passes a moved Search on at its old keys.
    let marked = 0
    const agentView = (event: KeyboardEvent) => {
      if (matchShortcut(event, 'agent.mark-all-read')) marked += 1
    }
    window.addEventListener('keydown', agentView, true)
    disposers.push(() => window.removeEventListener('keydown', agentView, true))
    disposers.push(forwardMovedAppChords())
    setShortcutChord('app.search', { ctrl: true, shift: true, key: 'y' })

    button(CHANGE_UNREAD)!.click()
    await waitFor(() => container.textContent!.includes('Press the new keys'), 'the prompt')
    press({ key: 'a', ctrlKey: true, shiftKey: true })
    await waitFor(() => container.textContent!.includes('Mark everything as read”'), 'the refusal')
    press({ key: 'y', ctrlKey: true, shiftKey: true })
    await waitFor(() => container.textContent!.includes('Search the workspace”'), 'the refusal')
    expect(shortcutEntry('agent.mark-unread').chord).toEqual({ key: 'u', alt: true, shift: true })
    expect(marked).toBe(0)
    press({ key: 'Escape' })
    await waitFor(() => button(CHANGE_UNREAD)!.textContent === 'Change', 'the cancel')
    press({ key: 'a', ctrlKey: true, shiftKey: true })
    expect(marked).toBe(1)
  })

  test('AltGr is a modifier: pressing it alone is not a shortcut', async () => {
    const { container, button } = mount()
    const change = 'Change the shortcut for Discard the focused change'
    button(change)!.click()
    await waitFor(() => container.textContent!.includes('Press the new keys'), 'the prompt')
    // On Windows AltGr reports itself with Ctrl and Alt held.
    press({ key: 'AltGraph', code: 'AltRight', ctrlKey: true, altKey: true })
    press({ key: 'x', code: 'KeyX', ctrlKey: true, altKey: true })
    await waitFor(() => button(change)!.textContent === 'Change', 'the new keys')
    expect(shortcutEntry('focus.changes-discard').chord).toEqual({
      key: 'x',
      ctrl: true,
      alt: true,
    })
    expect(setShortcutChord('focus.changes-discard', { key: 'altgraph' })).toMatchObject({
      ok: false,
    })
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

  test('a group put back on keys another shortcut took says so, as that shortcut does', async () => {
    const { container } = mount()
    setShortcutChord('dev.tab-go', null)
    expect(setShortcutChord('dev.new-terminal', { alt: true, key: '3' })).toEqual({ ok: true })
    resetShortcuts('dev.tab-go')
    const row = (label: string) =>
      [...container.querySelectorAll('[data-slot="settings-row"]')].find((candidate) =>
        candidate.textContent!.startsWith(label)
      )!.textContent
    await waitFor(() => row('New tab')!.includes('Also used by Go to tab 3.'), 'the clash')
    expect(row('Go to tab')).toContain('Also used by New tab.')
  })

  test('going to the search while a row waits for keys types there', async () => {
    const { container, button } = mount()
    button(CHANGE_UNREAD)!.click()
    await waitFor(() => container.textContent!.includes('Press the new keys'), 'the prompt')
    container.querySelector('input')!.focus()
    await waitFor(() => button(CHANGE_UNREAD)!.textContent === 'Change', 'the cancel')
    // Not taken as a refused chord: the key reaches the field.
    expect(press({ key: 't' })).toBe(true)
    expect(container.textContent).not.toContain('Hold a modifier')
  })

  test('the search finds keys as people type them', async () => {
    const { container } = mount()
    const labels = () =>
      [...container.querySelectorAll('[data-slot="settings-row-label"]')].map((l) => l.textContent)
    const search = async (text: string) => {
      const input = container.querySelector('input')!
      input.value = text
      input.dispatchEvent(new InputEvent('input', { bubbles: true }))
      const all = labels().length
      await waitFor(() => labels().length !== all, `the rows for ${text}`)
      return labels()
    }
    expect(await search('Ctrl+Shift+T')).toEqual(['New tab', 'Previous open file'])
    expect(await search('ctrl+k')).toEqual(['Search the workspace'])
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
