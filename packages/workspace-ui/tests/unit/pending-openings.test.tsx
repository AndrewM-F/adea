import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createEffect, createRoot, createSignal, flush, Show } = await import('solid-js')
const { MessageComposer } = await import('../../src/message-composer')
const { createPendingOpenings, openingRetryDraft } = await import('../../src/pending-openings')
const { keptOpenings } = await import('../../src/composer-keep')
const { workspaceStore } = await import('@adea-ai/state')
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

const opening: ComposerSubmission = {
  artifactIds: ['artifact-notes'],
  bodyText: 'Plan the launch',
  idempotencyKey: 'opening-key',
  mentions: [],
}

test('an opening is offered once, kept while unacknowledged, and forgotten once settled', () => {
  // The model lives in a root; its writes come from the sends that drive it, outside it.
  const { openings, dispose: done } = createRoot((disposeRoot) => ({
    openings: createPendingOpenings(),
    dispose: disposeRoot,
  }))
  openings.start({ channelId: 'c1', submission: opening })
  flush()
  expect(openings.toSend('c1')).toMatchObject({ submission: opening })
  expect(openings.retained('c1')).toBeUndefined()
  expect(openings.unacknowledged('c1')).toBeUndefined()
  openings.taken('c1')
  flush()
  expect(openings.toSend('c1')).toBeUndefined()
  expect(openings.retained('c1')).toBe(opening)
  expect(openings.unacknowledged('c1')).toMatchObject({ channelId: 'c1', submission: opening })
  expect(openings.retained('c2')).toBeUndefined()
  expect(openings.pending('c1')).toBe(true)
  // Its text is back in the composer: it keeps its key, and nothing waits for it.
  openings.returned('c1')
  openings.returned('c2')
  flush()
  expect(openings.pending('c1')).toBe(false)
  expect(openings.pending('c2')).toBe(false)
  expect(openings.retained('c1')).toBe(opening)
  openings.settle('c1')
  flush()
  expect(openings.retained('c1')).toBeUndefined()
  openings.start({ channelId: 'c3', submission: opening })
  openings.clear()
  flush()
  expect(openings.toSend('c3')).toBeUndefined()
  done()
})

test('sending another message leaves the openings, and whoever reads them, alone', () => {
  let read = 0
  const { openings, dispose: done } = createRoot((disposeRoot) => {
    const pending = createPendingOpenings()
    createEffect(
      () => pending.toSend('c1'),
      () => {
        read += 1
      }
    )
    return { openings: pending, dispose: disposeRoot }
  })
  flush()
  expect(read).toBe(1)
  // Neither conversation has an opening: taken and settled say nothing new.
  openings.taken('c1')
  openings.settle('c1')
  openings.settle('c2')
  flush()
  expect(read).toBe(1)
  done()
})

test('a failed opening survives the conversation view unmounting, and the retry reuses its key', async () => {
  const sent: ComposerSubmission[] = []
  const outcomes = ['ok']
  const root = document.createElement('div')
  document.body.append(root)
  const openings = createRoot(() => createPendingOpenings())
  // The first send happened in a view that has since unmounted: it was taken, and its answer was lost.
  openings.start({ channelId: 'c1', submission: opening })
  openings.taken('c1')
  flush()
  const [shown, setShown] = createSignal(false)
  const [draft, setDraft] = createSignal(opening.bodyText)
  dispose = render(
    () => (
      <Show when={shown()}>
        <MessageComposer
          agents={[]}
          artifacts={[]}
          channelId="c1"
          draft={draft()}
          onDraftChange={setDraft}
          retained={openings.retained('c1')}
          onRetainedSettled={() => openings.settle('c1')}
          onSubmit={async (submission) => {
            sent.push(submission)
            if (outcomes.shift() !== 'ok') throw new Error('response lost')
          }}
        />
      </Show>
    ),
    root
  )
  // Navigate back: a fresh conversation view and composer mount.
  setShown(true)
  await settle()
  root
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  expect(sent).toHaveLength(1)
  expect(sent[0]).toEqual(opening)
  expect(openings.retained('c1')).toBeUndefined()
})

test('a send that fails after switching away restores the text into its own draft for the retry', async () => {
  const sent: ComposerSubmission[] = []
  const root = document.createElement('div')
  document.body.append(root)
  const openings = createRoot(() => createPendingOpenings())
  const [drafts, setDrafts] = createSignal<Record<string, string>>({ c2: 'Note for B' })
  const [selected, setSelected] = createSignal('c1')
  openings.start({ channelId: 'c1', submission: opening })
  openings.taken('c1')
  flush()
  // The person switches to conversation B before A's send fails; the draft written is A's own.
  setSelected('c2')
  flush()
  const failed = (channelId: string) => {
    const retained = openings.retained(channelId)
    const draft = retained ? openingRetryDraft(drafts()[channelId] ?? '', retained) : undefined
    if (draft !== undefined) setDrafts((current) => ({ ...current, [channelId]: draft }))
  }
  failed('c1')
  flush()
  expect(drafts()).toEqual({ c1: 'Plan the launch', c2: 'Note for B' })
  // Back to A: a fresh composer with A's restored draft, nothing typed by hand.
  setSelected('c1')
  flush()
  dispose = render(
    () => (
      <MessageComposer
        agents={[]}
        artifacts={[]}
        channelId={selected()}
        draft={drafts()[selected()] ?? ''}
        onDraftChange={(value) => setDrafts((current) => ({ ...current, [selected()]: value }))}
        retained={openings.retained(selected())}
        onRetainedSettled={() => openings.settle(selected())}
        onSubmit={async (submission) => {
          sent.push(submission)
        }}
      />
    ),
    root
  )
  await settle()
  root
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  expect(sent).toEqual([opening])
  expect(openings.retained('c1')).toBeUndefined()
})

test('a failed opening never overwrites text written in its conversation since', () => {
  expect(openingRetryDraft('Edited meanwhile', opening)).toBeUndefined()
  expect(openingRetryDraft('  ', opening)).toBe('Plan the launch')
})

const draftOf = (channelId: string) => workspaceStore.snapshot().drafts[channelId] ?? ''

/** The workspace's opening messages over its drafts, as the shell wires them. */
function launch() {
  const openings = createRoot(() =>
    createPendingOpenings({
      saved: keptOpenings,
      giveBack: ({ channelId, submission }) => {
        const draft = openingRetryDraft(draftOf(channelId), submission)
        if (draft === undefined) return draftOf(channelId) === submission.bodyText
        workspaceStore.getState().setDraft(channelId, draft)
        return true
      },
    })
  )
  const type = (channelId: string, value: string) => {
    workspaceStore.getState().setDraft(channelId, value)
    if (!value.trim()) openings.emptied(channelId)
    flush()
  }
  return { openings, type }
}

test('an opening message still on its way when the app closed is back in its conversation', () => {
  const before = launch()
  before.openings.start({ channelId: 'crash', submission: opening })
  before.openings.taken('crash')
  flush()

  const after = launch()
  after.openings.restore()
  flush()
  expect(draftOf('crash')).toBe('Plan the launch')
  // Sending it again repeats the message the server may already hold.
  expect(after.openings.retained('crash')).toEqual(opening)

  after.openings.settle('crash')
  after.type('crash', '')
  const later = launch()
  later.openings.restore()
  flush()
  expect(draftOf('crash')).toBe('')
})

test('an opening message not sent before a workspace switch goes back to its draft', () => {
  const { openings } = launch()
  openings.start({ channelId: 'left', submission: opening })
  openings.clear()
  flush()
  expect(openings.toSend('left')).toBeUndefined()
  expect(draftOf('left')).toBe('Plan the launch')
  expect(openings.retained('left')).toEqual(opening)
})

test('an opening message that failed while something else was typed comes back after it', () => {
  const { openings, type } = launch()
  openings.start({ channelId: 'busy', submission: opening })
  openings.taken('busy')
  type('busy', 'Also check the budget')
  openings.failed('busy')
  flush()
  expect(draftOf('busy')).toBe('Also check the budget')

  type('busy', '')
  expect(draftOf('busy')).toBe('Plan the launch')
  // Deleting it is the person's choice: it does not come back again.
  type('busy', '')
  expect(draftOf('busy')).toBe('')
  expect(openings.retained('busy')).toBeUndefined()
})
