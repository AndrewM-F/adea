// Dec 2 feedback: the running agent's mark is an outlined button like the terminal icon, and it
// opens the same launch menu; a session tab shows the agent running in that session. The DOM is
// registered before the components load because Solid's browser build decides what it is when it
// is imported. The trigger is an item of the agent toolbar, so it mounts inside a Toolbar.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { LaunchMenu } = await import('../src/terminal/toolbar-menus')
const { DevSessionTabs } = await import('../src/sidebar/session-tabs')
const { ToolbarActionButton } = await import('../src/toolbar-action-button')
const { Toolbar } = await import('@adea-ai/ui/components/ui/toolbar')
const { until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const mount = (view: () => unknown) => {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(view as never, host)
  flush()
  return {
    host,
    done: () => {
      dispose()
      host.remove()
    },
  }
}

const startAgainRow = () =>
  document.querySelector<HTMLElement>('[aria-label="Start Antigravity again"]') ?? undefined

test('with no agent the trigger is the outlined terminal icon', () => {
  const { host, done } = mount(() => (
    <Toolbar aria-label="Terminal toolbar">
      <LaunchMenu shell="zsh" />
    </Toolbar>
  ))
  const trigger = host.querySelector('[data-terminal-launch-menu]')!
  expect(trigger.getAttribute('aria-label')).toBe('zsh. Launch an agent')
  expect(trigger.getAttribute('data-agent')).toBeNull()
  expect(trigger.querySelector('[data-harness-mark]')).toBeNull()
  done()
})

test('a running agent shows its mark in the same outlined trigger, with its state', () => {
  const { host, done } = mount(() => (
    <Toolbar aria-label="Terminal toolbar">
      <LaunchMenu
        shell="zsh"
        running={{
          agent: { id: 'claude-code', name: 'Claude Code' },
          status: { state: 'working' },
        }}
      />
    </Toolbar>
  ))
  const triggers = host.querySelectorAll('[data-terminal-launch-menu]')
  expect(triggers).toHaveLength(1)
  const trigger = triggers[0]!
  expect(trigger.tagName).toBe('BUTTON')
  expect(trigger.getAttribute('data-agent')).toBe('claude-code')
  expect(trigger.getAttribute('data-state')).toBe('working')
  expect(trigger.getAttribute('aria-label')).toBe('Claude Code, working. Launch an agent')
  expect(trigger.querySelector('[data-harness-mark="claude-code"]')).not.toBeNull()
  done()
})

test('the trigger and the toolbar buttons share one tab stop, and the arrows move between them', async () => {
  const { host, done } = mount(() => (
    <Toolbar aria-label="Terminal toolbar">
      <LaunchMenu shell="zsh" />
      <ToolbarActionButton type="button" tooltip="Attach files" aria-label="Attach files">
        +
      </ToolbarActionButton>
    </Toolbar>
  ))
  // The toolbar settles its tab stop once its items have joined.
  await new Promise((resolve) => setTimeout(resolve, 0))
  const toolbar = host.querySelector('[role="toolbar"]')!
  expect(toolbar.getAttribute('aria-label')).toBe('Terminal toolbar')
  const [trigger, attach] = [...toolbar.querySelectorAll<HTMLButtonElement>('button')]
  expect(trigger!.getAttribute('aria-haspopup')).toBe('menu')
  expect([trigger!.tabIndex, attach!.tabIndex]).toEqual([0, -1])
  trigger!.focus()
  trigger!.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
  )
  flush()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(document.activeElement).toBe(attach!)
  done()
})

test('a session tab shows the mark of the agent running in that session', () => {
  const { host, done } = mount(() => (
    <DevSessionTabs
      projectName="adea"
      tabs={[
        { id: 'leaf-a', label: 'main', status: 'idle', agent: { id: 'codex', name: 'Codex' } },
        { id: 'leaf-b', label: 'docs', status: 'idle' },
      ]}
      activeId="leaf-a"
      onSelect={() => undefined}
      onClose={() => undefined}
    />
  ))
  const tab = host.querySelector('[data-dev-session-tab="leaf-a"]')!
  expect(tab.querySelector('[data-dev-session-tab-agent="codex"]')).not.toBeNull()
  expect(tab.querySelector('[data-harness-mark="codex"]')).not.toBeNull()
  const plain = host.querySelector('[data-dev-session-tab="leaf-b"]')!
  expect(plain.querySelector('[data-dev-session-tab-agent]')).toBeNull()
  done()
})

test('an ended agent leads the menu with Start again, at this prompt or in a new terminal (adea#450)', async () => {
  for (const here of [true, false]) {
    const started: boolean[] = []
    const { host, done } = mount(() => (
      <Toolbar aria-label="Terminal toolbar">
        <LaunchMenu
          shell="zsh"
          readEndedAgent={async () => ({
            agent: { id: 'antigravity', name: 'Antigravity' },
            start: (inPlace) => started.push(inPlace),
          })}
          {...(here ? { onLaunchHarness: () => undefined } : {})}
        />
      </Toolbar>
    ))
    const trigger = host.querySelector<HTMLElement>('[data-terminal-launch-menu]')!
    trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    trigger.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }))
    trigger.click()
    await until(() => startAgainRow() !== undefined, 'Start again')
    expect(document.querySelector('[role="menuitem"]')).toBe(startAgainRow()!)
    startAgainRow()!.focus()
    startAgainRow()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await until(() => started.length > 0, 'the start')
    expect(started).toEqual([here])
    done()
  }
})

const newTerminalRow = () => document.querySelector('[role="menuitem"][aria-label="New terminal"]')
const menuSearch = () => document.querySelector<HTMLInputElement>('[data-slot="menu-search"] input')

test('a search shows what matches, not New terminal above it', async () => {
  const { host, done } = mount(() => (
    <Toolbar aria-label="Terminal toolbar">
      <LaunchMenu
        shell="zsh"
        onNewTerminal={() => undefined}
        listHarnesses={async () =>
          Array.from({ length: 20 }, (_, index) => ({
            id: `agent-${index}`,
            name: `Agent ${index}`,
            command: `agent-${index}`,
          }))
        }
      />
    </Toolbar>
  ))
  const trigger = host.querySelector<HTMLElement>('[data-terminal-launch-menu]')!
  trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
  trigger.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }))
  trigger.click()
  await until(() => newTerminalRow() !== null, 'New terminal')
  await until(() => menuSearch() !== null, 'the search field')
  const field = menuSearch()!
  field.value = 'Agent 7'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => newTerminalRow() === null, 'the row to go')
  expect(document.querySelector('[aria-label="Launch Agent 7"]')).not.toBeNull()
  done()
})
