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
