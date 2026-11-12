import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ArtifactSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { createSignal } = await import('solid-js')
const { MessageComposer } = await import('../../src/message-composer')
type ComposerSubmission = import('../../src/message-composer').ComposerSubmission

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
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
  await settle()
  expect(chips().map((chip) => chip.textContent)).toEqual([expect.stringContaining('notes.txt')])

  send(view.root)
  await settle()
  send(view.root)
  await settle()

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
  await settle()
  view.setDraft('Plan the launch for Friday')
  send(view.root)
  await settle()
  expect(view.sent).toHaveLength(1)
  expect(view.sent[0]!.idempotencyKey).not.toBe('opening-key')
  expect(view.settled()).toBe(0)
})
