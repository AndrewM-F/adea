import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { MessageComposer } = await import('../../src/message-composer')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const { promisesSettled, until } = await import('./until')
const agents = [{ id: 'agent-1', name: 'Research Agent' } as AgentSummary]

const suggestion = () =>
  [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((option) =>
    option.textContent?.includes('Research Agent')
  )

function mount() {
  const root = document.createElement('div')
  document.body.append(root)
  const [draft, setDraft] = createSignal('')
  // Read each time the field's props are applied to the textarea.
  let fieldApplications = 0
  const placeholder = () => {
    fieldApplications += 1
    return 'Write'
  }
  dispose = render(
    () => (
      <MessageComposer
        agents={agents}
        artifacts={[]}
        channelId="channel-1"
        draft={draft()}
        onDraftChange={setDraft}
        onSubmit={async () => undefined}
        placeholder={placeholder()}
      />
    ),
    root
  )
  const field = root.querySelector('textarea')!
  const sendDisabled = () =>
    root.querySelector('button[type="submit"]')!.getAttribute('aria-disabled') === 'true'
  const type = (text: string) => {
    for (const character of text) {
      field.value += character
      field.dispatchEvent(new InputEvent('input', { bubbles: true, data: character }))
    }
  }
  return { applications: () => fieldApplications, draft, field, root, sendDisabled, setDraft, type }
}

test('typing does not re-apply the field attributes on every keystroke', async () => {
  const view = mount()
  view.type('H')
  await until(() => !view.sendDisabled(), 'Send offered')
  const before = view.applications()
  view.type('ello there')
  await until(() => view.draft() === 'Hello there', 'the typed draft')
  // A re-applied field would run from the draft's own update; any such work has run by now.
  await promisesSettled()
  expect(view.field.value).toBe('Hello there')
  expect(view.applications() - before).toBe(0)
  expect(view.sendDisabled()).toBe(false)
})

test('a draft changed outside the field still reaches it', async () => {
  const view = mount()
  view.type('Draft')
  await until(() => view.draft() === 'Draft', 'the typed draft')
  view.setDraft('Replaced draft')
  await until(() => view.field.value === 'Replaced draft', 'the replaced draft in the field')
  view.setDraft('')
  await until(() => view.field.value === '', 'the cleared field')
  expect(view.sendDisabled()).toBe(true)
})

test('picking a mention rewrites the field', async () => {
  const view = mount()
  view.type('Ask @Res')
  await until(() => suggestion() !== undefined, 'the mention suggestion')
  suggestion()!.click()
  await until(() => view.field.value === 'Ask @Research Agent ', 'the picked mention')
  expect(view.field.value).toBe('Ask @Research Agent ')
  expect(view.draft()).toBe('Ask @Research Agent ')
})

test('a second mention on the same line is offered, and picking it keeps the first', async () => {
  const view = mount()
  view.type('@Research Agent and @Res')
  await until(() => suggestion() !== undefined, 'the menu for the second mention')
  suggestion()!.click()
  await until(() => view.draft() === '@Research Agent and @Research Agent ', 'both mentions')
})

test('Escape closes the mention menu, and only that, until another mention is started', async () => {
  const view = mount()
  const escape = () => {
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    view.field.dispatchEvent(event)
    return event.defaultPrevented
  }
  view.type('@Res')
  await until(() => suggestion() !== undefined, 'the mention menu')
  // Taken here, so the thread behind the composer does not close as well.
  expect(escape()).toBe(true)
  await until(() => suggestion() === undefined, 'the menu to close')
  expect(view.draft()).toBe('@Res')
  view.type('e')
  await promisesSettled()
  expect(suggestion()).toBeUndefined()
  // With no menu to close the key is left to whatever is behind.
  expect(escape()).toBe(false)
  view.type('x @Res')
  await until(() => suggestion() !== undefined, 'the menu for the next mention')
})

test('typing @ finds an Agent whose name has an accent', async () => {
  const root = document.body.appendChild(document.createElement('div'))
  dispose = render(
    () => (
      <MessageComposer
        agents={[{ id: 'agent-2', name: 'Zoé' } as AgentSummary]}
        artifacts={[]}
        channelId="channel-1"
        draft="Ask @zoe"
        onDraftChange={() => undefined}
        onSubmit={async () => undefined}
      />
    ),
    root
  )
  await until(
    () => [...root.querySelectorAll('[role="option"]')].some((row) => row.textContent === 'Zoé'),
    'the suggested Agent'
  )
})
