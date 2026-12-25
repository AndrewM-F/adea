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
const { createSignal, Loading } = await import('solid-js')
const { ChecksView } = await import('../src/source-control-app/components/checks')
const { NewPullRequestDialog, ProvidersDialog } =
  await import('../src/source-control-app/components/dialogs')
const { emptyInboxFilter } = await import('../src/source-control-app/model/inbox')
const { ProjectInbox } = await import('../src/source-control-app/components/inbox')
const { Picker } = await import('../src/source-control-app/components/picker')
const { promisesSettled, until } = await import('./until')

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

/** The list's scope and filter as the app's state keeps them. */
function inboxViews() {
  const [views, setViews] = createSignal<ReadonlyMap<string, object>>(new Map())
  const inboxView = (repoId: string) =>
    views().get(repoId) ?? { scope: 'inbox', filter: emptyInboxFilter, historyPages: 1 }
  return {
    inboxView,
    setInboxView: (repoId: string, change: object) =>
      setViews(new Map(views()).set(repoId, { ...inboxView(repoId), ...change })),
  }
}

test("choosing another check's log never suspends the view", async () => {
  const logReads: string[] = []
  const client = {
    checks: () => later([check('a'), check('b')]),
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
  expect(button('Log below for job b')!.getAttribute('aria-pressed')).toBe('true')
  expect(document.body.textContent).not.toContain('error: failed in a')
  expect(view.counter.fallbacks).toBe(0)
  expect(view.kept()).toBe(true)
})

test('a re-run refused after another run started reads the checks again', async () => {
  // Regression: the run that did start went on showing its old failure until a manual refresh.
  let reads = 0
  const reruns: string[] = []
  const client = {
    checks: () => {
      reads += 1
      return later(
        ['11', '12'].map((run) => ({
          ...check(run),
          detailsUrl: `https://github.com/acme/widgets/actions/runs/${run}/job/1`,
        }))
      )
    },
    checkLog: () => later({ text: 'error: failed', truncated: false }),
    rerunFailedJobs: async (_pr: string, id: string) => {
      reruns.push(id)
      if (id === '12') throw new Error('refused')
    },
  }
  await mount(
    () => (
      <ChecksView
        pr={{ ...pull(7), id: 'gh:acme/widgets#7' } as never}
        commits={[]}
        client={client as never}
        capabilities={{ checkLogs: true, rerunFailedJobs: true } as never}
        now={Date.parse(NOW)}
        actions={{ notify: () => 0 } as never}
      />
    ),
    '2 failing'
  )
  const before = reads
  const rerun = [...document.querySelectorAll('button')].find((candidate) =>
    candidate.textContent?.includes('Re-run failed jobs')
  )!
  rerun.click()
  await until(() => reads === before + 1, 'the checks read again')
  expect(reruns).toEqual(['11', '12'])
})

test('a check waiting for an action and a stale one count as failing, as the rollup counts them', async () => {
  // Regression: the header said "3 passing" on a pull request its own chip showed as failing.
  const client = {
    checks: () =>
      later([
        { ...check('a'), conclusion: 'success' },
        { ...check('b'), conclusion: 'action_required' },
        { ...check('c'), conclusion: 'stale' },
      ]),
  }
  await mount(
    () => (
      <ChecksView
        pr={pull(7) as never}
        commits={[]}
        client={client as never}
        capabilities={{} as never}
        now={Date.parse(NOW)}
        actions={{ notify: () => 0 } as never}
      />
    ),
    '2 failing, 1 passing'
  )
})

test('re-running failed jobs keeps the keyboard in the checks', async () => {
  const job = {
    ...check('a'),
    detailsUrl: 'https://github.com/acme/widgets/actions/runs/11/job/1',
  }
  let jobs = [job]
  const rerun = Promise.withResolvers<void>()
  const client = {
    checks: () => later(jobs),
    checkLog: () => later({ text: 'error: failed in a', truncated: false }),
    rerunFailedJobs: () => rerun.promise,
  }
  await mount(
    () => (
      <ChecksView
        pr={{ ...pull(7), id: 'gh:acme/widgets#7' } as never}
        commits={[]}
        client={client as never}
        capabilities={{ checkLogs: true, rerunFailedJobs: true } as never}
        now={Date.parse(NOW)}
        actions={{ notify: () => 0 } as never}
      />
    ),
    'error: failed in a'
  )
  // A finished log is not news: as a live log it was read aloud line by line, over everything.
  expect(document.querySelector('[role="log"]')).toBeNull()
  // The macOS app and Safari scroll it by key only when it can take focus.
  expect(document.querySelector<HTMLElement>('[aria-label="Log lines"]')!.tabIndex).toBe(0)

  button('Re-run failed jobs')!.focus()
  button('Re-run failed jobs')!.click()
  jobs = [{ ...job, status: 'in_progress' }]
  rerun.resolve()
  await until(() => button('Re-run failed jobs') === undefined, 'the jobs to run again')
  await until(() => document.activeElement?.tagName === 'H2', 'focus on the summary')
  expect(document.activeElement!.textContent).toContain('1 running')
})

test('copying the sign-in command says so', async () => {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async () => undefined },
  })
  const signedOut = { status: 'disconnected', reason: 'Not signed in' }
  await mount(
    () => (
      <ProvidersDialog
        open
        accounts={{ github: signedOut, gitlab: signedOut } as never}
        settledAccounts={{ github: signedOut, gitlab: signedOut } as never}
        projectCounts={{ github: 0, gitlab: 0 }}
        onCheck={() => {}}
        onClose={() => {}}
      />
    ),
    'Not signed in'
  )
  button('Copy gh auth login')!.click()
  await until(
    () =>
      [...document.querySelectorAll('[role="status"]')].some(
        (status) => status.textContent === 'Command copied.'
      ),
    'the copy to be said'
  )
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
    ...inboxViews(),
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

const menu = () =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) => candidate.textContent?.trim() === 'Label'
  )!

test('closed drafts look closed, and the filter menus follow the list they filter', async () => {
  // Regressions: a draft closed unmerged had the open draft's icon among the closed ones, and the
  // menus on Merged and Closed offered only what the open list has: nothing when none is open.
  const closed = { ...pull(3, 'closed'), draft: true, labels: ['stale'] }
  const state = {
    pulls: () => new Map([['repo-1', { items: [] }]]),
    repoMeta: () => new Map(),
    openPulls: () => [],
    viewerFor: () => 'sam',
    tick: () => Date.parse(NOW),
    link: (value: unknown) => value,
    client: { summaries: () => later({ items: [closed] }) },
    loadRepo: async () => {},
    ...inboxViews(),
  }
  await mount(
    () => (
      <ProjectInbox
        project={{ key: 'repo-1', repoId: 'repo-1', owner: 'acme', name: 'widgets' } as never}
        state={state as never}
        actions={{} as never}
      />
    ),
    'No open pull requests'
  )
  expect(menu().disabled).toBe(true)
  const tab = button('Closed')!
  tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
  tab.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
  tab.click()
  await until(() => shows('Change 3'), 'the closed pull request')
  expect(document.querySelector('[data-pr="3"] svg')!.getAttribute('aria-label')).toBe('Closed')
  expect(menu().disabled).toBe(false)
})

const peopleField = () =>
  document.querySelector<HTMLInputElement>('input[aria-label="Search people"]')

test('searching people reads once for a word typed, not once a key', async () => {
  // Regression: each key started the provider's command line tool.
  const searches: string[] = []
  await mount(
    () => (
      <Picker
        noun="reviewers"
        searchLabel="Search people"
        trigger="field"
        selected={[]}
        load={(query: string) => {
          searches.push(query)
          return later([{ value: `found ${query}` }])
        }}
        onToggle={() => {}}
      />
    ),
    'Add reviewers'
  )
  const trigger = [...document.querySelectorAll('button')].find((candidate) =>
    candidate.textContent?.includes('Add reviewers')
  )!
  trigger.click()
  await until(() => peopleField() !== null && searches.length === 1, 'the open picker')
  for (const typed of ['r', 'rh', 'rhe', 'rhea']) {
    peopleField()!.value = typed
    peopleField()!.dispatchEvent(new Event('input', { bubbles: true }))
    await promisesSettled()
  }
  await until(() => shows('found rhea'), 'the match')
  expect(searches).toEqual(['', 'rhea'])
})
