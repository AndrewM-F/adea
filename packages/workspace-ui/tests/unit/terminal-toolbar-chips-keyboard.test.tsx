// Appearance › Terminal › Toolbar from the keyboard: any hidden chip can be shown with Left, wherever
// it stands in the hidden row, and Restore default is offered only while the rows differ from it.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { TerminalToolbarChips } = await import('../../src/terminal-toolbar-chips')
const { agentToolbarSide, resetAgentToolbar, toolbarPreferences, updateToolbarPreferences } =
  await import('@adea-ai/dev-view/terminal-preferences')

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const chip = (id: string) => document.querySelector<HTMLElement>(`[data-toolbar-chip="${id}"]`)!
const press = async (id: string, key: string) => {
  chip(id).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  await settle()
}
const restore = () =>
  [...document.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Restore default')
  )

let dispose: () => void
beforeEach(async () => {
  updateToolbarPreferences(resetAgentToolbar)
  dispose = render(() => <TerminalToolbarChips />, document.body)
  await settle()
})
afterEach(() => {
  dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('Left shows a hidden chip that is not the first one, and focus stays on it', async () => {
  const before = agentToolbarSide(toolbarPreferences(), 'bottom')
  await press('k8s', 'ArrowLeft')
  expect(agentToolbarSide(toolbarPreferences(), 'bottom')).toEqual([...before, 'k8s'])
  expect(document.activeElement).toBe(chip('k8s'))
  // Right puts it back; from there Right has nowhere to go.
  await press('k8s', 'ArrowRight')
  await press('k8s', 'ArrowRight')
  expect(toolbarPreferences().agentToolbar).not.toContain('k8s')
})

test('Restore default leaves once the rows are the default again', async () => {
  expect(restore()).toBeUndefined()
  await press('cwd', 'ArrowRight')
  expect(restore()).toBeDefined()
  await press('cwd', 'ArrowLeft')
  expect(restore()).toBeUndefined()
})
