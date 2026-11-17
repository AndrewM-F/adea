// The Files tab re-reads the changed files when the head moves, not on every
// summary re-read. Each mutation re-reads the summary, and a fresh summary was a
// new read source even with the same head, so the files list was fetched from
// the provider again and every diff rebuilt. The DOM is registered before the
// components load because Solid's browser build decides what it is when it is
// imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { createSignal, Suspense } = await import('solid-js')
const { PullRequestDetail } = await import('../src/source-control-app/components/pr-detail')

afterAll(() => GlobalRegistrator.unregister())

const settle = async () => {
  for (let index = 0; index < 6; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const NOW = '2026-11-13T00:00:00.000Z'

const summaryAt = (head: string) => ({
  id: 'gh:acme/widgets#7',
  repoId: 'repo-1',
  number: 7,
  title: 'Add widget support',
  url: 'https://github.com/acme/widgets/pull/7',
  state: 'open',
  draft: false,
  author: { login: 'dana', kind: 'user' },
  headRef: 'dana/widgets',
  headSha: head,
  baseRef: 'main',
  crossRepository: false,
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  commitCount: 1,
  labels: [],
  assignees: [],
  requestedReviewers: [],
  reviews: [],
  mergeable: 'mergeable',
  mergeState: 'clean',
  checks: { state: 'success', passing: 1, failing: 0, running: 0, skipped: 0, total: 1 },
  mergeMethods: ['merge'],
  autoMergeAllowed: true,
  viewerCanUpdateBranch: true,
  linkedIssues: [],
  createdAt: NOW,
  updatedAt: NOW,
  observedAt: NOW,
})

const stateFor = (client: object) => ({
  client,
  openPulls: () => [],
  // A fresh view per read, as a re-linked session gives.
  link: (pr: object) => ({ ...pr, authorIsAgent: false }),
  absorb: () => {},
  preferences: () => ({ details: {}, diffLayout: 'unified', deleteBranch: false }),
  setPreferences: () => {},
  setRoute: () => {},
  viewerFor: () => 'sam',
  account: () => ({ status: 'loading' }),
  tick: () => Date.parse(NOW),
  storage: {
    loadViewed: () => new Set<string>(),
    saveViewed: () => {},
    loadDraft: () => undefined,
    saveDraft: () => {},
  },
})

test('a summary re-read with the same head does not re-read the files', async () => {
  let head = 'sha-1'
  let fileReads = 0
  const summary = () => summaryAt(head)
  const client = {
    summary: async () => summary(),
    timeline: async () => [],
    files: async () => {
      fileReads += 1
      return []
    },
  }
  const state = stateFor(client)
  const [revision, setRevision] = createSignal(0)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <PullRequestDetail
        pullRequestId="gh:acme/widgets#7"
        repoId="repo-1"
        tab="files"
        revision={revision()}
        state={state as never}
        actions={{ notify: () => {} } as never}
        onTab={() => {}}
      />
    ),
    host
  )
  await settle()
  expect(fileReads).toBe(1)

  setRevision(1)
  await settle()
  expect(fileReads).toBe(1)

  head = 'sha-2'
  setRevision(2)
  await settle()
  expect(fileReads).toBe(2)

  dispose()
  host.remove()
})

// The app polls by bumping `revision`, which re-reads the summary and timeline. The app has no
// Suspense boundary of its own, so each re-read suspended the view's boundary: the whole detail was
// swapped for the loading state and back, losing the reader's scroll position, and a new head
// (a push) did the same through the files read.
test('a revision bump or a new head never suspends the detail', async () => {
  let head = 'sha-1'
  let summaryReads = 0
  const client = {
    summary: async () => {
      summaryReads += 1
      return summaryAt(head)
    },
    timeline: async () => [],
    files: async () => [],
  }
  const [revision, setRevision] = createSignal(0)
  let fallbacks = 0
  const Fallback = () => {
    fallbacks += 1
    return <p>Loading</p>
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <Suspense fallback={<Fallback />}>
        <div data-view="">
          <PullRequestDetail
            pullRequestId="gh:acme/widgets#7"
            repoId="repo-1"
            tab="files"
            revision={revision()}
            state={stateFor(client) as never}
            actions={{ notify: () => {} } as never}
            onTab={() => {}}
          />
        </div>
      </Suspense>
    ),
    host
  )
  await settle()
  const shownBefore = fallbacks
  const view = host.querySelector<HTMLElement>('[data-view]')!
  const detail = view.firstElementChild
  expect(detail).not.toBeNull()
  view.scrollTop = 300

  setRevision(1)
  await settle()
  head = 'sha-2'
  setRevision(2)
  await settle()

  expect(summaryReads).toBe(3)
  expect(fallbacks).toBe(shownBefore)
  expect(host.querySelector('[data-view]')).toBe(view)
  expect(view.firstElementChild).toBe(detail)
  expect(view.scrollTop).toBe(300)

  dispose()
  host.remove()
})

// Opening a pull request is the detail's first read, and opening another one from the same route
// (the detail is not remounted) a read for another source. Both used to suspend the view's
// boundary; the detail shows its own loading rows instead.
test('opening a pull request, or another one, never suspends the view', async () => {
  const reads: string[] = []
  const client = {
    summary: async (id: string) => {
      reads.push(id)
      await new Promise((resolve) => setTimeout(resolve, 0))
      return { ...summaryAt('sha-1'), id }
    },
    timeline: async () => [],
    files: async () => [],
  }
  const [id, setId] = createSignal('gh:acme/widgets#7')
  let fallbacks = 0
  const Fallback = () => {
    fallbacks += 1
    return <p>Loading</p>
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <Suspense fallback={<Fallback />}>
        <div data-view="">
          <PullRequestDetail
            pullRequestId={id()}
            repoId="repo-1"
            tab="conversation"
            revision={0}
            state={stateFor(client) as never}
            actions={{ notify: () => {} } as never}
            onTab={() => {}}
          />
        </div>
      </Suspense>
    ),
    host
  )
  await settle()
  const view = host.querySelector<HTMLElement>('[data-view]')!
  view.scrollTop = 300
  setId('gh:acme/widgets#8')
  await Promise.resolve()
  expect(host.textContent).not.toContain('Add widget support')
  await settle()

  expect(reads).toEqual(['gh:acme/widgets#7', 'gh:acme/widgets#8'])
  expect(fallbacks).toBe(0)
  expect(host.querySelector('[data-view]')).toBe(view)
  expect(view.scrollTop).toBe(300)
  expect(host.textContent).toContain('Add widget support')

  dispose()
  host.remove()
})
