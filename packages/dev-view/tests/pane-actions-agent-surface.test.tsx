// Dec 11 feedback: the agent's pane flips between Chat UI and the agent's own TUI with one icon at
// the start of its pane actions. Other panes have no such icon. Agents Chat UI cannot follow open in
// their TUI under Chat UI too.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { PaneActions } = await import('../src/layout/pane-actions')
const { chatUiShowsAgent } = await import('../src/session-surface')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const mount = (agentSurface: 'chat' | 'terminal' | undefined) => {
  let toggled = 0
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <PaneActions
        paneName="terminal"
        floating={false}
        zoomed={false}
        canFloat
        canZoom
        canSplit
        agentSurface={agentSurface}
        onToggleAgentSurface={() => {
          toggled += 1
        }}
        onSplit={() => undefined}
        onFloat={() => undefined}
        onZoom={() => undefined}
        onClose={() => undefined}
      />
    ),
    host
  )
  const buttons = () => [...host.querySelectorAll<HTMLButtonElement>('button')]
  return { buttons, toggled: () => toggled, dispose: () => (dispose(), host.remove()) }
}

test('the agent pane leads with Show Agent TUI while chat shows, Show Chat UI while the TUI does', () => {
  const chat = mount('chat')
  const first = chat.buttons()[0]!
  expect(first.getAttribute('aria-label')).toBe('Show Agent TUI')
  first.click()
  expect(chat.toggled()).toBe(1)
  chat.dispose()

  const tui = mount('terminal')
  expect(tui.buttons()[0]!.getAttribute('aria-label')).toBe('Show Chat UI')
  tui.dispose()
})

test('any other pane has no switch', () => {
  const plain = mount(undefined)
  expect(plain.buttons().map((button) => button.getAttribute('aria-label'))).not.toContain(
    'Show Chat UI'
  )
  expect(plain.buttons()[0]!.getAttribute('aria-label')).toBe('Split right')
  plain.dispose()
})

test('Chat UI follows Claude Code, Codex, Pi, OpenCode and Gemini CLI; others stay in their TUI', () => {
  for (const id of ['claude-code', 'codex', 'pi', 'opencode', 'gemini'])
    expect(chatUiShowsAgent(id)).toBe(true)
  for (const id of ['antigravity', 'aider', 'amp']) expect(chatUiShowsAgent(id)).toBe(false)
})
