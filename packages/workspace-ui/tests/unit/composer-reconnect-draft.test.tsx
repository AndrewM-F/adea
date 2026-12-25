import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { MessageComposer } = await import('../../src/message-composer')
const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { conversationConnection, ConversationConnectionNotice } =
  await import('../../src/conversation-connection')
type ComposerSubmission = import('../../src/message-composer').ComposerSubmission
type StreamStatus = Parameters<typeof conversationConnection>[0]['stream']

// REQ-131: a dropped and restored connection never sends a draft on its own. The open
// conversation renders the connection notice and the composer side by side, as
// ConversationSurface does, and only the person's own send may submit.

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const field = () => document.querySelector<HTMLTextAreaElement>('textarea')
const reconnectToasts = () => recordedTitles().filter((title) => title === 'Reconnecting')
const send = (root: HTMLElement) =>
  root
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))

const unsent: ComposerSubmission = {
  artifactIds: [],
  bodyText: 'Summarise the review notes',
  idempotencyKey: 'unsent-key',
  mentions: [],
}

function mount(options: Readonly<{ retained?: ComposerSubmission; failure?: string }>) {
  const sent: ComposerSubmission[] = []
  const root = document.createElement('div')
  document.body.append(root)
  const [stream, setStream] = createSignal<StreamStatus>('live')
  const [draft, setDraft] = createSignal(unsent.bodyText)
  const [failure, setFailure] = createSignal(options.failure)
  dispose = render(
    () => (
      <>
        <ConversationConnectionNotice
          state={conversationConnection({
            stream: stream(),
            refreshFailed: false,
            historyShown: true,
          })}
          graceMs={10}
          onRetry={() => undefined}
        />
        <MessageComposer
          agents={[]}
          artifacts={[]}
          channelId="channel-1"
          draft={draft()}
          onDraftChange={setDraft}
          retained={options.retained}
          retainedFailure={failure()}
          onSubmit={async (submission) => {
            sent.push(submission)
            setFailure(undefined)
          }}
        />
      </>
    ),
    root
  )
  return { root, sent, setFailure, setStream }
}

async function dropAndRestore(view: ReturnType<typeof mount>) {
  const before = reconnectToasts().length
  view.setStream('reconnecting')
  await wait(30)
  // The drop is told in a toast; the composer keeps its place and its draft.
  expect(reconnectToasts()).toHaveLength(before + 1)
  view.setStream('live')
  await wait(30)
  expect(reconnectToasts()).toHaveLength(before + 1)
}

test('an unsent draft stays in the composer across a reconnect and is never sent by it', async () => {
  const view = mount({})
  await wait(0)
  expect(field()?.value).toBe(unsent.bodyText)

  await dropAndRestore(view)
  await dropAndRestore(view)

  expect(view.sent).toHaveLength(0)
  expect(field()?.value).toBe(unsent.bodyText)

  // Only the person's own send submits it, once.
  send(view.root)
  await wait(0)
  expect(view.sent.map((submission) => submission.bodyText)).toEqual([unsent.bodyText])
})

test('a message refused while offline waits through the reconnect and is retried only on send, with its key', async () => {
  const refusal = 'Not sent. Connect one of your machines to send messages. Your draft is kept.'
  clearRecordedToasts()
  const view = mount({ retained: unsent, failure: refusal })
  await wait(0)
  // The refusal is a toast, not a row above the composer.
  expect(recordedTitles()).toEqual([refusal])
  expect(document.querySelector('[data-slot="composer-notices"]')?.textContent ?? '').not.toContain(
    refusal
  )

  view.setStream('reconnecting')
  await wait(30)
  view.setStream('live')
  // The refusal reason may clear once the machine is back; that still sends nothing.
  view.setFailure(undefined)
  flush()
  await wait(30)

  expect(view.sent).toHaveLength(0)
  expect(field()?.value).toBe(unsent.bodyText)

  send(view.root)
  await wait(0)
  expect(view.sent).toHaveLength(1)
  expect(view.sent[0]!.idempotencyKey).toBe('unsent-key')
})
