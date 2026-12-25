import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ArtifactSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { until } = await import('./until')
const { render } = await import('@solidjs/web')
const { createSignal, Show } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { artifactQueryKeys } = await import('@adea-ai/data')
const { ArtifactDetail, OpenArtifact } = await import('../../src/artifact-detail')

let dispose: (() => void) | undefined
// The log is shared by every file in the process, so another file's toasts may still be in it.
beforeEach(() => clearRecordedToasts())
afterEach(() => {
  dispose?.()
  dispose = undefined
  clearRecordedToasts()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const noop = () => undefined
const title = () => document.querySelector('#artifact-title')?.textContent
const opening = () => document.querySelector('[role="progressbar"]') !== null
const brief = {
  availability: 'available',
  deletionState: 'active',
  filename: 'launch-brief.md',
  id: 'artifact-brief',
  mediaType: 'text/markdown',
  sizeBytes: 2048,
} as ArtifactSummary

function open(read: () => Promise<readonly ArtifactSummary[]>, listed: ArtifactSummary[] = []) {
  const [artifactId, setArtifactId] = createSignal<string | undefined>(brief.id)
  const [artifacts, setArtifacts] = createSignal<readonly ArtifactSummary[]>(listed)
  const queryClient = new QueryClient()
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <Show when={artifactId()}>
          {(id) => (
            <OpenArtifact
              artifactId={id()}
              artifacts={artifacts()}
              client={{ listArtifactsByIds: read } as never}
              dismiss={() => setArtifactId(undefined)}
              openTask={noop}
              workspaceId="w"
            />
          )}
        </Show>
      </QueryClientProvider>
    ),
    document.body
  )
  return { artifactId, queryClient, setArtifacts, setArtifactId }
}

test('an Artifact the list does not hold is read on its own, with something shown meanwhile', async () => {
  const { promise, resolve } = Promise.withResolvers<readonly ArtifactSummary[]>()
  open(() => promise)
  await until(opening, 'the opening state')
  resolve([brief])
  await until(() => title() === 'launch-brief.md', 'the Artifact')
  expect(recordedTitles()).toEqual([])
})

test('a failed read says so, and the Artifact does not open by itself later', async () => {
  let online = false
  const view = open(async () => {
    if (!online) throw new Error('offline')
    return [brief]
  })
  await until(() => view.artifactId() === undefined, 'the failed Artifact to close')
  expect(recordedTitles()).toEqual(['The Artifact could not be opened. Try again.'])
  view.setArtifacts([brief])
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(title()).toBeUndefined()
  // Trying again reads again.
  online = true
  view.setArtifacts([])
  view.setArtifactId(brief.id)
  await until(() => title() === 'launch-brief.md', 'the Artifact on the second try')
})

test('an Artifact deleted while it is open says so and closes', async () => {
  let readable: readonly ArtifactSummary[] = [brief]
  const view = open(async () => readable)
  await until(() => title() === 'launch-brief.md', 'the Artifact')
  readable = []
  await view.queryClient.invalidateQueries({ queryKey: artifactQueryKeys.all('w') })
  await until(() => view.artifactId() === undefined, 'the deleted Artifact to close')
  expect(recordedTitles()).toEqual(['This Artifact was deleted, or you no longer have access.'])
})

test('one deleted from the list while it is open says so too', async () => {
  const view = open(async () => [], [brief])
  await until(() => title() === 'launch-brief.md', 'the Artifact')
  view.setArtifacts([])
  await until(() => view.artifactId() === undefined, 'the deleted Artifact to close')
  expect(recordedTitles()).toEqual(['This Artifact was deleted, or you no longer have access.'])
})

const detailLines = (overrides: Partial<ArtifactSummary>) => {
  dispose?.()
  document.body.innerHTML = ''
  dispose = render(
    () => <ArtifactDetail artifact={{ ...brief, ...overrides }} dismiss={noop} openTask={noop} />,
    document.body
  )
  return [...document.querySelectorAll('p')].map((line) => line.textContent)
}

test('the details say in words whether the Artifact can be used', () => {
  expect(detailLines({})).toContain('Available')
  expect(detailLines({ availability: 'quarantined' })).toContain('Quarantined')
  expect(detailLines({ deletionState: 'deleted' })).toContain('Deleted')
})

test('the size reads right for a file of one byte', () => {
  expect(detailLines({ sizeBytes: 1 })).toContain('1 byte')
  expect(detailLines({ sizeBytes: 0 })).toContain('0 bytes')
  expect(detailLines({ sizeBytes: 2048 })).toContain('2,048 bytes')
})
