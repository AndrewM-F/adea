// The session tabs from the keyboard: the arrow keys never open a tab they pass over, a tab says
// that its agent is running, and closing a tab keeps focus in the strip.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { DevSessionTabs } = await import('../src/sidebar/session-tabs')
const { pause, until } = await import('./until')
type DevSessionTab = import('../src/sidebar/session-tabs').DevSessionTab

afterAll(() => GlobalRegistrator.unregister())

const tab = (id: string, extra: Partial<DevSessionTab> = {}): DevSessionTab => ({
  id,
  label: `Session ${id}`,
  status: 'idle',
  ...extra,
})

function mount(initial: readonly DevSessionTab[]) {
  const [tabs, setTabs] = createSignal(initial)
  const selected: string[] = []
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <DevSessionTabs
        projectName="adea"
        tabs={tabs()}
        activeId="a"
        onSelect={(id) => selected.push(id)}
        onClose={() => undefined}
        onDeleteWorktree={() => undefined}
        onNew={() => undefined}
      />
    ),
    host
  )
  flush()
  return {
    host,
    selected,
    show: (next: readonly DevSessionTab[]) => {
      setTabs(next)
      flush()
    },
    trigger: (id: string) => host.querySelector<HTMLElement>(`[data-dev-session-tab="${id}"]`)!,
    close: (id: string) => host.querySelector<HTMLElement>(`[data-dev-session-tab-close="${id}"]`)!,
    done: () => {
      dispose()
      host.remove()
    },
  }
}

const key = (target: HTMLElement, name: string) => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }))
  flush()
}

test('the arrow keys pass over a kept worktree without starting a session in it', async () => {
  const view = mount([tab('a'), tab('b', { closed: true }), tab('c', { status: 'sleeping' })])
  view.trigger('a').focus()
  key(view.trigger('a'), 'ArrowRight')
  expect(document.activeElement).toBe(view.trigger('b'))
  key(view.trigger('b'), 'ArrowRight')
  expect(document.activeElement).toBe(view.trigger('c'))
  // A pick reaches the host after a frame and a timer.
  await pause(60)
  expect(view.selected).toEqual([])
  view.trigger('c').click()
  await until(() => view.selected.length > 0, 'the pressed tab to open')
  expect(view.selected).toEqual(['c'])
  view.done()
})

test('a tab whose agent is running says so in its name', () => {
  const view = mount([tab('a'), tab('b', { status: 'running' })])
  expect(view.trigger('b').textContent).toContain('Running')
  expect(view.trigger('a').textContent).not.toContain('Running')
  view.show([tab('a'), tab('b')])
  expect(view.trigger('b').textContent).not.toContain('Running')
  view.done()
})

test('closing a tab from its button keeps focus in the strip', async () => {
  const view = mount([tab('a'), tab('b'), tab('c')])
  // The worktree is kept: the X becomes a trash can, and focus stays on that tab.
  view.close('b').focus()
  view.show([tab('a'), tab('b', { closed: true }), tab('c')])
  await until(() => document.activeElement === view.trigger('b'), 'focus on the kept tab')
  // The tab goes: focus moves to the one in its place, then to the last one left.
  view.close('b').focus()
  view.show([tab('a'), tab('c')])
  await until(() => document.activeElement === view.trigger('c'), 'focus on the next tab')
  view.close('c').focus()
  view.show([tab('a')])
  await until(() => document.activeElement === view.trigger('a'), 'focus on the last tab')
  view.close('a').focus()
  view.show([])
  await until(
    () => document.activeElement === view.host.querySelector('[data-dev-session-tab-new]'),
    'focus on New session'
  )
  view.done()
})

test('a tab closed elsewhere leaves focus where it is', async () => {
  const view = mount([tab('a'), tab('b')])
  const field = document.createElement('input')
  document.body.append(field)
  field.focus()
  view.show([tab('a')])
  await pause(60)
  expect(document.activeElement).toBe(field)
  field.remove()
  view.done()
})

test('the buttons of tabs that share a label say which tab they act on', () => {
  const view = mount([
    tab('a', { label: 'Claude Code' }),
    tab('b', { label: 'notes' }),
    tab('c', { label: 'Claude Code' }),
    tab('d', { label: 'Claude Code', closed: true }),
  ])
  const names = ['a', 'b', 'c', 'd'].map((id) => view.close(id).getAttribute('aria-label'))
  expect(names).toEqual([
    'Close Claude Code, tab 1',
    'Close notes',
    'Close Claude Code, tab 3',
    'Delete Claude Code, tab 4',
  ])
  view.show([tab('a', { label: 'Claude Code' })])
  expect(view.close('a').getAttribute('aria-label')).toBe('Close Claude Code')
  view.done()
})
