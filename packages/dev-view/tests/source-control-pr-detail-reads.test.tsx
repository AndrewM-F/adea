// The Files tab re-reads the changed files when the head moves, not on every
// summary re-read. Each mutation re-reads the summary, and a fresh summary was a
// new read source even with the same head, so the files list was fetched from
// the provider again and every diff rebuilt. The DOM is registered before the
// components load because Solid's browser build decides what it is when it is
// imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, Loading } = await import('solid-js')
const { PullRequestDetail } = await import('../src/source-control-app/components/pr-detail')
const { promisesSettled, until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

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

/** Typed comments by pull request and thread, as the app's storage keeps them. */
function commentStore() {
  const typed = new Map<string, string>()
  return {
    loadComment: (id: string, thread = '') => typed.get(`${id} ${thread}`) ?? '',
    saveComment: (id: string, text: string, thread = '') => void typed.set(`${id} ${thread}`, text),
  }
}

const comments = commentStore()

const stateFor = (client: object) => ({
  client,
  openPulls: () => [],
  pulls: () => new Map([['repo-1', { more: false }]]),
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
    ...comments,
  },
})

test('a summary re-read with the same head does not re-read the files', async () => {
  let head = 'sha-1'
  let fileReads = 0
  let summaryReads = 0
  const client = {
    summary: async () => {
      summaryReads += 1
      return summaryAt(head)
    },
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
  await until(() => fileReads === 1, 'the first files read')

  setRevision(1)
  await until(() => summaryReads === 2, 'the summary re-read')
  // A files read the re-read started would follow it through promises alone.
  await promisesSettled()
  expect(fileReads).toBe(1)

  head = 'sha-2'
  setRevision(2)
  await until(() => fileReads === 2, 'the files read for the new head')

  dispose()
  host.remove()
})

// Regression: the sync read only the lists, so an open pull request kept saying that its checks
// ran, under "Synced just now", until it was closed and opened again.
test('an open pull request follows what the sync found', async () => {
  const running = { state: 'pending', passing: 0, failing: 0, running: 1, skipped: 0, total: 1 }
  let current: ReturnType<typeof summaryAt> = { ...summaryAt('sha-1'), checks: running }
  const reads = { summary: 0, timeline: 0 }
  const client = {
    summary: async () => {
      reads.summary += 1
      return current
    },
    timeline: async () => {
      reads.timeline += 1
      return []
    },
  }
  const [rows, setRows] = createSignal<readonly object[]>([current])
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <PullRequestDetail
        pullRequestId="gh:acme/widgets#7"
        repoId="repo-1"
        tab="conversation"
        revision={0}
        state={{ ...stateFor(client), openPulls: rows } as never}
        actions={{ notify: () => {} } as never}
        onTab={() => {}}
      />
    ),
    host
  )
  await until(() => host.textContent!.includes('0 passing, 1 running'), 'the running check')
  await promisesSettled()
  expect(reads).toEqual({ summary: 1, timeline: 1 })

  // A sync that found nothing new asks for nothing, nor does a row older than what is shown.
  setRows([{ ...current }])
  setRows([{ ...current, updatedAt: '2026-11-12T00:00:00.000Z' }])
  await promisesSettled()
  expect(reads).toEqual({ summary: 1, timeline: 1 })

  current = summaryAt('sha-1')
  setRows([{ ...current }])
  await until(() => host.textContent!.includes('1 of 1 passing'), 'the finished check')
  setRows([{ ...current }])
  await promisesSettled()
  expect(reads).toEqual({ summary: 2, timeline: 2 })

  // Merged elsewhere: its row leaves the list of open ones.
  current = { ...summaryAt('sha-1'), state: 'merged' }
  setRows([])
  await until(() => host.textContent!.includes('This pull request is merged'), 'the merge')
  await promisesSettled()
  expect(reads).toEqual({ summary: 3, timeline: 3 })

  dispose()
  host.remove()
})

// The app polls by bumping `revision`, which re-reads the summary and timeline. The app has no
// Loading boundary of its own, so each re-read suspended the view's boundary: the whole detail was
// swapped for the loading state and back, losing the reader's scroll position, and a new head
// (a push) did the same through the files read.
test('a revision bump or a new head never suspends the detail', async () => {
  let head = 'sha-1'
  let summaryReads = 0
  let fileReads = 0
  const client = {
    summary: async () => {
      summaryReads += 1
      return summaryAt(head)
    },
    timeline: async () => [],
    files: async () => {
      fileReads += 1
      return []
    },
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
      <Loading fallback={<Fallback />}>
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
      </Loading>
    ),
    host
  )
  await until(
    () => fileReads === 1 && host.textContent!.includes('Add widget support'),
    'the detail'
  )
  const shownBefore = fallbacks
  const view = host.querySelector<HTMLElement>('[data-view]')!
  const detail = view.firstElementChild
  expect(detail).not.toBeNull()
  view.scrollTop = 300

  setRevision(1)
  await until(() => summaryReads === 2, 'the polled summary re-read')
  head = 'sha-2'
  setRevision(2)
  await until(() => summaryReads === 3 && fileReads === 2, 'the reads for the new head')
  // Swapping in the fallback would be part of the same promise work.
  await promisesSettled()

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
      <Loading fallback={<Fallback />}>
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
      </Loading>
    ),
    host
  )
  const shown = () => host.textContent!.includes('Add widget support')
  await until(shown, 'the first pull request')
  const view = host.querySelector<HTMLElement>('[data-view]')!
  view.scrollTop = 300
  setId('gh:acme/widgets#8')
  await Promise.resolve()
  expect(shown()).toBe(false)
  await until(shown, 'the second pull request')

  expect(reads).toEqual(['gh:acme/widgets#7', 'gh:acme/widgets#8'])
  expect(fallbacks).toBe(0)
  expect(host.querySelector('[data-view]')).toBe(view)
  expect(view.scrollTop).toBe(300)

  dispose()
  host.remove()
})

// Every merge dock button is disabled while one runs, and the outcome can remove the one pressed:
// both dropped focus on the page.
test('the keyboard keeps its place through a merge dock action', async () => {
  let current = { ...summaryAt('sha-1'), state: 'closed', draft: false }
  const held = Promise.withResolvers<void>()
  const client = {
    summary: async () => current,
    timeline: async () => [],
    update: async () => {
      await held.promise
      current = { ...current, state: 'open' }
    },
  }
  const state = { ...stateFor(client), preferences: () => ({ details: {} }) }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <PullRequestDetail
        pullRequestId="gh:acme/widgets#7"
        repoId="repo-1"
        tab="conversation"
        revision={0}
        state={state as never}
        actions={{ notify: () => {} } as never}
        onTab={() => {}}
      />
    ),
    host
  )
  const button = (start: string) =>
    [...host.querySelectorAll('button')].find((entry) =>
      entry.textContent!.trim().startsWith(start)
    )
  await until(() => button('Reopen') !== undefined, 'the closed pull request')
  button('Reopen')!.focus()
  button('Reopen')!.click()
  await until(() => button('Reopen')!.disabled, 'the action to run')
  held.resolve()
  await until(() => button('Reopen') === undefined, 'the reopened pull request')
  await until(() => document.activeElement?.tagName === 'H1', 'focus on the title')
  dispose()
  host.remove()
})

const commentButton = () =>
  [...document.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === 'Comment')

/** A detail whose tab and pull request the test changes, as the app's route does. */
function openDetail(client: object, notify: (text: string) => void = () => {}) {
  const [tab, setTab] = createSignal<'conversation' | 'files'>('conversation')
  const [id, setId] = createSignal('gh:acme/widgets#7')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <PullRequestDetail
        pullRequestId={id()}
        repoId="repo-1"
        tab={tab()}
        revision={0}
        state={stateFor(client) as never}
        actions={{ notify } as never}
        onTab={() => {}}
      />
    ),
    host
  )
  const field = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]')
  return {
    host,
    setTab,
    setId,
    field,
    type(text: string) {
      field()!.value = text
      field()!.dispatchEvent(new Event('input', { bubbles: true }))
    },
    async post() {
      await until(() => commentButton()?.disabled === false, 'the Comment button')
      commentButton()!.click()
    },
    close() {
      dispose()
      host.remove()
    },
  }
}

const detailReads = {
  summary: async (id: string) => ({ ...summaryAt('sha-1'), id, title: `Title of ${id}` }),
  timeline: async () => [],
  files: async () => [],
}

test('a half-typed comment survives a look at the files, and stays with its pull request', async () => {
  // Regression: opening Files changed threw the comment away, and opening another pull request
  // from the search carried it over there, one Enter away from being posted on the wrong one.
  const view = openDetail(detailReads)
  await until(() => view.field() !== null, 'the comment field')
  view.type('half a thought')

  view.setTab('files')
  await until(() => view.field() === null, 'the Files tab')
  view.setTab('conversation')
  await until(() => view.field() !== null, 'the comment field again')
  expect(view.field()!.value).toBe('half a thought')

  view.setId('gh:acme/widgets#8')
  await until(() => view.host.textContent!.includes('Title of gh:acme/widgets#8'), 'the other one')
  expect(view.field()!.value).toBe('')
  view.setId('gh:acme/widgets#7')
  await until(() => view.host.textContent!.includes('Title of gh:acme/widgets#7'), 'the first one')
  expect(view.field()!.value).toBe('half a thought')
  view.type('')
  view.close()
})

test('a comment that lands or fails after its pull request was left goes nowhere else', async () => {
  const posts: PromiseWithResolvers<object>[] = []
  const notices: string[] = []
  const view = openDetail(
    {
      ...detailReads,
      comment: () => {
        const post = Promise.withResolvers<object>()
        posts.push(post)
        return post.promise
      },
    },
    (text) => notices.push(text)
  )
  await until(() => view.field() !== null, 'the comment field')
  view.type('for number seven')
  await view.post()
  await until(() => posts.length === 1, 'the post')
  view.setId('gh:acme/widgets#8')
  await until(() => view.host.textContent!.includes('Title of gh:acme/widgets#8'), 'the other one')
  posts[0]!.resolve({
    kind: 'comment',
    id: 'c-1',
    author: { login: 'sam', kind: 'user' },
    body: 'for number seven',
    createdAt: NOW,
  })
  await promisesSettled()
  expect(view.host.textContent).not.toContain('for number seven')

  // It was sent, so it is not offered again; one that failed is.
  view.setId('gh:acme/widgets#7')
  await until(() => view.host.textContent!.includes('Title of gh:acme/widgets#7'), 'the first one')
  expect(view.field()!.value).toBe('')
  view.type('second try')
  await view.post()
  await until(() => posts.length === 2, 'the second post')
  view.setTab('files')
  await until(() => view.field() === null, 'the Files tab')
  posts[1]!.reject(new Error('no network'))
  await until(() => notices.length === 1, 'the failure notice')
  view.setTab('conversation')
  await until(() => view.field() !== null, 'the comment field again')
  expect(view.field()!.value).toBe('second try')
  view.type('')
  view.close()
})

// An open thread is one of the rules GitLab blocks a merge on: with the last one resolved, the
// Merge button must not wait for the next sync.
test('resolving a thread re-reads a merge request that GitLab blocks', async () => {
  const thread = {
    kind: 'thread',
    id: 'abc12345',
    path: 'src/a.ts',
    side: 'right',
    resolved: false,
    outdated: false,
    comments: [{ id: '1', body: 'Why?', createdAt: NOW }],
    createdAt: NOW,
  }
  let resolved = false
  const view = openDetail(
    {
      ...detailReads,
      summary: async (id: string) => ({
        ...summaryAt('sha-1'),
        id,
        mergeState: resolved ? 'clean' : 'blocked',
      }),
      timeline: async () => [{ ...thread, resolved }],
      threadResolve: async () => {
        resolved = true
        return { ...thread, resolved }
      },
    },
    () => {}
  )
  view.setId('gl:acme/widgets!7')
  await until(() => view.host.textContent!.includes('once every requirement is met'), 'the block')
  ;[...view.host.querySelectorAll('button')]
    .find((button) => button.textContent!.includes('Resolve conversation'))!
    .click()
  await until(() => view.host.textContent!.includes('Every requirement is met'), 'the merge')
  view.close()
})

// In a narrow window the details lie over the pull request, and the header's button and the
// panel's own take turns: each press removed the button that was pressed.
test('the details button keeps the keyboard when the panel covers it', async () => {
  const RealObserver = globalThis.ResizeObserver
  const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')!
  globalThis.ResizeObserver = class {
    constructor(private readonly measure: () => void) {}
    observe() {
      queueMicrotask(this.measure)
    }
    unobserve() {}
    disconnect() {}
  } as never
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 300,
  })
  const client = { summary: async () => summaryAt('sha-1'), timeline: async () => [] }
  const state = stateFor(client)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <PullRequestDetail
        pullRequestId="gh:acme/widgets#7"
        repoId="repo-1"
        tab="conversation"
        revision={0}
        state={state as never}
        actions={{ notify: () => {} } as never}
        onTab={() => {}}
      />
    ),
    host
  )
  const toggle = (name: string) => host.querySelector<HTMLElement>(`[aria-label="${name}"]`)
  try {
    await until(() => toggle('Show details panel') !== null, 'the pull request')
    await promisesSettled()
    toggle('Show details panel')!.focus()
    toggle('Show details panel')!.click()
    await until(() => toggle('Hide details panel') !== null, 'the details')
    await promisesSettled()
    expect(host.querySelector('[data-overlay]')).not.toBeNull()
    expect(document.activeElement === toggle('Hide details panel')).toBe(true)
    toggle('Hide details panel')!.click()
    await promisesSettled()
    expect(document.activeElement === toggle('Show details panel')).toBe(true)
  } finally {
    dispose()
    host.remove()
    globalThis.ResizeObserver = RealObserver
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', width)
  }
})
