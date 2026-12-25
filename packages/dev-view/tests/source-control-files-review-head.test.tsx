// A diff row's review annotations are built once and follow their own entry.
// Built per row from the whole thread and pending lists, every row of every file
// rebuilt them when any thread changed or the draft moved, dropping a comment
// being typed. The DOM is registered before the components load because Solid's
// browser build decides what it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { FilesChanged } = await import('../src/source-control-app/components/files')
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

// The review warns that the branch moved under its comments. Adding one more comment made the
// whole draft look written against the new head, and the warning was gone.
test('a comment added after the branch moved leaves the older ones marked as older', async () => {
  let saved = {
    headSha: 'head-0',
    body: '',
    verdict: 'comment',
    comments: [{ id: 'c-1', path: 'src/a.ts', line: 2, side: 'right', body: 'Older' }],
  }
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
        client={{} as never}
        storage={
          {
            ...storage,
            loadDraft: () => saved,
            saveDraft: (_id: string, draft: typeof saved) => {
              saved = draft
            },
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
  const add = async (body: string) => {
    const line = 'button[aria-label="Comment on src/a.ts line 3"]'
    await until(() => host.querySelector(line) !== null, 'the comment button on line 3')
    host.querySelector<HTMLButtonElement>(line)!.click()
    const field = 'textarea[aria-label="Review comment on src/a.ts line 3"]'
    await until(() => host.querySelector(field) !== null, 'the composer')
    const composer = host.querySelector<HTMLTextAreaElement>(field)!
    composer.value = body
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    const submit = () =>
      [...host.querySelectorAll('button')].find((entry) => entry.textContent === 'Add to review')
    await until(() => submit()?.disabled === false, 'the add button')
    submit()!.click()
    await until(() => saved.comments.some((entry) => entry.body === body), 'the comment')
  }
  await add('Newer')
  expect(saved.headSha).toBe('head-0')

  // With the older ones gone, the next comment starts the draft on this head.
  for (const left of [1, 0]) {
    host.querySelector<HTMLButtonElement>('button[aria-label^="Remove pending comment"]')!.click()
    await until(() => saved.comments.length === left, 'the comment to be removed')
    await promisesSettled()
  }
  await add('Fresh')
  expect(saved.headSha).toBe('head-1')
  dispose()
  host.remove()
})
