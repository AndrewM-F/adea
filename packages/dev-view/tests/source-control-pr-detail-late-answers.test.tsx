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
const { createSignal, Show } = await import('solid-js')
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
    loadComment: () => '',
    saveComment: () => {},
  },
})

const button = (label: string) =>
  [...document.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === label)!

/** The detail on one of two pull requests, #7 first, with a switch to the other and back. */
async function openDetail(client: object, tab = 'conversation', storage: object = {}) {
  const absorbed: string[] = []
  const state = {
    pulls: () => new Map(),
    ...stateFor({
      summary: async (id: string) => summaryOf(id),
      timeline: async () => [],
      files: async () => [CHANGED_FILE],
      ...client,
    }),
    absorb: (pr: { id: string }) => absorbed.push(pr.id),
  }
  Object.assign(state.storage, storage)
  const notices: string[] = []
  const [route, setRoute] = createSignal<{ id: string } | undefined>({ id: 'gh:acme/widgets#7' })
  const [shownTab, setTab] = createSignal(tab)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <Show when={route()}>
        {(current) => (
          <PullRequestDetail
            pullRequestId={current().id}
            repoId="repo-1"
            tab={shownTab() as never}
            revision={0}
            state={state as never}
            actions={{ notify: (text: string) => notices.push(text) } as never}
            onTab={() => {}}
          />
        )}
      </Show>
    ),
    host
  )
  const title = () => host.querySelector('h1')?.textContent ?? ''
  const open = async (number: number) => {
    setRoute({ id: `gh:acme/widgets#${number}` })
    await until(() => title().includes(`Change ${number}`), `pull request ${number}`)
  }
  await open(7)
  return {
    host,
    title,
    open,
    setTab,
    absorbed,
    notices,
    /** Back to the inbox, which unmounts the detail. */
    leave: async () => {
      setRoute(undefined)
      await until(() => host.childElementCount === 0, 'the detail to close')
    },
    close: () => {
      dispose()
      host.remove()
    },
  }
}

const summaryOf = (id: string) => ({
  ...summaryAt('sha-1'),
  id,
  number: Number(id.split('#')[1]),
  title: `Change ${id.split('#')[1]}`,
  autoMerge: { method: 'merge' },
})

const CHANGED_FILE = {
  path: 'src/a.ts',
  status: 'modified',
  additions: 1,
  deletions: 0,
  patch: '@@ -1,1 +1,2 @@\n context\n+added',
}

// The detail is not remounted between two pull requests (a notification opens the second over the
// first), so an action still running when the person moves on lands under the other one.
test('an action that finishes after opening another pull request does not change that one', async () => {
  const cancelled = Promise.withResolvers<object>()
  let answering = true
  const view = await openDetail({
    // A re-read after the action would take a while on a real forge.
    summary: async (id: string) => (answering ? summaryOf(id) : new Promise(() => {})),
    autoMerge: () => cancelled.promise,
  })
  button('Cancel auto-merge').click()
  await view.open(8)
  view.absorbed.length = 0
  answering = false
  cancelled.resolve({ ...summaryOf('gh:acme/widgets#7'), title: 'Change 7, updated' })
  await until(() => view.absorbed.includes('gh:acme/widgets#7'), 'the finished action')
  await promisesSettled()
  expect(view.title()).toContain('Change 8')
  view.close()
})

/** Types into a field the way a person does. */
function type(field: HTMLInputElement | HTMLTextAreaElement, text: string) {
  field.value = text
  field.dispatchEvent(new Event('input', { bubbles: true }))
}
const commentBox = (host: Element) =>
  host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]')!

test('a comment that lands after opening another pull request does not show on that one', async () => {
  const posted = Promise.withResolvers<object>()
  const sentTo: string[] = []
  const view = await openDetail({
    comment: (id: string) => {
      sentTo.push(id)
      return posted.promise
    },
  })
  type(commentBox(view.host), 'Looks good')
  await until(() => !button('Comment').disabled, 'the comment button')
  button('Comment').click()
  await view.open(8)
  posted.resolve({
    kind: 'comment',
    id: 'comment-1',
    author: { login: 'sam', kind: 'user' },
    body: 'Looks good',
    createdAt: NOW,
  })
  await until(() => !commentBox(view.host).disabled, 'the comment to land')
  await promisesSettled()
  expect(sentTo).toEqual(['gh:acme/widgets#7'])
  expect(view.host.querySelector('.dev-scm-conversation')!.textContent).not.toContain('Looks good')
  expect(commentBox(view.host).value).toBe('')
  view.close()
})

test('an action that finishes after going back to the inbox reports what happened', async () => {
  const posted = Promise.withResolvers<object>()
  const cancelled = Promise.withResolvers<object>()
  const view = await openDetail({
    comment: () => posted.promise,
    autoMerge: () => cancelled.promise,
  })
  type(commentBox(view.host), 'Looks good')
  await until(() => !button('Comment').disabled, 'the comment button')
  button('Comment').click()
  button('Cancel auto-merge').click()
  await view.leave()
  posted.resolve({ kind: 'comment', id: 'c-1', body: 'Looks good', createdAt: NOW })
  cancelled.resolve(summaryOf('gh:acme/widgets#7'))
  await until(() => view.notices.length > 0, 'a notice')
  await promisesSettled()
  expect(view.notices).toEqual(['Auto-merge cancelled.'])
  view.close()
})

test('a review sent while leaving the pull request clears its own draft and no other', async () => {
  for (const next of ['inbox', 'another']) {
    const sent = Promise.withResolvers<object>()
    const saved = new Map<string, { body: string }>(
      ['gh:acme/widgets#7', 'gh:acme/widgets#8'].map((id) => [
        id,
        { headSha: 'sha-1', body: `Review of ${id}`, verdict: 'comment', comments: [] },
      ])
    )
    const view = await openDetail({ submitReview: () => sent.promise }, 'files', {
      loadDraft: (id: string) => saved.get(id),
      saveDraft: (id: string, draft: { body: string }) => saved.set(id, draft),
    })
    await until(() => button('Review changes') !== undefined, 'the review button')
    button('Review changes').click()
    await until(() => button('Submit review')?.disabled === false, 'the review form')
    button('Submit review').click()
    if (next === 'inbox') await view.leave()
    else await view.open(8)
    sent.resolve({ kind: 'review', id: 'r-1', state: 'commented', body: '', createdAt: NOW })
    await until(() => view.notices.length > 0, 'a notice')
    await promisesSettled()
    expect(view.notices).toEqual(['Review submitted.'])
    expect(saved.get('gh:acme/widgets#7')?.body ?? '').toBe('')
    expect(saved.get('gh:acme/widgets#8')?.body).toBe('Review of gh:acme/widgets#8')
    view.close()
  }
})

const replyBox = (host: Element) =>
  host.querySelector<HTMLInputElement>('input[aria-label="Reply to the thread on src/a.ts line 2"]')

test('a comment and a thread reply being typed are kept for their pull request', async () => {
  const typed = new Map<string, string>()
  const view = await openDetail(
    {
      timeline: async (id: string) =>
        id.endsWith('#7')
          ? [
              {
                kind: 'thread',
                id: 'thread-1',
                path: 'src/a.ts',
                line: 2,
                side: 'right',
                resolved: false,
                outdated: false,
                comments: [],
                createdAt: NOW,
              },
            ]
          : [],
      comment: async () => ({ kind: 'comment', id: 'c-1', body: 'Sent', createdAt: NOW }),
    },
    'conversation',
    {
      loadComment: (id: string, thread = '') => typed.get(`${id} ${thread}`) ?? '',
      saveComment: (id: string, text: string, thread = '') => typed.set(`${id} ${thread}`, text),
    }
  )
  await until(() => replyBox(view.host) !== null, 'the thread')
  type(commentBox(view.host), 'Half a comment')
  type(replyBox(view.host)!, 'Half a reply')

  // Another tab and back.
  view.setTab('commits')
  await until(() => commentBox(view.host) === null, 'the commits')
  view.setTab('conversation')
  await until(() => replyBox(view.host) !== null, 'the conversation')
  expect(commentBox(view.host).value).toBe('Half a comment')
  expect(replyBox(view.host)!.value).toBe('Half a reply')

  // Another pull request and back.
  await view.open(8)
  expect(commentBox(view.host).value).toBe('')
  await view.open(7)
  await until(() => replyBox(view.host) !== null, 'the thread again')
  expect(commentBox(view.host).value).toBe('Half a comment')
  expect(replyBox(view.host)!.value).toBe('Half a reply')

  // Sent, it is gone.
  button('Comment').click()
  await until(() => commentBox(view.host).value === '', 'the comment to be sent')
  expect(typed.get('gh:acme/widgets#7 ')).toBe('')
  view.close()
})
