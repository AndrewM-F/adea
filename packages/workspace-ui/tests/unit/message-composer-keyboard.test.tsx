// The message box for someone on a keyboard or a screen reader: it keeps their place through a send
// and a removed attachment, and the @ list is worked from the field.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ArtifactSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { MessageComposer } = await import('../../src/message-composer')
const { until } = await import('./until')
type ComposerSubmission = import('../../src/message-composer').ComposerSubmission

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const agents = [
  { id: 'agent-1', name: 'Research Agent' },
  { id: 'agent-2', name: 'Release Agent' },
] as AgentSummary[]
const artifacts = [
  {
    id: 'artifact-brief',
    filename: 'launch-brief.md',
    availability: 'available',
    deletionState: 'active',
    mediaType: 'text/markdown',
    sizeBytes: 512,
  } as ArtifactSummary,
]

function mount(
  start: string,
  onSubmit: (submission: ComposerSubmission) => Promise<void> = async () => undefined,
  artifactIds: string[] = []
) {
  const root = document.createElement('div')
  document.body.append(root)
  const [draft, setDraft] = createSignal(start)
  dispose = render(
    () => (
      <MessageComposer
        agents={agents}
        artifacts={artifacts}
        channelId="channel-1"
        draft={draft()}
        onDraftChange={setDraft}
        onSubmit={onSubmit}
        {...(artifactIds.length
          ? { retained: { artifactIds, bodyText: start, idempotencyKey: 'k', mentions: [] } }
          : {})}
      />
    ),
    root
  )
  const field = root.querySelector('textarea')!
  field.focus()
  const press = (key: string) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    field.dispatchEvent(event)
    return event
  }
  const type = (text: string) => {
    field.value = text
    field.setSelectionRange(text.length, text.length)
    field.dispatchEvent(new InputEvent('input', { bubbles: true }))
  }
  return { draft, field, press, root, type }
}

const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
const status = () =>
  document.querySelector('[data-slot="composer-status"][role="status"]')?.textContent ?? ''
/** The option the field says is lit. */
const lit = (field: HTMLElement) =>
  document.getElementById(field.getAttribute('aria-activedescendant') ?? '')?.textContent

test('the field stays enabled, so focus stays in it, while a message is sent', async () => {
  const { promise, resolve: sent } = Promise.withResolvers<void>()
  const view = mount('Hello', () => promise)
  view.press('Enter')
  await until(() => view.field.readOnly, 'the send under way')
  expect(view.field.disabled).toBe(false)
  sent()
  await until(() => !view.field.readOnly && view.draft() === '', 'the sent message')
  expect(view.field.disabled).toBe(false)
  expect(document.activeElement === view.field).toBe(true)
})

test('the @ list says it opened, and arrows and Enter pick from it without leaving the field', async () => {
  let sends = 0
  const view = mount('', async () => {
    sends += 1
  })
  view.type('Ask @Re')
  await until(() => options().length === 2, 'the list')
  expect(status()).toContain('2 Agents to mention')
  expect(lit(view.field)).toBeUndefined()

  view.press('ArrowDown')
  await until(() => lit(view.field) === 'Research Agent', 'the first Agent lit')
  view.press('ArrowDown')
  await until(() => lit(view.field) === 'Release Agent', 'the second Agent lit')
  expect(options()[1]!.hasAttribute('data-highlighted')).toBe(true)
  expect(view.press('Enter').defaultPrevented).toBe(true)
  await until(() => view.draft() === 'Ask @Release Agent ', 'the picked mention')
  expect(sends).toBe(0)
  await until(() => options().length === 0, 'the list closed')
  expect(view.field.hasAttribute('aria-activedescendant')).toBe(false)
  expect(status()).toBe('')
})

test('Escape puts the @ list away and Enter sends when nothing in it is lit', async () => {
  const sent: string[] = []
  const view = mount('', async ({ bodyText }) => {
    sent.push(bodyText)
  })
  view.type('Ask @Re')
  await until(() => options().length === 2, 'the list')
  view.press('Escape')
  await until(() => options().length === 0, 'the list closed')
  view.type('Ask @Rel')
  await Promise.resolve()
  expect(options()).toHaveLength(0)
  // The next @ offers it again.
  view.type('Ask @Release Agent and @Re')
  view.type('Ask them')
  await until(() => view.draft() === 'Ask them', 'the draft without an @')
  view.type('Ask @Re')
  await until(() => options().length === 2, 'the list again')
  view.press('Enter')
  await until(() => sent.length === 1, 'the send')
  expect(sent).toEqual(['Ask @Re'])
})

const remove = () =>
  document.querySelector<HTMLButtonElement>('[aria-label="Selected attachments"] button')

test('removing an attachment puts focus back in the message box', async () => {
  const view = mount('Hello', undefined, ['artifact-brief'])
  remove()!.focus()
  remove()!.click()
  await until(() => remove() === null, 'the attachment removed')
  await until(() => document.activeElement === view.field, 'focus in the message box')
})
