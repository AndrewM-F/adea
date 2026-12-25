// A diff row's review annotations are built once and follow their own entry.
// Built per row from the whole thread and pending lists, every row of every file
// rebuilt them when any thread changed or the draft moved, dropping a comment
// being typed. The DOM is registered before the components load because Solid's
// browser build decides what it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { FilesChanged } = await import('../src/source-control-app/components/files')
const { createAppStorage } = await import('../src/source-control-app/model/persistence')
const { promisesSettled, until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const NOW = '2026-11-13T00:00:00.000Z'

const pr = {
  id: 'gh:acme/widgets#7',
  repoId: 'repo-1',
  number: 7,
  title: 'Add widget support',
  url: 'https://github.com/acme/widgets/pull/7',
  state: 'open',
  draft: false,
  author: { login: 'dana', kind: 'user' },
  headRef: 'dana/widgets',
  headSha: 'head-1',
  baseRef: 'main',
  crossRepository: false,
  additions: 2,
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
  authorIsAgent: false,
} as const

const storage = {
  loadViewed: () => new Set<string>(),
  saveViewed: () => {},
  loadDraft: () => undefined,
  saveDraft: () => {},
  loadComment: () => '',
  saveComment: () => {},
}

function thread(id: string, path: string, line: number) {
  return {
    kind: 'thread' as const,
    id,
    path,
    line,
    side: 'right' as const,
    resolved: false,
    outdated: false,
    comments: [],
    createdAt: NOW,
  }
}

const focused = () => document.activeElement?.getAttribute('aria-label')

test('a comment being typed survives a thread update elsewhere in the diff', async () => {
  const [threads, setThreads] = createSignal([thread('t-1', 'src/a.ts', 1)])
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <FilesChanged
        pr={pr as never}
        files={[
          {
            path: 'src/a.ts',
            status: 'modified',
            additions: 2,
            deletions: 0,
            patch: '@@ -1,1 +1,3 @@\n context\n+added one\n+added two',
          } as never,
        ]}
        loading={false}
        threads={threads()}
        client={{} as never}
        storage={storage as never}
        viewer="sam"
        canRequestChanges
        now={0}
        layout="unified"
        actions={{ notify: () => {} } as never}
        onLayout={() => {}}
        onThread={() => {}}
        onSubmitted={() => {}}
      />
    ),
    host
  )
  const lineButton = () =>
    host.querySelector<HTMLButtonElement>('button[aria-label="Comment on src/a.ts line 3"]')
  const composerField = () =>
    host.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Review comment on src/a.ts line 3"]'
    )
  await until(() => lineButton() !== null, 'the comment button on line 3')
  lineButton()!.click()
  await until(() => composerField() !== null, 'the review comment composer')
  const composer = composerField()
  composer!.value = 'half a thought'
  composer!.dispatchEvent(new Event('input', { bubbles: true }))

  // Another line's thread changes (a reply, a resolve, a refetch).
  setThreads([{ ...thread('t-1', 'src/a.ts', 1), resolved: true }])
  // A rebuilt row would replace the composer in the same update or in work it queued.
  await promisesSettled()

  const after = composerField()
  expect(after).toBe(composer)
  expect(after!.value).toBe('half a thought')

  dispose()
  host.remove()
})

type Submitted = Readonly<{ id: string; bodies: readonly string[] }>

const buttonIn = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLButtonElement>('button')].find((each) =>
    each.textContent?.trim().startsWith(name)
  )

/** One window's review of `pr`, over storage it may share with another window. */
function openReview(store: Storage) {
  const [shown, setShown] = createSignal<{ id: string }>(pr)
  const submitted: Submitted[] = []
  let sent: ((item: unknown) => void) | undefined
  const host = document.createElement('div')
  document.body.append(host)
  const app = createAppStorage(store, {
    accountId: 'account',
    workspaceId: 'workspace',
    runtimeNodeId: 'node',
  } as never)
  const dispose = render(
    () => (
      <FilesChanged
        pr={shown() as never}
        files={[
          {
            path: 'src/a.ts',
            status: 'modified',
            additions: 2,
            deletions: 0,
            patch: '@@ -1,1 +1,3 @@\n context\n+added one\n+added two',
          } as never,
        ]}
        loading={false}
        threads={[]}
        client={
          {
            submitReview: (
              id: string,
              _head: string,
              _verdict: string,
              _body: string,
              comments: readonly { body: string }[]
            ) => {
              submitted.push({ id, bodies: comments.map(({ body }) => body) })
              return new Promise((resolve) => (sent = resolve))
            },
          } as never
        }
        storage={app}
        viewer="sam"
        canRequestChanges
        now={0}
        layout="unified"
        actions={{ notify: () => {} } as never}
        onLayout={() => {}}
        onThread={() => {}}
        onSubmitted={() => {}}
      />
    ),
    host
  )
  return {
    app,
    submitted,
    show: (id: string) => setShown({ ...pr, id }),
    answer: () => sent?.({}),
    async comment(line: number, text: string) {
      host
        .querySelector<HTMLButtonElement>(`button[aria-label="Comment on src/a.ts line ${line}"]`)!
        .click()
      const field = () =>
        host.querySelector<HTMLTextAreaElement>(
          `textarea[aria-label="Review comment on src/a.ts line ${line}"]`
        )
      await until(() => field() !== null, 'the comment field')
      field()!.value = text
      field()!.dispatchEvent(new Event('input', { bubbles: true }))
      await promisesSettled()
      buttonIn('Add to review', host)!.click()
      await promisesSettled()
    },
    async submit() {
      buttonIn('Review changes', host)!.click()
      await until(() => buttonIn('Submit review') !== undefined, 'the submit button')
      buttonIn('Submit review')!.click()
      await promisesSettled()
    },
    close() {
      dispose()
      host.remove()
    },
  }
}

const savedBodies = (window: ReturnType<typeof openReview>, id: string) =>
  window.app.loadDraft(id)?.comments.map(({ body }) => body)

test('two windows reviewing one pull request keep both windows’ comments', async () => {
  localStorage.clear()
  const first = openReview(localStorage)
  const second = openReview(localStorage)
  await first.comment(2, 'from the first')
  await second.comment(3, 'from the second')
  expect(savedBodies(first, pr.id)).toEqual(['from the first', 'from the second'])
  first.close()
  second.close()
})

test('a review being sent takes only what was sent with it', async () => {
  localStorage.clear()
  const review = openReview(localStorage)
  await review.comment(2, 'sent')
  await review.submit()
  expect(review.submitted).toEqual([{ id: pr.id, bodies: ['sent'] }])
  await review.comment(3, 'typed meanwhile')
  review.answer()
  await promisesSettled()
  expect(savedBodies(review, pr.id)).toEqual(['typed meanwhile'])
  review.close()
})

test('a review that lands after another pull request was opened leaves that one’s draft', async () => {
  localStorage.clear()
  const review = openReview(localStorage)
  await review.comment(2, 'sent')
  await review.submit()
  review.show('gh:acme/widgets#8')
  await promisesSettled()
  await review.comment(3, 'for the other')
  review.answer()
  await promisesSettled()
  expect(savedBodies(review, 'gh:acme/widgets#8')).toEqual(['for the other'])
  expect(savedBodies(review, pr.id)).toBeUndefined()
  review.close()
})

test('a review one window sent is not sent again from another', async () => {
  localStorage.clear()
  const first = openReview(localStorage)
  await first.comment(2, 'once')
  const second = openReview(localStorage)
  await first.submit()
  first.answer()
  await promisesSettled()
  first.close()
  await second.submit()
  expect(second.submitted).toEqual([])
  second.close()
})

// The composer's field, its buttons and a pending comment all leave the page as they are used, and
// added and removed lines differed only by colour and a sign screen readers skip.
test('the keyboard keeps its place through a review comment, and changed lines say so', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const files = [
    {
      path: 'src/a.ts',
      status: 'modified',
      additions: 1,
      deletions: 1,
      patch: '@@ -1,2 +1,2 @@\n context\n-gone\n+added',
    },
  ]
  const dispose = render(
    () => (
      <FilesChanged
        pr={pr as never}
        files={files as never}
        loading={false}
        threads={[]}
        client={{} as never}
        storage={storage as never}
        viewer="sam"
        canRequestChanges
        now={0}
        layout="unified"
        actions={{ notify: () => {} } as never}
        onLayout={() => {}}
        onThread={() => {}}
        onSubmitted={() => {}}
      />
    ),
    host
  )
  const named = (label: string) => host.querySelector<HTMLElement>(`[aria-label="${label}"]`)
  const line = 'Comment on src/a.ts line 2'
  const field = 'Review comment on src/a.ts line 2'
  await until(() => named(line) !== null, 'the comment button on line 2')
  expect(
    [...host.querySelectorAll('.dev-scm-diff__marker')].map((mark) =>
      mark.getAttribute('aria-label')
    )
  ).toEqual([null, null, 'Removed', 'Added'])
  expect(named('Viewed src/a.ts')).not.toBeNull()

  named(line)!.click()
  await until(() => focused() === field, 'focus in the composer')
  document.activeElement!.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
  )
  await until(() => named(field) === null, 'the composer to close')
  expect(focused()).toBe(line)

  named(line)!.click()
  await until(() => focused() === field, 'focus in the composer again')
  const composer = document.activeElement as HTMLTextAreaElement
  composer.value = 'why?'
  composer.dispatchEvent(new Event('input', { bubbles: true }))
  await promisesSettled()
  ;[...host.querySelectorAll('button')]
    .find((each) => each.textContent?.trim() === 'Add to review')!
    .click()
  const remove = 'Remove pending comment on src/a.ts line 2'
  await until(() => named(remove) !== null, 'the pending comment')
  expect(focused()).toBe(line)
  named(remove)!.focus()
  named(remove)!.click()
  await until(() => named(remove) === null, 'the pending comment to go')
  expect(focused()).toBe(line)

  host.querySelector<HTMLElement>('nav [aria-label="src/a.ts"]')!.click()
  expect(document.activeElement?.tagName).toBe('ARTICLE')
  dispose()
  host.remove()
})

const comment = (id: string) => ({ id, path: 'src/a.ts', line: 2, side: 'right', body: id })
const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) =>
      candidate.getAttribute('aria-label') === label ||
      candidate.textContent?.trim().startsWith(label)
  )
const field = () =>
  document.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Review comment on src/a.ts line 3"]'
  )

test('a comment added while a review is being submitted stays in the next review', async () => {
  // Regression: the finished submit emptied the whole draft, with whatever was added meanwhile.
  let saved: { body: string; comments: { body: string }[] } | undefined
  const submitted: string[][] = []
  const answer = Promise.withResolvers<object>()
  let done = false
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <FilesChanged
        pr={pr as never}
        files={[
          {
            path: 'src/a.ts',
            status: 'modified',
            additions: 2,
            deletions: 0,
            patch: '@@ -1,1 +1,3 @@\n context\n+added one\n+added two',
          } as never,
        ]}
        loading={false}
        threads={[]}
        client={
          {
            submitReview: (
              _id: string,
              _head: string,
              _verdict: string,
              _body: string,
              comments: { body: string }[]
            ) => {
              submitted.push(comments.map((entry) => entry.body))
              return answer.promise
            },
          } as never
        }
        storage={
          {
            ...storage,
            loadDraft: () =>
              saved ?? {
                headSha: 'head-1',
                body: 'Summary',
                verdict: 'comment',
                comments: [comment('first')],
              },
            saveDraft: (_id: string, draft: typeof saved) => (saved = draft),
          } as never
        }
        viewer="sam"
        canRequestChanges
        now={0}
        layout="unified"
        actions={{ notify: () => {} } as never}
        onLayout={() => {}}
        onThread={() => {}}
        onSubmitted={() => (done = true)}
      />
    ),
    host
  )
  await until(() => button('Review changes') !== undefined, 'the review button')
  button('Review changes')!.click()
  await until(() => button('Submit review') !== undefined, 'the review form')
  button('Submit review')!.click()
  await until(() => submitted.length === 1, 'the submit')
  expect(submitted).toEqual([['first']])

  button('Comment on src/a.ts line 3')!.click()
  await until(() => field() !== null, 'the review comment composer')
  field()!.value = 'second'
  field()!.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => button('Add to review')?.disabled === false, 'the add button')
  button('Add to review')!.click()
  await until(() => saved?.comments.length === 2, 'the saved comment')

  answer.resolve({})
  await until(() => done, 'the finished submit')
  expect(saved!.body).toBe('')
  expect(saved!.comments.map((entry) => entry.body)).toEqual(['second'])

  dispose()
  host.remove()
})

const changedFile = (path: string) =>
  ({
    path,
    status: 'modified',
    additions: 2,
    deletions: 0,
    patch: '@@ -1,1 +1,3 @@\n context\n+added one\n+added two',
  }) as never

test('the file list scrolls to its own file when another path looks alike', async () => {
  // Regression: `src/a-b.ts` and `src/a/b.ts` shared one anchor, so the second opened the first.
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <FilesChanged
        pr={pr as never}
        files={[changedFile('src/a-b.ts'), changedFile('src/a/b.ts')]}
        threads={[]}
        viewer="sam"
        layout="unified"
        loading={false}
        client={{} as never}
        capabilities={{ inlineComments: true } as never}
        storage={storage as never}
        actions={{ notify: () => 0 } as never}
        now={Date.parse(NOW)}
        onLayout={() => {}}
        onItem={() => {}}
      />
    ),
    host
  )
  await until(() => button('src/a/b.ts'), 'the file list')
  const scrolled: (string | null)[] = []
  const original = Element.prototype.scrollIntoView
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this.getAttribute('aria-label'))
  }
  try {
    button('src/a/b.ts')!.click()
  } finally {
    Element.prototype.scrollIntoView = original
  }
  expect(scrolled).toEqual(['src/a/b.ts'])
  dispose()
  host.remove()
})

/** The Files tab on its own, with a review draft and viewed files already saved. */
function showFiles(options: {
  id: string
  paths: readonly string[]
  draft?: object
  viewed?: readonly string[]
  client?: object
}) {
  const saved: { headSha: string; comments: { id: string; path: string }[] }[] = []
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <FilesChanged
        pr={{ ...pr, id: options.id, headSha: 'head-2' } as never}
        files={options.paths.map(changedFile)}
        loading={false}
        threads={[]}
        client={(options.client ?? {}) as never}
        storage={
          {
            ...storage,
            loadDraft: () => options.draft,
            loadViewed: () => new Set(options.viewed ?? []),
            saveDraft: (_id: string, draft: (typeof saved)[number]) => saved.push(draft),
          } as never
        }
        viewer="sam"
        canRequestChanges
        now={0}
        layout="unified"
        actions={{ notify: () => {} } as never}
        onLayout={() => {}}
        onThread={() => {}}
        onSubmitted={() => {}}
      />
    ),
    host
  )
  const labelled = (label: string) =>
    host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  const close = () => {
    dispose()
    host.remove()
  }
  return { host, saved, button: labelled, close }
}

const form = () => document.querySelector('[aria-label="Finish your review"]')
async function addComment(files: ReturnType<typeof showFiles>, body: string) {
  const line = () => files.button('Comment on src/a.ts line 2')
  await until(() => line() !== null, 'the line 2 button')
  line()!.click()
  const typing = () => files.host.querySelector('textarea')
  await until(() => typing() !== null, 'the composer')
  typing()!.value = body
  typing()!.dispatchEvent(new Event('input', { bubbles: true }))
  const add = () =>
    [...files.host.querySelectorAll('button')].find((item) =>
      item.textContent!.includes('Add to review')
    )!
  await until(() => !add().disabled, 'the add button')
  add().click()
}

const pendingComment = (id: string, path: string, line: number) => ({
  id,
  path,
  line,
  side: 'right',
  body: `note ${id}`,
})

// A review holding a comment on a line that a push removed is refused whole, and the comment was
// shown nowhere, so the review could be neither sent nor repaired.
test('a pending comment whose line is gone can be found and removed', async () => {
  const files = showFiles({
    id: 'gh:acme/widgets#9',
    paths: ['src/a.ts'],
    draft: {
      headSha: 'head-1',
      body: '',
      verdict: 'comment',
      comments: [
        pendingComment('kept', 'src/a.ts', 3),
        pendingComment('lost-line', 'src/a.ts', 90),
        pendingComment('lost-file', 'src/deleted.ts', 1),
      ],
    },
  })
  await until(() => files.host.textContent!.includes('note kept'), 'the pending comment in place')
  const review = [...files.host.querySelectorAll('button')].find((item) =>
    item.textContent!.includes('Review changes')
  )!
  review.click()
  await until(() => form() !== null, 'the review form')
  await until(() => form()!.textContent!.includes('note lost-line'), 'the lost comments')
  expect(form()!.textContent).toContain('a.ts:90 is gone')
  expect(form()!.textContent).toContain('deleted.ts:1 is gone')
  expect(form()!.textContent).not.toContain('note kept')

  form()!.querySelector<HTMLButtonElement>('button[aria-label^="Remove pending comment"]')!.click()
  await until(() => !form()!.textContent!.includes('note lost-line'), 'the comment to go')
  expect(files.saved.at(-1)!.comments.map((entry) => entry.id)).toEqual(['kept', 'lost-file'])
  files.close()
})

// Adding a comment stamped the whole draft with the new head, which hid "Branch moved" while the
// older comments still pointed at lines of the old one.
test('adding a comment keeps the head the older pending comments were written on', async () => {
  const files = showFiles({
    id: 'gh:acme/widgets#10',
    paths: ['src/a.ts'],
    draft: {
      headSha: 'head-1',
      body: '',
      verdict: 'comment',
      comments: [pendingComment('old', 'src/a.ts', 3)],
    },
  })
  await addComment(files, 'a second note')
  await until(() => files.saved.length > 0, 'the saved draft')
  expect(files.saved.at(-1)!.comments).toHaveLength(2)
  expect(files.saved.at(-1)!.headSha).toBe('head-1')
  files.close()
})

test('commenting on a file marked viewed opens the composer', async () => {
  // Regression: a viewed file is folded, and its comment button then did nothing at all.
  const files = showFiles({
    id: 'gh:acme/widgets#12',
    paths: ['src/a.ts'],
    viewed: ['src/a.ts'],
  })
  await until(() => files.button('Comment on src/a.ts') !== null, 'the comment button')
  await promisesSettled()
  expect(files.button('Comment on src/a.ts line 2')).toBeNull()
  files.button('Comment on src/a.ts')!.click()
  await until(() => files.host.querySelector('textarea') !== null, 'the composer')
  files.close()
})
