import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ArtifactSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { MessageComposer } = await import('../../src/message-composer')
type ComposerSubmission = import('../../src/message-composer').ComposerSubmission

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const { promisesSettled, until } = await import('./until')
const { clearRecordedToasts, recordedToasts } = await import('./toast-recorder')
const chips = () => [
  ...document.querySelectorAll('[aria-label="Selected attachments"] [data-slot="attachment"]'),
]
const send = (root: HTMLElement) =>
  root
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))

const artifacts = [
  {
    availability: 'available',
    deletionState: 'active',
    filename: 'notes.txt',
    id: 'artifact-notes',
    mediaType: 'text/plain',
    sizeBytes: 512,
  } as ArtifactSummary,
]

// The opening message of a new conversation was sent once and its answer was lost.
const opening: ComposerSubmission = {
  artifactIds: ['artifact-notes'],
  bodyText: 'Plan the launch',
  idempotencyKey: 'opening-key',
  mentions: [],
}

function mount(outcomes: ('lost' | 'ok')[]) {
  const sent: ComposerSubmission[] = []
  let settled = 0
  const root = document.createElement('div')
  document.body.append(root)
  const [draft, setDraft] = createSignal(opening.bodyText)
  dispose = render(
    () => (
      <MessageComposer
        agents={[]}
        artifacts={artifacts}
        channelId="channel-1"
        draft={draft()}
        onDraftChange={setDraft}
        retained={settled ? undefined : opening}
        onRetainedSettled={() => (settled += 1)}
        onSubmit={async (submission) => {
          sent.push(submission)
          if (outcomes.shift() === 'lost') throw new Error('response lost')
        }}
      />
    ),
    root
  )
  return { root, sent, setDraft, settled: () => settled }
}

test('a retried opening message reuses its key and keeps its attachments after a lost response', async () => {
  const view = mount(['lost', 'ok'])
  await until(() => chips().length === 1, 'the retained attachment')
  expect(chips().map((chip) => chip.textContent)).toEqual([expect.stringContaining('notes.txt')])

  send(view.root)
  await until(() => view.sent.length === 1, 'the first send')
  // The lost response is handled through promises alone; the composer is ready again after it.
  await promisesSettled()
  send(view.root)
  await until(() => view.settled() === 1, 'the retried send to settle')

  expect(view.sent).toHaveLength(2)
  expect(view.sent.map((submission) => submission.idempotencyKey)).toEqual([
    'opening-key',
    'opening-key',
  ])
  expect(view.sent[1]).toMatchObject({
    artifactIds: ['artifact-notes'],
    bodyText: 'Plan the launch',
  })
  expect(view.settled()).toBe(1)
})

test('editing the retained text sends a new message with a new key', async () => {
  const view = mount(['ok'])
  await until(() => chips().length === 1, 'the retained attachment')
  view.setDraft('Plan the launch for Friday')
  flush()
  send(view.root)
  await until(() => view.sent.length === 1, 'the send')
  await promisesSettled()
  expect(view.sent).toHaveLength(1)
  expect(view.sent[0]!.idempotencyKey).not.toBe('opening-key')
  expect(view.settled()).toBe(0)
})

// A failed send is a toast, never a row above the field that would push the composer up.
const notices = () => document.querySelector('[data-slot="composer-notices"]')
const refusals = () =>
  recordedToasts.filter((entry) => entry.tone === 'error' && entry.title === NOT_CONNECTED)
const NOT_CONNECTED = 'Not sent. Connect one of your machines to send messages. Your draft is kept.'

test('an opening message that failed elsewhere says why until the person sends again', async () => {
  clearRecordedToasts()
  const root = document.createElement('div')
  document.body.append(root)
  const [failure, setFailure] = createSignal<string | undefined>(NOT_CONNECTED)
  const sent: ComposerSubmission[] = []
  dispose = render(
    () => (
      <MessageComposer
        agents={[]}
        artifacts={[]}
        channelId="channel-1"
        draft={opening.bodyText}
        onDraftChange={() => undefined}
        retained={{ ...opening, artifactIds: [] }}
        retainedFailure={failure()}
        onSubmit={async (submission) => {
          sent.push(submission)
          setFailure(undefined)
        }}
      />
    ),
    root
  )
  await until(() => refusals().length === 1, 'the retained failure')
  expect(notices()?.textContent ?? '').not.toContain(NOT_CONNECTED)
  send(root)
  await until(() => sent.length === 1, 'the send')
  await promisesSettled()
  expect(sent).toHaveLength(1)
  // The send cleared the failure; it is not toasted again.
  expect(refusals()).toHaveLength(1)
})

test('a send refused for want of a connected machine says so; any other failure keeps the draft', async () => {
  const { composerFailureMessage } = await import('../../src/message-composer')
  expect(
    composerFailureMessage(Object.assign(new Error('x'), { code: 'MACHINE_NOT_CONNECTED' }))
  ).toBe(NOT_CONNECTED)
  expect(composerFailureMessage(new Error('response lost'))).toBe('Not sent. Your draft is kept.')
  expect(composerFailureMessage(undefined)).toBe('Not sent. Your draft is kept.')

  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <MessageComposer
        agents={[]}
        artifacts={[]}
        channelId="channel-1"
        draft="hello"
        onDraftChange={() => undefined}
        onSubmit={async () => {
          throw Object.assign(new Error('MACHINE_NOT_CONNECTED'), { code: 'MACHINE_NOT_CONNECTED' })
        }}
      />
    ),
    root
  )
  clearRecordedToasts()
  await promisesSettled()
  send(root)
  await until(() => refusals().length === 1, 'the refusal')
  expect(notices()?.textContent ?? '').not.toContain(NOT_CONNECTED)
})

test('a draft rewritten from outside stays in the field when another of its props changes', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  const [draft, setDraft] = createSignal('Plan the launch')
  const [disabled, setDisabled] = createSignal(false)
  dispose = render(
    () => (
      <MessageComposer
        agents={[]}
        artifacts={[]}
        channelId="channel-1"
        draft={draft()}
        disabled={disabled()}
        onDraftChange={setDraft}
        onSubmit={async () => undefined}
      />
    ),
    root
  )
  await until(() => root.querySelector('textarea') !== null, 'the field')
  const field = root.querySelector('textarea')!
  // Non-empty to non-empty: the field's own value prop keeps its shape, the text still moves.
  setDraft('Plan the launch for Friday')
  flush()
  expect(field.value).toBe('Plan the launch for Friday')
  // Any other prop change re-applies the field's props; the newer draft must survive it.
  setDisabled(true)
  flush()
  setDisabled(false)
  flush()
  expect(field.value).toBe('Plan the launch for Friday')
})

/** One conversation's composer, opened afresh with the draft the workspace kept. */
function openComposer(outcomes: ('lost' | 'ok')[], sent: ComposerSubmission[], text: string) {
  dispose?.()
  document.body.innerHTML = ''
  const root = document.createElement('div')
  document.body.append(root)
  const [draft, setDraft] = createSignal(text)
  dispose = render(
    () => (
      <MessageComposer
        agents={[]}
        artifacts={artifacts}
        channelId="channel-lost"
        draft={draft()}
        onDraftChange={setDraft}
        onSubmit={async (submission) => {
          sent.push(submission)
          if (outcomes.shift() === 'lost') throw new Error('response lost')
        }}
      />
    ),
    root
  )
  return { root, draft, setDraft }
}

test('a send whose answer was lost keeps its key after its composer closed', async () => {
  const sent: ComposerSubmission[] = []
  const outcomes: ('lost' | 'ok')[] = ['lost', 'ok']
  const first = openComposer(outcomes, sent, 'Ship it')
  await promisesSettled()
  send(first.root)
  await until(() => sent.length === 1, 'the first send')
  await promisesSettled()

  // The server may have taken it. Another view, or a new launch, must repeat it, not send a second.
  const again = openComposer(outcomes, sent, 'Ship it')
  await promisesSettled()
  send(again.root)
  await until(() => sent.length === 2, 'the retry')
  await until(() => again.draft() === '', 'the retry to be taken')
  expect(sent[1]!.idempotencyKey).toBe(sent[0]!.idempotencyKey)
})

test('the same words typed again after the field was emptied are a new message', async () => {
  const sent: ComposerSubmission[] = []
  const view = openComposer(['lost', 'ok'], sent, 'Yes')
  await promisesSettled()
  send(view.root)
  await until(() => sent.length === 1, 'the first send')
  await promisesSettled()

  // Dropped as if it never went out: under the old key the server would drop the new one as well.
  const field = view.root.querySelector('textarea')!
  for (const text of ['', 'Yes']) {
    field.value = text
    field.dispatchEvent(new InputEvent('input', { bubbles: true }))
    flush()
  }
  send(view.root)
  await until(() => sent.length === 2, 'the second send')
  expect(sent[1]!.idempotencyKey).not.toBe(sent[0]!.idempotencyKey)
})
