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
