// The composer toolbar's shared pills, as Agent view's and Dev chat's composers draw them: the
// Reasoning pill always names a real level and offers no "default" row. The DOM is registered
// before the components load.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { ComposerEffortPill, ComposerMenuPill, ComposerPill } =
  await import('../src/chat/composer-controls')
const { InputGroup, InputGroupAddon, InputGroupTextarea } =
  await import('@adea-ai/ui/components/ui/input-group')
const { isHiddenChatEventKind } = await import('../src/chat/model/lifecycle')

afterAll(() => GlobalRegistrator.unregister())

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

const levels = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
]

function mount(view: () => ReturnType<typeof ComposerEffortPill>): HTMLElement {
  const root = document.createElement('div')
  document.body.append(root)
  disposers.push(render(view, root))
  flush()
  return root
}

test('the reasoning pill names the level in effect, never a default', async () => {
  const picked: string[] = []
  const root = mount(() => (
    <ComposerEffortPill options={levels} value="medium" onChange={(level) => picked.push(level)} />
  ))
  const trigger = root.querySelector<HTMLElement>('[aria-label^="Reasoning: "]')!
  expect(trigger.getAttribute('aria-label')).toBe('Reasoning: Medium')
  expect(trigger.querySelector('[data-control-label]')?.textContent).toBe('Medium')
  trigger.click()
  flush()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const items = [...document.querySelectorAll('[role="menuitemradio"]')].map((item) =>
    item.textContent?.trim()
  )
  expect(items).toEqual(['Low', 'Medium', 'High'])
  expect(document.body.textContent).not.toContain('default')
})

test('one level is stated and cannot change; no levels draw no pill', () => {
  const one = mount(() => (
    <ComposerEffortPill
      options={[{ id: 'high', label: 'High' }]}
      value={undefined}
      onChange={() => {}}
    />
  ))
  const fixed = one.querySelector<HTMLElement>('[aria-label="Reasoning: High"]')
  expect(fixed?.getAttribute('aria-disabled')).toBe('true')
  const none = mount(() => <ComposerEffortPill options={[]} value={undefined} />)
  expect(none.querySelector('[aria-label^="Reasoning"]')).toBeNull()
})

test('a menu pill is named by its label and current text', () => {
  const root = mount(() => (
    <ComposerMenuPill label="Machine that runs Octy" text="Local">
      <p>Menu</p>
    </ComposerMenuPill>
  ))
  expect(root.querySelector('[aria-label="Machine that runs Octy: Local"]')).not.toBeNull()
})

test('a pick in a pill’s menu leaves focus alone, so the composer never closes an open menu', async () => {
  const picked: string[] = []
  const root = mount(() => (
    <InputGroup>
      <InputGroupTextarea aria-label="Message" />
      <InputGroupAddon align="block-end">
        <ComposerEffortPill options={levels} value="low" onChange={(level) => picked.push(level)} />
      </InputGroupAddon>
    </InputGroup>
  ))
  const field = root.querySelector('textarea')!
  let focused = 0
  field.addEventListener('focus', () => (focused += 1))
  root.querySelector<HTMLElement>('[aria-label^="Reasoning: "]')!.click()
  flush()
  await new Promise((resolve) => setTimeout(resolve, 0))
  document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')[2]!.click()
  flush()
  expect(picked).toEqual(['high'])
  expect(focused).toBe(0)
})

test('a pill with a long list opens with a search field', async () => {
  const picked: string[] = []
  const options = Array.from({ length: 12 }, (_, index) => ({
    value: `agent-${index}`,
    label: index === 7 ? 'Zoé' : `Agent ${index}`,
  }))
  const root = mount(() => (
    <ComposerPill
      label="Agent"
      value="agent-0"
      options={options}
      onChange={(value) => picked.push(value)}
    />
  ))
  root.querySelector<HTMLElement>('[aria-label="Agent: Agent 0"]')!.click()
  flush()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const search = document.querySelector<HTMLInputElement>('input[aria-label="Search"]')!
  search.value = 'zoe'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  flush()
  const rows = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
  expect(rows.map((row) => row.textContent?.trim())).toEqual(['Zoé'])
  rows[0]!.click()
  flush()
  expect(picked).toEqual(['agent-7'])
})

test('run and session bookkeeping is hidden from chat; failures are not', () => {
  for (const kind of ['session.starting', 'session.ready', 'run.ready', 'run.completed'])
    expect(isHiddenChatEventKind(kind)).toBe(true)
  for (const kind of ['session.failed', 'run.failed', 'run.cancelled', 'tool.started'])
    expect(isHiddenChatEventKind(kind)).toBe(false)
})
