// Dec 4 (Andrew): chat is a view of an agent session, shown in the agent's own pane rather than
// over the whole center, so it splits, tiles and multiplexes like a terminal. Appearance › Agent
// view (Agent TUI | Chat UI) decides what it shows; the pane header carries no switch of its own.
// Chat covers only that pane, and the terminal under it stays mounted (hidden), so the PTY never
// resizes and switching back is instant.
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

function mountActions() {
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
    done: () => {
      dispose()
      host.remove()
    },
  }
}

test('no pane carries a CLI / Chat switch: Appearance › Agent view decides', () => {
  const pane = mountActions()
  expect(pane.host.querySelector('[data-pane-surface]')).toBeNull()
  expect(pane.host.querySelector('[aria-label="Show the agent as"]')).toBeNull()
  const labels = [...pane.host.querySelectorAll('button')].map((button) =>
    button.getAttribute('aria-label')
  )
  expect(labels).toEqual([
    'Split right',
    'Split down',
    'Float terminal pane',
    'Zoom terminal pane',
    'Close terminal pane',
    // The narrow pane's menu; dev-view.css shows it in place of the row above.
    'More terminal pane actions',
  ])
  pane.done()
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
