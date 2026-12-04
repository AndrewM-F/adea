// Dec 4 (Andrew): chat is a view of an agent session, shown in the agent's own pane rather than
// over the whole center, so it splits, tiles and multiplexes like a terminal. The agent pane's
// header switches between the harness CLI and chat; chat covers only that pane, and the terminal
// under it stays mounted (hidden), so the PTY never resizes and switching back is instant.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { PaneActions } = await import('../src/layout/pane-actions')
const { AgentPaneSurface } = await import('../src/layout/agent-pane-surface')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function mountActions(surface: 'terminal' | 'chat' | undefined) {
  const changes: string[] = []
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
        {...(surface ? { surface } : {})}
        onSurfaceChange={(next) => void changes.push(next)}
        onSplit={() => undefined}
        onFloat={() => undefined}
        onZoom={() => undefined}
        onClose={() => undefined}
      />
    ),
    host
  )
  return {
    host,
    changes,
    option: (value: string) =>
      host.querySelector<HTMLButtonElement>(`[data-pane-surface-option="${value}"]`),
    done: () => {
      dispose()
      host.remove()
    },
  }
}

test('only the agent pane shows the CLI / Chat switch', () => {
  const plain = mountActions(undefined)
  expect(plain.host.querySelector('[data-pane-surface]')).toBeNull()
  plain.done()

  const agent = mountActions('terminal')
  expect(agent.host.querySelector('[data-pane-surface]')?.getAttribute('data-pane-surface')).toBe(
    'terminal'
  )
  expect(agent.option('terminal')?.textContent).toContain('CLI')
  expect(agent.option('chat')?.textContent).toContain('Chat')
  agent.done()
})

test('choosing Chat on the agent pane asks for chat, and CLI asks back', async () => {
  const agent = mountActions('terminal')
  agent.option('chat')!.click()
  await flush()
  expect(agent.changes).toEqual(['chat'])
  agent.done()

  const chat = mountActions('chat')
  chat.option('terminal')!.click()
  await flush()
  expect(chat.changes).toEqual(['terminal'])
  chat.done()
})

test('chat covers only its pane and keeps the terminal under it mounted', async () => {
  const [target, setTarget] = createSignal<string | undefined>(undefined)
  let terminalMounts = 0
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <AgentPaneSurface
        chat={target()}
        renderChat={(session) => <p data-chat-for={session}>chat</p>}
      >
        {(() => {
          terminalMounts += 1
          return <pre data-terminal="">terminal</pre>
        })()}
      </AgentPaneSurface>
    ),
    host
  )
  try {
    const terminal = () => host.querySelector<HTMLElement>('.dev-agent-pane__terminal')!
    expect(host.querySelector('[data-dev-center-chat]')).toBeNull()
    expect(terminal().hasAttribute('data-covered')).toBe(false)

    setTarget('session-a')
    await flush()
    expect(host.querySelector('[data-chat-for="session-a"]')).not.toBeNull()
    expect(terminal().hasAttribute('data-covered')).toBe(true)
    expect(terminal().getAttribute('aria-hidden')).toBe('true')
    expect(host.querySelector('[data-terminal]')).not.toBeNull()

    setTarget(undefined)
    await flush()
    expect(host.querySelector('[data-dev-center-chat]')).toBeNull()
    expect(terminal().hasAttribute('data-covered')).toBe(false)
    // The terminal was never rebuilt: it kept its stream and size through the switch.
    expect(terminalMounts).toBe(1)
  } finally {
    dispose()
    host.remove()
  }
})
