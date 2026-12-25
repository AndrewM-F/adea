// Appearance › Global "Agent view" (Andrew, Dec 4): Agent TUI (the default) or Chat UI decides how
// every agent session shows its agent. It is its own setting, apart from Terminal view, and a pick
// brings every session back to it.
import { afterAll, afterEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { GlobalAppearanceRows } = await import('../../src/appearance-rows')
const { sessionSurfacePreferences, setDefaultSessionSurface, setSessionSurface } =
  await import('@adea-ai/dev-view/session-surface')
const { toolbarPreferences } = await import('@adea-ai/dev-view/terminal-preferences')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
  setDefaultSessionSurface('terminal')
  jest.useRealTimers()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

const agentView = () => {
  const group = document.querySelector('[aria-label="Agent view"]')!
  const buttons = [...group.querySelectorAll('button')]
  return {
    group,
    labels: buttons.map((button) => (button.textContent ?? '').trim()),
    button: (label: string) => buttons.find((button) => button.textContent?.trim() === label)!,
  }
}

test('Agent view offers Agent TUI and Chat UI, with Agent TUI the default', async () => {
  dispose = render(() => <GlobalAppearanceRows />, document.body)
  await settle()
  const view = agentView()
  expect(view.labels).toEqual(['Agent TUI', 'Chat UI'])
  expect(sessionSurfacePreferences().defaultSurface).toBe('terminal')
  expect(view.group.closest('section')?.textContent).toContain('Agent view')
})

test('choosing Chat UI sets every session to chat, and leaves Terminal view alone', async () => {
  const terminalView = toolbarPreferences().view
  setSessionSurface('moved-to-tui', 'terminal')
  dispose = render(() => <GlobalAppearanceRows />, document.body)
  await settle()
  agentView().button('Chat UI').click()
  await settle()
  expect(sessionSurfacePreferences().defaultSurface).toBe('chat')
  expect(sessionSurfacePreferences().sessions).toEqual({})
  expect(toolbarPreferences().view).toBe(terminalView)

  agentView().button('Agent TUI').click()
  await settle()
  expect(sessionSurfacePreferences().defaultSurface).toBe('terminal')
})

test('an info icon beside Agent view names the agents Chat UI shows and says the rest use their TUI', async () => {
  dispose = render(() => <GlobalAppearanceRows />, document.body)
  await settle()
  const info = document.querySelector<HTMLButtonElement>('[data-agent-view-info]')!
  expect(info.getAttribute('aria-label')).toBe('Which agents Chat UI shows')
  expect(info.closest('section')?.textContent).toContain('Agent view')
  // The tip opens after a rest: a fake clock passes it.
  jest.useFakeTimers()
  info.focus()
  info.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }))
  await jest.advanceTimersByTimeAsync(800)
  expect(document.body.textContent).toContain(
    'Chat UI shows Claude Code, Codex, Pi, OpenCode, and Gemini CLI sessions.'
  )
  expect(document.body.textContent).toContain('Antigravity')
})
