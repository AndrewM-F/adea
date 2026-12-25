// One composer stays mounted while the person moves between conversations. A send, its failure and
// its retry key belong to the conversation they started in, never to the one shown.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { promisesSettled, until } = await import('./until')
const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { MessageComposer } = await import('../../src/message-composer')
type ComposerSubmission = import('../../src/message-composer').ComposerSubmission
type Outcome = import('../../src/message-composer').ComposerSubmissionOutcome

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(() => GlobalRegistrator.unregister())

let conversations = 0

function mount(options: Readonly<{ agents?: readonly AgentSummary[] }> = {}) {
  // Fresh ids: retry keys outlive a composer, so tests must not share a conversation.
  conversations += 1
  const a = `a-${conversations}`
  const b = `b-${conversations}`
  const [shown, setShown] = createSignal(a)
  const [drafts, setDrafts] = createSignal<Record<string, string>>({})
  const sent: (ComposerSubmission & { settle: (outcome?: Outcome) => void; fail: () => void })[] =
    []
  const sentAway: [string, string][] = []
  const mountComposer = () => {
    dispose = render(
      () => (
        <MessageComposer
          agents={options.agents ?? []}
          artifacts={[]}
          channelId={shown()}
          draft={drafts()[shown()] ?? ''}
          onDraftChange={(value) => setDrafts((current) => ({ ...current, [shown()]: value }))}
          onSentAway={(channelId, bodyText) => sentAway.push([channelId, bodyText])}
          onSubmit={(submission) =>
            new Promise<void | Outcome>((resolve, reject) =>
              sent.push({
                ...submission,
                settle: (outcome) => resolve(outcome),
                fail: () => reject(new Error('response lost')),
              })
            )
          }
        />
      ),
      document.body
    )
    flush()
  }
  mountComposer()
  return {
    a,
    b,
    drafts,
    sent,
    sentAway,
    field: () => document.querySelector('textarea')!,
    show: (id: string) => {
      setShown(id)
      flush()
    },
    write: (text: string) => {
      setDrafts((current) => ({ ...current, [shown()]: text }))
      flush()
    },
    typeText: (text: string) => {
      const field = document.querySelector('textarea')!
      field.value = text
      field.dispatchEvent(new InputEvent('input', { bubbles: true }))
      flush()
    },
    send: async () => {
      document
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await promisesSettled()
    },
    remount: () => {
      dispose?.()
      mountComposer()
    },
  }
}

test('a send still on its way does not block writing in the next conversation', async () => {
  const view = mount()
  view.write('For A')
  await view.send()
  expect(view.field().readOnly).toBe(true)

  view.show(view.b)
  expect(view.field().readOnly).toBe(false)
  view.write('For B')
  await view.send()
  expect(view.sent.map(({ bodyText }) => bodyText)).toEqual(['For A', 'For B'])

  // A is still sending when the person comes back to it, and B's own answer does not free it.
  view.sent[1]!.settle()
  await promisesSettled()
  view.show(view.a)
  expect(view.field().readOnly).toBe(true)
  view.sent[0]!.settle()
  await promisesSettled()
  expect(view.field().readOnly).toBe(false)
  expect(view.drafts()[view.a]).toBe('')
})

test('a send that fails after the person moved on says so in its own conversation', async () => {
  const view = mount()
  view.write('For A')
  await view.send()
  view.show(view.b)
  clearRecordedToasts()
  view.sent[0]!.fail()
  await promisesSettled()
  expect(recordedTitles()).toEqual([])
  view.show(view.a)
  await promisesSettled()
  expect(recordedTitles()).toEqual(['Not sent. Your draft is kept.'])
  // Once is enough: later visits do not repeat it.
  view.show(view.b)
  view.show(view.a)
  await promisesSettled()
  expect(recordedTitles()).toHaveLength(1)
})

test('a message sent after the person moved on is reported, and the same words again are new', async () => {
  const view = mount()
  view.write('Yes')
  await view.send()
  view.show(view.b)
  view.sent[0]!.settle({ clearDraft: false, sent: true })
  await promisesSettled()
  expect(view.sentAway).toEqual([[view.a, 'Yes']])
  view.show(view.a)
  await view.send()
  expect(view.sent[1]!.idempotencyKey).not.toBe(view.sent[0]!.idempotencyKey)
})

test('text put above a message on its way stays, and the message does not come back', async () => {
  const view = mount()
  view.write('New words')
  await view.send()
  // The web's kept draft was read only now, or a waiting message was taken back to edit.
  view.write('Left last time\n\nNew words')
  view.sent[0]!.settle()
  await promisesSettled()
  expect(view.drafts()[view.a]).toBe('Left last time')
})

test('a message sent after its composer is gone is reported too', async () => {
  const view = mount()
  view.write('Reply')
  await view.send()
  dispose?.()
  dispose = undefined
  view.sent[0]!.settle()
  await promisesSettled()
  expect(view.sentAway).toEqual([[view.a, 'Reply']])
})

test('a retry after a lost answer keeps its key past a send elsewhere and a new composer', async () => {
  const view = mount()
  view.write('For A')
  await view.send()
  view.sent[0]!.fail()
  await promisesSettled()

  view.show(view.b)
  view.write('For B')
  await view.send()
  view.sent[1]!.settle()
  await promisesSettled()
  view.show(view.a)
  await view.send()
  expect(view.sent[2]!.idempotencyKey).toBe(view.sent[0]!.idempotencyKey)
  view.sent[2]!.fail()
  await promisesSettled()

  view.remount()
  await view.send()
  expect(view.sent[3]!.idempotencyKey).toBe(view.sent[0]!.idempotencyKey)
  view.sent[3]!.fail()
  await promisesSettled()

  // Emptied and written again by hand: a new message.
  view.typeText('')
  view.typeText('For A')
  await view.send()
  expect(view.sent[4]!.idempotencyKey).not.toBe(view.sent[0]!.idempotencyKey)
})

const agent = (name: string) => ({ id: name, name }) as AgentSummary
const suggestions = () =>
  [...document.querySelectorAll('[data-slot="composer-mentions"] [role="option"]')].map((button) =>
    button.textContent?.trim()
  )

test('a second mention on a line is offered, and picking one keeps the text before it', async () => {
  const view = mount({ agents: [agent('Research Agent'), agent('Ops')] })
  view.write('Ask @Research Agent and @Op')
  await until(() => suggestions().length > 0, 'the list')
  expect(suggestions()).toEqual(['Ops'])
  view.write('Mail me@example.com the notes @Op')
  document.querySelector<HTMLElement>('[data-slot="composer-mentions"] [role="option"]')!.click()
  flush()
  expect(view.drafts()[view.a]).toBe('Mail me@example.com the notes @Ops ')
})

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))

test('the field takes the focus back once a message is sent, unless it went elsewhere', async () => {
  const view = mount()
  view.write('One')
  view.field().focus()
  await view.send()
  // A browser drops the focus of a field that becomes disabled; the test DOM does not.
  const passing = document.createElement('button')
  document.body.append(passing)
  passing.focus()
  passing.remove()
  expect(document.activeElement).toBe(document.body)
  view.sent[0]!.settle()
  await promisesSettled()
  await frame()
  expect(document.activeElement).toBe(view.field())

  view.write('Two')
  await view.send()
  const other = document.createElement('button')
  document.body.append(other)
  other.focus()
  view.sent[1]!.settle()
  await promisesSettled()
  await frame()
  expect(document.activeElement).toBe(other)
})
