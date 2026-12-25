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
const { Button } = await import('@adea-ai/ui/components/ui/button')
const { Textarea } = await import('@adea-ai/ui/components/ui/textarea')
const { PaneActions } = await import('../src/layout/pane-actions')
const { AgentPaneSurface } = await import('../src/layout/agent-pane-surface')
const { FloatingPane } = await import('../src/layout/floating-pane')
const { focusPaneFrame, paneTerminalInput, typeInClickedPane } =
  await import('../src/layout/pane-keyboard')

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

test('typing goes to what the pane shows, also after a click on its title or tips', async () => {
  const [target, setTarget] = createSignal<string | undefined>(undefined)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <section
        data-pane-id="pane-a"
        ref={(pane) => {
          pane.tabIndex = 0
          pane.addEventListener('click', typeInClickedPane)
        }}
      >
        <header>
          <span data-title="">Terminal</span>
          <Button type="button">Close</Button>
        </header>
        <AgentPaneSurface chat={target()} renderChat={() => <Textarea aria-label="Message" />}>
          <div class="dev-terminal-pane">
            <header data-tips="">New terminal session</header>
            <Textarea
              aria-label="Terminal input"
              ref={(input: HTMLTextAreaElement) => input.classList.add('xterm-helper-textarea')}
              data-pane-focus-target=""
            />
          </div>
        </AgentPaneSurface>
      </section>
    ),
    host
  )
  try {
    const pane = host.querySelector<HTMLElement>('[data-pane-id]')!
    const field = (label: string) => host.querySelector<HTMLElement>(`[aria-label="${label}"]`)!
    const press = (selector: string, focused: HTMLElement) => {
      focused.focus()
      host.querySelector<HTMLElement>(selector)!.click()
      return document.activeElement
    }
    expect(press('[data-title]', pane)).toBe(field('Terminal input'))
    expect(press('[data-tips]', pane)).toBe(field('Terminal input'))
    expect(paneTerminalInput(pane)).toBe(field('Terminal input'))
    // Text the person just selected there stays selected.
    document.getSelection()!.selectAllChildren(host.querySelector('[data-tips]')!)
    expect(press('[data-tips]', pane)).toBe(pane)
    document.getSelection()!.removeAllRanges()
    // A button in the header keeps the focus its click gave it.
    const close = host.querySelector<HTMLElement>('button')!
    expect(press('button', close)).toBe(close)

    // Chat covers the terminal, which then cannot take the keys.
    setTarget('session-a')
    await flush()
    // A keyboard move stops on the pane: the message field keeps every key, so it has no way out.
    expect(paneTerminalInput(pane)).toBeUndefined()
    expect(press('[data-title]', pane)).toBe(field('Message'))
  } finally {
    dispose()
    host.remove()
  }
})

test('a floating pane takes the focus, and leaves the pane shortcuts alone', () => {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <FloatingPane
        leaf={() => ({ kind: 'leaf', id: 'dev-editor-1', pane: 'editor' })}
        label="editor pane"
        name="editor pane"
        focused
        title="Editor"
        actions={undefined}
        onFocus={() => undefined}
      >
        <p>file</p>
      </FloatingPane>
    ),
    host
  )
  const pane = host.querySelector<HTMLElement>('[data-pane-id="dev-editor-1"]')!
  // As in a browser: a section without a tabindex refuses the focus.
  pane.focus = () => undefined
  focusPaneFrame(pane)
  const handle = document.activeElement!
  expect(handle.getAttribute('aria-label')).toBe('Move editor pane')
  const press = (altKey: boolean) => {
    const event = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      altKey,
      bubbles: true,
      cancelable: true,
    })
    handle.dispatchEvent(event)
    return event.defaultPrevented
  }
  expect(press(false)).toBe(true)
  expect(press(true)).toBe(false)
  dispose()
  host.remove()
})
