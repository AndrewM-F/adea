// Dec 2 feedback: the running agent's mark is an outlined button like the terminal icon, and it
// opens the same launch menu; a session tab shows the agent running in that session. The DOM is
// registered before the components load because Solid's browser build decides what it is when it
// is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { LaunchMenu } = await import('../src/terminal/toolbar-menus')
const { DevSessionTabs } = await import('../src/sidebar/session-tabs')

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

test('with no agent the trigger is the outlined terminal icon', () => {
  const { host, done } = mount(() => <LaunchMenu shell="zsh" />)
  const trigger = host.querySelector('[data-terminal-launch-menu]')!
  expect(trigger.getAttribute('aria-label')).toBe('zsh. Launch an agent')
  expect(trigger.getAttribute('data-agent')).toBeNull()
  expect(trigger.querySelector('[data-harness-mark]')).toBeNull()
  done()
})

test('a running agent shows its mark in the same outlined trigger, with its state', () => {
  const { host, done } = mount(() => (
    <LaunchMenu
      shell="zsh"
      running={{ agent: { id: 'claude-code', name: 'Claude Code' }, status: { state: 'working' } }}
    />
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
