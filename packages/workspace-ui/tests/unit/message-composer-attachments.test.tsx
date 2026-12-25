import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ArtifactSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush, Show } = await import('solid-js')
const { MessageComposer } = await import('../../src/message-composer')
const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { workspaceStore } = await import('@adea-ai/state')
type ComposerSubmission = import('../../src/message-composer').ComposerSubmission

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
  // What is typed or attached belongs to one workspace: a switch clears it.
  workspaceStore.getState().switchWorkspace(null)
  workspaceStore.setState({ drafts: {} })
  flush()
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const buttonNamed = (label: string) =>
  [...document.querySelectorAll('button')].find(
    (candidate) => candidate.getAttribute('aria-label') === label
  )
const menu = () => document.querySelector('[role="group"][aria-label="Attach Artifact"]')
const option = (name: string) =>
  [...(menu()?.querySelectorAll('button') ?? [])].find((candidate) =>
    candidate.textContent?.includes(name)
  )
const chips = () => [
  ...document.querySelectorAll('[aria-label="Selected attachments"] [data-slot="attachment"]'),
]

function artifact(overrides: Partial<ArtifactSummary>): ArtifactSummary {
  return {
    availability: 'available',
    deletionState: 'active',
    mediaType: 'text/markdown',
    sizeBytes: 512,
    ...overrides,
  } as ArtifactSummary
}

const artifacts = [
  artifact({ id: 'artifact-brief', filename: 'launch-brief.md' }),
  artifact({ id: 'artifact-notes', filename: 'notes.txt', mediaType: 'text/plain' }),
  artifact({ id: 'artifact-pending', filename: 'render.png', availability: 'pending' }),
]

function mount(submissions: ComposerSubmission[]) {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => {
    const [draft, setDraft] = createSignal('With notes')
    return (
      <MessageComposer
        agents={[]}
        artifacts={artifacts}
        channelId="channel-1"
        draft={draft()}
        onDraftChange={setDraft}
        onSubmit={async (submission) => {
          submissions.push(submission)
        }}
      />
    )
  }, root)
  return root
}

test('Artifacts are attached from the menu and shown as removable Attachment chips', async () => {
  const submissions: ComposerSubmission[] = []
  const root = mount(submissions)
  buttonNamed('Attach an Artifact')!.click()
  flush()
  expect(menu()).not.toBeNull()
  expect(root.querySelector('input[type="checkbox"]')).toBeNull()
  expect(option('render.png')?.disabled).toBe(true)
  expect(option('render.png')?.textContent).toContain('Pending')

  option('launch-brief.md')!.click()
  flush()
  option('notes.txt')!.click()
  flush()
  expect(option('launch-brief.md')?.getAttribute('aria-pressed')).toBe('true')
  expect(chips().map((chip) => chip.getAttribute('data-variant'))).toEqual(['chip', 'chip'])
  expect(chips().map((chip) => chip.getAttribute('data-status'))).toEqual(['ready', 'ready'])
  expect(chips()[0]?.textContent).toContain('launch-brief.md')
  expect(chips()[0]?.textContent).toContain('512 B')
  expect(buttonNamed('2 Artifacts attached, add an Artifact')).toBeDefined()

  buttonNamed('Remove launch-brief.md')!.click()
  flush()
  expect(chips().map((chip) => chip.textContent)).toEqual([expect.stringContaining('notes.txt')])
  expect(option('launch-brief.md')?.getAttribute('aria-pressed')).toBe('false')

  // Selecting an attached Artifact again in the menu detaches it too.
  option('notes.txt')!.click()
  flush()
  expect(chips()).toHaveLength(0)
  expect(root.querySelector('[aria-label="Selected attachments"]')).toBeNull()

  option('notes.txt')!.click()
  flush()
  root
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
  await settle()
  expect(submissions).toHaveLength(1)
  expect(submissions[0]).toMatchObject({ artifactIds: ['artifact-notes'], bodyText: 'With notes' })
  expect(chips()).toHaveLength(0)
})

const submitForm = () =>
  document
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
const chipNames = () => chips().map((chip) => chip.querySelector('[title]')?.getAttribute('title'))
const attach = (name: string) => {
  if (!menu()) {
    ;[...document.querySelectorAll('button')]
      .find((button) =>
        /Attach an Artifact|add an Artifact/.test(button.getAttribute('aria-label') ?? '')
      )!
      .click()
    flush()
  }
  option(name)!.click()
  flush()
}

/** One composer that follows the open conversation, as the conversation surface keeps it. */
function mountFollowing(
  onSubmit: (submission: ComposerSubmission, channelId: string) => Promise<void>,
  opening?: Readonly<{ channelId: string; submission: ComposerSubmission }>,
  shown: readonly ArtifactSummary[] = artifacts
) {
  const [channelId, setChannelId] = createSignal('channel-1')
  const [drafts, setDrafts] = createSignal<Record<string, string>>({
    'channel-1': 'For one',
    'channel-2': 'For two',
  })
  const [retained, setRetained] = createSignal(opening)
  const [open, setOpen] = createSignal(true)
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <Show when={open()}>
        <MessageComposer
          agents={[]}
          artifacts={shown}
          channelId={channelId()}
          draft={drafts()[channelId()] ?? ''}
          onDraftChange={(value) => setDrafts((all) => ({ ...all, [channelId()]: value }))}
          onSubmit={(submission) => onSubmit(submission, channelId())}
          retained={retained()?.channelId === channelId() ? retained()?.submission : undefined}
        />
      </Show>
    ),
    root
  )
  return {
    show: (id: string) => {
      setChannelId(id)
      flush()
    },
    /** Leaves the conversation for another page, such as New conversation, and comes back. */
    leave: () => {
      setOpen(false)
      flush()
    },
    comeBack: () => {
      setOpen(true)
      flush()
    },
    settleOpening: () => {
      setRetained(undefined)
      flush()
    },
  }
}

test('an Artifact attached in one conversation is not attached, or sent, in another', async () => {
  const sent: [string, readonly string[]][] = []
  const view = mountFollowing(async (submission, channelId) => {
    sent.push([channelId, submission.artifactIds])
  })
  attach('launch-brief.md')
  view.show('channel-2')
  expect(chipNames()).toEqual([])
  attach('notes.txt')

  // Each conversation keeps its own, like its draft text.
  view.show('channel-1')
  expect(chipNames()).toEqual(['launch-brief.md'])
  view.show('channel-2')
  expect(chipNames()).toEqual(['notes.txt'])
  submitForm()
  await settle()
  await settle()
  expect(sent).toEqual([['channel-2', ['artifact-notes']]])
  expect(chipNames()).toEqual([])
  view.show('channel-1')
  expect(chipNames()).toEqual(['launch-brief.md'])
})

test('an Artifact attached while a message is on its way stays for the next one', async () => {
  const { promise: gate, resolve: release } = Promise.withResolvers<void>()
  mountFollowing(() => gate)
  attach('launch-brief.md')
  submitForm()
  await settle()
  attach('notes.txt')
  release()
  await settle()
  await settle()
  expect(chipNames()).toEqual(['notes.txt'])
})

test('a new conversation’s opening attachments leave the composer once its message is sent', async () => {
  const opening = {
    channelId: 'channel-1',
    submission: {
      artifactIds: ['artifact-brief'],
      bodyText: 'Plan the launch',
      idempotencyKey: 'opening-key',
      mentions: [],
    },
  }
  const view = mountFollowing(async () => undefined, opening)
  await settle()
  expect(chipNames()).toEqual(['launch-brief.md'])
  attach('notes.txt')
  view.settleOpening()
  await settle()
  expect(chipNames()).toEqual(['notes.txt'])
})

test('an opening settled while another conversation is shown leaves nothing attached behind', async () => {
  const opening = {
    channelId: 'channel-1',
    submission: {
      artifactIds: ['artifact-brief'],
      bodyText: 'Plan the launch',
      idempotencyKey: 'opening-key',
      mentions: [],
    },
  }
  const view = mountFollowing(async () => undefined, opening)
  await settle()
  view.show('channel-2')
  expect(chipNames()).toEqual([])
  view.settleOpening()
  view.show('channel-1')
  await settle()
  expect(chipNames()).toEqual([])
})

test('an attached Artifact is still there after leaving the conversation’s page and coming back', async () => {
  const sent: (readonly string[])[] = []
  const view = mountFollowing(async (submission) => {
    sent.push(submission.artifactIds)
  })
  attach('launch-brief.md')
  view.leave()
  expect(chipNames()).toEqual([])
  view.comeBack()
  expect(document.querySelector('textarea')?.value).toBe('For one')
  expect(chipNames()).toEqual(['launch-brief.md'])
  submitForm()
  await settle()
  await settle()
  expect(sent).toEqual([['artifact-brief']])
  view.leave()
  view.comeBack()
  expect(chipNames()).toEqual([])
})

test('an opening settled while its page is closed leaves nothing attached behind', async () => {
  const view = mountFollowing(async () => undefined, {
    channelId: 'channel-1',
    submission: {
      artifactIds: ['artifact-brief'],
      bodyText: 'Plan the launch',
      idempotencyKey: 'opening-key',
      mentions: [],
    },
  })
  await settle()
  expect(chipNames()).toEqual(['launch-brief.md'])
  view.leave()
  view.settleOpening()
  view.comeBack()
  await settle()
  expect(chipNames()).toEqual([])
})

test('a message takes up to 64 Artifacts, and picking another says so', async () => {
  const many = Array.from({ length: 65 }, (_, index) =>
    artifact({ id: `artifact-${index}`, filename: `file-${index}.md` })
  )
  mountFollowing(async () => undefined, undefined, many)
  workspaceStore
    .getState()
    .changeDraftAttachments('channel-1', () => many.slice(0, 64).map(({ id }) => id))
  flush()
  clearRecordedToasts()
  attach('file-64.md')
  await settle()
  expect(chips()).toHaveLength(64)
  expect(recordedTitles()).toEqual(['A message can carry up to 64 Artifacts. Remove one first.'])
  // Room again: it is attached.
  attach('file-0.md')
  attach('file-64.md')
  expect(chips()).toHaveLength(64)
  expect(chipNames()).toContain('file-64.md')
})

test('what was attached is still there after the app starts again', () => {
  const view = mountFollowing(async () => undefined)
  attach('launch-brief.md')
  view.leave()
  // Only the saved record comes back.
  workspaceStore.setState({ draftAttachments: {} })
  view.comeBack()
  expect(chipNames()).toEqual(['launch-brief.md'])
})
