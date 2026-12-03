// The source control app has no Loading boundary of its own: it sits under the workspace view's.
// A panel's first read (a check's log, the branches compare in New pull request, the Merged or
// Closed inbox) used to suspend that boundary, which swapped the whole app for the workspace
// loading state and back and reset every scroller in it. Each panel already shows its own loading
// caption; the reads now leave the boundary alone. The DOM is registered before the components
// load because Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { JSX } from '@solidjs/web'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { Loading } = await import('solid-js')
const { ChecksView } = await import('../src/source-control-app/components/checks')
const { NewPullRequestDialog } = await import('../src/source-control-app/components/dialogs')
const { ProjectInbox } = await import('../src/source-control-app/components/inbox')
const { until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})

const NOW = '2026-11-13T00:00:00.000Z'
/** A read that stays out until the next macrotask, as a provider read does. */
const later = <T,>(value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), 0))

const shows = (text: string) => document.body.textContent?.includes(text) === true

/**
 * Mounts `view` in a scroller under a boundary that counts the times it shows its fallback, and
 * waits until the view shows `ready`, the sign that its first reads landed.
 */
async function mount(view: () => JSX.Element, ready: string) {
  const counter = { fallbacks: 0 }
  const Fallback = () => {
    counter.fallbacks += 1
    return <p>Loading</p>
  }
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <Loading fallback={<Fallback />}>
        <div data-view="">{view()}</div>
      </Loading>
    ),
    host
  )
  await until(() => shows(ready), ready)
  const scroller = host.querySelector<HTMLElement>('[data-view]')!
  scroller.scrollTop = 240
  return {
    counter,
    scroller,
    kept: () =>
      host.querySelector('[data-view]') === scroller &&
      scroller.isConnected &&
      scroller.scrollTop === 240,
  }
}

const button = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('button, [role="tab"]')].find(
    (candidate) =>
      candidate.getAttribute('aria-label') === label || candidate.textContent?.trim() === label
  )

function pull(number: number, state = 'open') {
  return {
    id: `gl:acme/widgets!${number}`,
    repoId: 'repo-1',
    number,
    title: `Change ${number}`,
    url: `https://gitlab.com/acme/widgets/-/merge_requests/${number}`,
    state,
    draft: false,
    author: { login: 'dana', kind: 'user' },
    headRef: `dana/change-${number}`,
    headSha: `sha-${number}`,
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
    checks: { state: 'failure', passing: 0, failing: 2, running: 0, skipped: 0, total: 2 },
    mergeMethods: ['merge'],
    autoMergeAllowed: true,
    viewerCanUpdateBranch: true,
    linkedIssues: [],
    createdAt: NOW,
    updatedAt: NOW,
    observedAt: NOW,
    authorIsAgent: false,
  }
}

const check = (id: string) => ({
  id,
  name: `job ${id}`,
  status: 'completed',
  conclusion: 'failure',
  startedAt: NOW,
  completedAt: NOW,
})

test("choosing another check's log never suspends the view", async () => {
  const logReads: string[] = []
  const client = {
    checks: () => later({ items: [check('a'), check('b')] }),
    checkLog: (_pr: string, id: string) => {
      logReads.push(id)
      return later({ text: `log of ${id}\nerror: failed in ${id}`, truncated: false })
    },
  }
  const view = await mount(
    () => (
      <ChecksView
        pr={pull(7) as never}
        commits={[]}
        client={client as never}
        capabilities={{ checkLogs: true } as never}
        now={Date.parse(NOW)}
        actions={{ notify: () => 0 } as never}
      />
    ),
    'error: failed in a'
  )
  expect(logReads).toEqual(['a'])
  expect(view.counter.fallbacks).toBe(0)
  button('View log for job b')!.click()
  await Promise.resolve()
  expect(document.querySelector('[aria-label="Loading the log"]')).not.toBeNull()
  await until(() => shows('error: failed in b'), "job b's failure lines")
  expect(logReads).toEqual(['a', 'b'])
  expect(button('View log for job b')!.getAttribute('aria-pressed')).toBe('true')
  expect(document.body.textContent).not.toContain('error: failed in a')
  expect(view.counter.fallbacks).toBe(0)
  expect(view.kept()).toBe(true)
})

test('opening New pull request and comparing branches never suspends the view', async () => {
  let compares = 0
  const client = {
    branches: () => later([{ name: 'main' }, { name: 'dana/widgets' }, { name: 'dana/other' }]),
    compare: () => {
      compares += 1
      return later({
        aheadBy: compares,
        behindBy: 0,
        commitCount: 1,
        changedFiles: 1,
        additions: 1,
        deletions: 0,
      })
    },
  }
  const view = await mount(
    () => (
      <NewPullRequestDialog
        open
        repoId="repo-1"
        repoLabel="acme / widgets"
        providerName="GitLab"
        client={client as never}
        onClose={() => {}}
        onCreated={() => {}}
        notify={() => 0}
      />
    ),
    '1 commit · 1 file'
  )
  expect(compares).toBe(1)
  expect(view.counter.fallbacks).toBe(0)
  expect(view.kept()).toBe(true)
})

test('the Merged and Closed inbox never suspend the view', async () => {
  const reads: string[] = []
  const state = {
    pulls: () => new Map([['repo-1', { items: [pull(1)] }]]),
    repoMeta: () => new Map(),
    openPulls: () => [pull(1)],
    viewerFor: () => 'sam',
    tick: () => Date.parse(NOW),
    link: (value: unknown) => value,
    client: {
      summaries: (_repo: string, scope: string) => {
        reads.push(scope)
        return later({ items: [pull(scope === 'merged' ? 2 : 3, scope)] })
      },
    },
    loadRepo: async () => {},
  }
  const view = await mount(
    () => (
      <ProjectInbox
        project={{ key: 'repo-1', repoId: 'repo-1', owner: 'acme', name: 'widgets' } as never}
        state={state as never}
        actions={{} as never}
      />
    ),
    'Change 1'
  )
  for (const [label, shown] of [
    ['Merged', 'Change 2'],
    ['Closed', 'Change 3'],
  ]) {
    const tab = button(label!)!
    tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    tab.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    tab.click()
    await until(() => shows(shown!), `the ${label} inbox`)
  }
  expect(reads).toEqual(['merged', 'closed'])
  expect(document.body.textContent).toContain('Change 3')
  expect(view.counter.fallbacks).toBe(0)
  expect(view.kept()).toBe(true)
})
