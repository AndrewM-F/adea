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

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const agents = [{ id: 'agent-1', name: 'Research Agent' } as AgentSummary]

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
  await settle()
  expect(view.sendDisabled()).toBe(false)
  const before = view.applications()
  view.type('ello there')
  await settle()
  expect(view.draft()).toBe('Hello there')
  expect(view.field.value).toBe('Hello there')
  expect(view.applications() - before).toBe(0)
  expect(view.sendDisabled()).toBe(false)
})

test('a draft changed outside the field still reaches it', async () => {
  const view = mount()
  view.type('Draft')
  await settle()
  view.setDraft('Replaced draft')
  await settle()
  expect(view.field.value).toBe('Replaced draft')
  view.setDraft('')
  await settle()
  expect(view.field.value).toBe('')
  expect(view.sendDisabled()).toBe(true)
})

test('picking a mention rewrites the field', async () => {
  const view = mount()
  view.type('Ask @Res')
  await settle()
  const suggestion = [...view.root.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Research Agent')
  )!
  suggestion.click()
  await settle()
  expect(view.field.value).toBe('Ask @Research Agent ')
  expect(view.draft()).toBe('Ask @Research Agent ')
})
