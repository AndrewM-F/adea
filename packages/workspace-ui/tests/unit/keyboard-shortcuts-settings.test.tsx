// Settings › Keyboard shortcuts, driven the way a person uses it: search narrows the list, Change
// listens for the next keys and applies them, a taken chord is refused with its reason, Escape
// cancels, and Reset puts a chord back. The DOM is registered before the components load because
// Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { resetShortcuts } = await import('@adea-ai/dev-view/shortcuts')
const { KeyboardShortcutsSettings } = await import('../../src/keyboard-shortcuts-settings')

const disposers: Array<() => void> = []
beforeEach(() => resetShortcuts())
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  resetShortcuts()
})
afterAll(async () => {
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
  test('lists every chord; only the Agent and Dev ones can be changed', () => {
    const { container, button } = mount()
    expect(container.textContent).toContain('Search the workspace')
    expect(container.textContent).toContain('Move the focused pane')
    expect(button('Change the shortcut for Search the workspace')).toBeNull()
    expect(button('Change the shortcut for Move the focused pane')).toBeNull()
    expect(button(CHANGE_UNREAD)).not.toBeNull()
    expect(button('Change the shortcut for Toggle focus mode')).not.toBeNull()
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
    await waitFor(() => container.textContent!.includes('Use ⌘/Ctrl or Alt'), 'the plain-key note')
    press({ key: 'Escape' })
    await waitFor(() => !container.textContent!.includes('Use ⌘/Ctrl or Alt'), 'the cancel')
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
})
