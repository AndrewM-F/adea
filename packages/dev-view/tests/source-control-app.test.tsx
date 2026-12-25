// The Source control view as a whole, over a runtime that answers from a table. The DOM is
// registered before the components load because Solid's browser build decides what it is when it
// is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { SourceControlApp } = await import('../src/source-control-app/app')
const { until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const NOW = '2026-11-13T00:00:00.000Z'

const change = {
  id: 'gl:acme/widgets!12',
  repoId: 'repo-1',
  number: 12,
  title: 'Add widget support',
  url: 'https://gitlab.com/acme/widgets/-/merge_requests/12',
  state: 'open',
  draft: false,
  author: { login: 'octocat', kind: 'user' },
  headRef: 'dana/widgets',
  headSha: 'a'.repeat(40),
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
  mergeState: 'behind',
  behindBy: 2,
  checks: { state: 'success', passing: 1, failing: 0, running: 0, skipped: 0, total: 1 },
  mergeMethods: ['merge'],
  autoMergeAllowed: true,
  viewerCanUpdateBranch: true,
  linkedIssues: [],
  createdAt: NOW,
  updatedAt: NOW,
  observedAt: NOW,
}

const items = (list: readonly unknown[]) => ({ items: list })
const catalog: Record<string, unknown> = {
  'dev.project.list': items([{ id: 'project-1', repoIds: ['repo-1'], lifecycle: 'active' }]),
  'dev.repo.list': items([
    {
      id: 'repo-1',
      kind: 'git',
      canonicalRoot: '/code/widgets',
      remote: {
        provider: 'gitlab',
        host: 'gitlab.com',
        ownerPath: 'acme',
        displayUrl: 'gitlab.com/acme/widgets',
      },
    },
  ]),
  'dev.gitlab.account': { provider: 'gitlab', host: 'gitlab.com', login: 'octocat' },
  'dev.gitlab.pullRequestSummaries': items([change]),
  'dev.gitlab.pullRequestSummary': change,
}

async function openApp() {
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => ({
      accountId: 'account',
      workspaceId: crypto.randomUUID(),
      runtimeNodeId: 'node',
    }),
    execute: async ({ operation }: { operation: string }) => ({
      ok: true,
      value: catalog[operation] ?? items([]),
    }),
  }
  const toolbar = document.createElement('div')
  const host = document.createElement('div')
  document.body.append(toolbar, host)
  const dispose = render(
    () => (
      <SourceControlApp
        runtime={runtime as never}
        toolbarMount={toolbar}
        storage={{ getItem: () => null, setItem: () => {}, removeItem: () => {} }}
      />
    ),
    host
  )
  await until(() => host.textContent!.includes('Add widget support'), 'the merge request')
  return {
    toolbar,
    close: () => {
      dispose()
      toolbar.remove()
      host.remove()
    },
  }
}

const results = () => document.querySelector('[aria-label="Search results"]')

test('the search finds a merge request by its !number', async () => {
  const view = await openApp()
  const field = view.toolbar.querySelector<HTMLInputElement>('input[type="search"]')!
  field.value = '!12'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => results() !== null, 'the search results')
  expect(results()!.textContent).toContain('Add widget support')
  view.close()
})
