// The Source Control pane's own actions and re-reads, over a scripted runtime: what a click does
// when replies are slow, refused or out of order, and what the pane shows once the tree moved.
// The DOM is registered before the components load because Solid's browser build decides what
// it is when imported.
import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevGitStatusInvalidated, DevRuntimeService } from '../src/platform'

GlobalRegistrator.register()

// Outcomes are toasts; record their titles instead of mounting a toaster. The mock keeps every
// real export, and the real module goes back once this file is done.
const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const toasts: string[] = []
const tones = new Map<string, string>()
const shown = (title: string) => toasts.push(title)
const toned = (tone: string) => (title: string) => {
  tones.set(title, tone)
  return shown(title)
}
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    show: (options: { title: string }) => shown(options.title),
    error: toned('error'),
    warning: shown,
    info: toned('info'),
    success: shown,
    dismiss: () => undefined,
  },
}))

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { SourceControlPane } = await import('../src/source-control/source-control-pane')
const { pause, promisesSettled, until } = await import('./until')

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const rootIdentity = { mtimeNs: '1', size: '1' }

type Body = Record<string, any>
type Command = { operation: string; body: Body }
type Entry = { path: string; staged: string; unstaged: string; untracked?: boolean }

const ok = (value: unknown) => ({ ok: true, value })
const refused = (message: string) => ({
  ok: false,
  error: { code: 'invalid_state', message, retryable: false },
})

const workspacePath = (worktreeId: string, relativePath: string) => ({
  worktreeId,
  rootIdentity,
  relativePath,
})

/** What a forge answers for a remote that is not its own: the pane then plans a plain push. */
const elsewhere = () => ({
  ok: false,
  error: { code: 'remote_host_untrusted', message: 'another host', retryable: false },
})

/** A worktree whose replies the test scripts: `answer` overrides an operation (and may wait). */
function scripted() {
  const calls: Command[] = []
  const repo = {
    headRef: 'feat',
    headSha: 'a'.repeat(40),
    index: 1,
    entries: [] as Entry[],
    diffs: {} as Record<string, string[]>,
    commits: [] as string[],
    /** Set to give the worktree a repository, and with it the push button. */
    id: undefined as string | undefined,
  }
  const answers = new Map<string, (body: Body) => unknown>()
  let push: ((event: DevGitStatusInvalidated) => void) | undefined
  const defaults: Record<string, (body: Body) => unknown> = {
    'dev.worktree.list': () =>
      ok({
        items: ['wt-a', 'wt-b'].map((id) => ({
          id,
          generation: 1,
          lifecycle: 'ready',
          archived: false,
          rootIdentity,
          ...(repo.id ? { repoId: repo.id } : {}),
        })),
      }),
    'dev.git.status': (body) =>
      ok({
        worktreeId: body.worktreeId,
        headRef: repo.headRef,
        headSha: repo.headSha,
        indexSha: String(repo.index).padStart(64, '0'),
        entries: repo.entries.slice(0, body.limit).map((entry) => ({
          untracked: false,
          ...entry,
          path: workspacePath(body.worktreeId, entry.path),
        })),
      }),
    'dev.git.history': () =>
      ok({
        items: repo.commits.map((subject, index) => ({
          sha: String(index).repeat(40),
          authorName: 'A',
          subject,
        })),
      }),
    'dev.git.diff': (body) => {
      if (!body.path) return ok({ items: [] })
      const lines = repo.diffs[`${body.mode}:${body.path.relativePath}`] ?? []
      return ok({
        items: lines.map((text, index) => ({
          path: body.path,
          oldStart: index * 10,
          oldLines: 0,
          newStart: index * 10 + 1,
          newLines: 1,
          lines: [{ kind: 'add', text }],
        })),
      })
    },
    'dev.git.stage': (body) => {
      const named = body.paths.map((entry: Body) => entry.relativePath)
      repo.index += 1
      repo.entries = repo.entries.map((entry) =>
        named.includes('.') || named.includes(entry.path)
          ? { path: entry.path, staged: entry.untracked ? 'A' : 'M', unstaged: '.' }
          : entry
      )
      return ok({ indexSha: String(repo.index).padStart(64, '0') })
    },
    'dev.git.commit': (body) => {
      if (body.expectedIndexSha !== String(repo.index).padStart(64, '0'))
        return refused('The index changed. Refresh the staged files before committing.')
      repo.entries = repo.entries.filter((entry) => entry.unstaged !== '.')
      repo.commits = [body.message, ...repo.commits]
      return ok({})
    },
  }
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    events: () => ({
      on: (_name: string, _scope: unknown, listener: typeof push) => {
        push = listener
        return () => undefined
      },
    }),
    execute: async (command: Command) => {
      calls.push(command)
      const answer = answers.get(command.operation) ?? defaults[command.operation]
      return answer ? await answer(command.body) : refused(`no ${command.operation}`)
    },
  } as unknown as DevRuntimeService
  return {
    runtime,
    repo,
    calls,
    defaults,
    answer: (operation: string, reply: (body: Body) => unknown) => answers.set(operation, reply),
    of: (operation: string) => calls.filter((call) => call.operation === operation),
    treeMoved: (worktreeId = 'wt-a') =>
      push?.({ worktreeId, generation: 1, revision: 1, reason: 'tree_changed' } as never),
  }
}

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  localStorage.clear()
  toasts.length = 0
})
afterAll(async () => {
  void mock.module(TOAST_MODULE, () => realToastModule)
  await GlobalRegistrator.unregister()
})

function press(element: HTMLElement): void {
  const at = { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' } as const
  element.dispatchEvent(new PointerEvent('pointerdown', at))
  element.dispatchEvent(new PointerEvent('pointerup', at))
  element.click()
}

const menuItem = (text: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (entry) => entry.textContent?.trim() === text
  )

async function mount(
  source: ReturnType<typeof scripted>,
  rows = source.repo.entries.length,
  props: Partial<Parameters<typeof SourceControlPane>[0]> = {}
) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const [worktreeId, setWorktreeId] = createSignal('wt-a')
  disposers.push(
    render(
      () => <SourceControlPane runtime={source.runtime} worktreeId={worktreeId()} {...props} />,
      container
    )
  )
  const pane = {
    container,
    setWorktreeId,
    rows: () => [...container.querySelectorAll<HTMLElement>('[data-sc-row]')],
    row: (path: string) =>
      pane.rows().find((row) => row.getAttribute('title')?.endsWith(`: ${path}`))!,
    diffText: () => container.querySelector('.dev-sc__diff')?.textContent ?? '',
    message: () => container.querySelector<HTMLInputElement>('[aria-label="Commit message"]')!,
    type: (text: string) => {
      pane.message().value = text
      pane.message().dispatchEvent(new Event('input', { bubbles: true }))
    },
    named: (label: string) => container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!,
    /** Picks an item of the Changes header's More actions, by its submenu. */
    async more(submenu: string, item: string) {
      press(pane.named('More actions'))
      await until(() => menuItem(submenu) !== undefined, `the ${submenu} submenu`)
      press(menuItem(submenu)!)
      await until(() => menuItem(item) !== undefined, `the ${item} item`)
      press(menuItem(item)!)
    },
  }
  await until(() => pane.rows().length === rows, `${rows} changed files`)
  return pane
}

test('a sandbox stages and commits in its guest, and offers nothing the guest cannot do', async () => {
  const source = scripted()
  source.repo.id = 'repo-1'
  source.repo.entries = [{ path: 'a.txt', staged: '.', unstaged: 'M' }]
  const asked: { action: string; paths?: readonly string[]; message?: string }[] = []
  const pane = await mount(source, 1, {
    indexOnly: true,
    allowStagedCommit: true,
    changeGuestIndex: async (request) => {
      asked.push(request)
      if (request.action === 'stage')
        source.repo.entries = [{ path: 'a.txt', staged: 'M', unstaged: '.' }]
      if (request.action === 'commit') source.repo.entries = []
    },
  })
  expect(pane.container.querySelector('[aria-label="More actions"]')).toBeNull()
  expect(pane.container.querySelector('.dev-sc__publish')).toBeNull()
  pane.named('Stage all changes').click()
  await until(() => asked.length === 1, 'the stage')
  pane.type('from the sandbox')
  await until(() => pane.named('Commit').getAttribute('aria-disabled') !== 'true', 'Commit')
  pane.named('Commit').click()
  await until(() => asked.length === 2, 'the commit')
  expect(asked.map((request) => request.action)).toEqual(['stage', 'commit'])
  expect(asked[0]!.paths).toEqual(['a.txt'])
  expect(asked[1]!.message).toBe('from the sandbox')
  expect(source.of('dev.git.stage').concat(source.of('dev.git.commit'))).toEqual([])
})

describe('the open diff', () => {
  test('a slow diff never replaces the one opened after it', async () => {
    const source = scripted()
    source.repo.entries = [
      { path: 'a.txt', staged: '.', unstaged: 'M' },
      { path: 'b.txt', staged: '.', unstaged: 'M' },
    ]
    source.repo.diffs = { 'worktree:a.txt': ['from a'], 'worktree:b.txt': ['from b'] }
    const slow = Promise.withResolvers<void>()
    source.answer('dev.git.diff', async (body) => {
      if (body.path?.relativePath === 'a.txt') await slow.promise
      return source.defaults['dev.git.diff']!(body)
    })
    const pane = await mount(source)
    pane.row('a.txt').click()
    pane.row('b.txt').click()
    await until(() => pane.diffText().includes('from b'), 'the diff of b.txt')
    slow.resolve()
    await pause(20)
    expect(pane.diffText()).toContain('from b')
    expect(pane.diffText()).not.toContain('from a')
  })
})

describe('commit all', () => {
  test('commits nothing when staging was refused', async () => {
    const source = scripted()
    source.repo.entries = [
      { path: 'a.txt', staged: 'M', unstaged: '.' },
      { path: 'b.txt', staged: '.', unstaged: 'M' },
    ]
    source.answer('dev.git.stage', () => refused('index.lock exists'))
    const pane = await mount(source)
    pane.type('both files')
    await promisesSettled()
    await pane.more('Commit', 'Commit All')
    await until(() => source.of('dev.git.stage').length === 1, 'the stage')
    await pause(20)
    expect(source.of('dev.git.commit')).toHaveLength(0)
    expect(toasts.join()).toContain('Index.lock exists')
    expect(pane.message().value).toBe('both files')
  })

  test('commits what it staged while pushed changes re-read the status', async () => {
    const source = scripted()
    source.repo.entries = [{ path: 'b.txt', staged: '.', unstaged: 'M' }]
    const pane = await mount(source)
    pane.type('all of it')
    await promisesSettled()
    // The stage moves the tree, so a pushed re-read supersedes the pane's own slower one.
    source.answer('dev.git.stage', (body) => {
      source.treeMoved()
      return source.defaults['dev.git.stage']!(body)
    })
    source.answer('dev.git.status', async (body) => {
      const reply = source.defaults['dev.git.status']!(body)
      await pause(300)
      return reply
    })
    await pane.more('Commit', 'Commit All')
    await until(() => source.of('dev.git.commit').length === 1, 'the commit')
    await until(() => source.repo.commits.length === 1, 'an accepted commit')
    expect(toasts).toEqual([])
  })

  test('stops at a file with conflicts, and Stage All leaves it out', async () => {
    const source = scripted()
    source.repo.entries = [
      { path: 'both.txt', staged: 'U', unstaged: 'U' },
      { path: 'b.txt', staged: '.', unstaged: 'M' },
    ]
    const pane = await mount(source)
    pane.type('merge')
    await promisesSettled()
    await pane.more('Commit', 'Commit All')
    await until(() => toasts.length === 1, 'a reason')
    expect(source.of('dev.git.stage')).toHaveLength(0)
    pane.named('Stage all changes').click()
    await until(() => source.of('dev.git.stage').length === 1, 'the stage')
    expect(
      source.of('dev.git.stage')[0]!.body.paths.map((path: Body) => path.relativePath)
    ).toEqual(['b.txt'])
    await until(() => toasts.length === 2, 'the file left out')
    expect(source.of('dev.git.commit')).toHaveLength(0)
  })

  test('takes every change when there are more than one status page', async () => {
    const source = scripted()
    source.repo.entries = Array.from({ length: 620 }, (_, index) => ({
      path: `f${index}.txt`,
      staged: '.',
      unstaged: 'M',
    }))
    const pane = await mount(source, 80)
    pane.type('many')
    await promisesSettled()
    await pane.more('Commit', 'Commit All')
    await until(() => source.repo.commits.length === 1, 'the commit')
    expect(source.repo.entries.map((entry) => entry.path)).toEqual([])
  })

  test('takes the changes past the first page when that page is all staged', async () => {
    const source = scripted()
    source.repo.entries = Array.from({ length: 620 }, (_, index) => ({
      path: `f${index}.txt`,
      staged: index < 500 ? 'M' : '.',
      unstaged: index < 500 ? '.' : 'M',
    }))
    const pane = await mount(source, 80)
    pane.type('many')
    await promisesSettled()
    await pane.more('Commit', 'Commit All')
    await until(() => source.repo.commits.length === 1, 'the commit')
    expect(source.repo.entries.map((entry) => entry.path)).toEqual([])
  })
})

/** A pane whose commit of `first` is waiting on a hook. */
async function committing() {
  const source = scripted()
  source.repo.entries = [{ path: 'a.txt', staged: 'M', unstaged: '.' }]
  const hook = Promise.withResolvers<void>()
  source.answer('dev.git.commit', async (body) => {
    await hook.promise
    return source.defaults['dev.git.commit']!(body)
  })
  const pane = await mount(source)
  pane.type('first')
  await promisesSettled()
  pane.named('Commit').click()
  await until(() => source.of('dev.git.commit').length === 1, 'the commit')
  return { source, pane, hook }
}

describe('the commit message', () => {
  test('typed while a slow commit runs is kept, and a finished one is cleared', async () => {
    const { source, pane, hook } = await committing()
    pane.type('second')
    await promisesSettled()
    hook.resolve()
    await until(() => pane.rows().length === 0, 'the committed list')
    expect(pane.message().value).toBe('second')
    source.repo.entries = [{ path: 'b.txt', staged: 'M', unstaged: '.' }]
    source.treeMoved()
    await until(() => pane.rows().length === 1, 'the next change')
    pane.named('Commit').click()
    await until(() => pane.message().value === '', 'the cleared message')
  })

  test('typed in another worktree survives the commit of the one before it', async () => {
    const { pane, hook } = await committing()
    pane.setWorktreeId('wt-b')
    await until(() => pane.message()?.value === '', 'the other worktree')
    pane.type('for b')
    await promisesSettled()
    hook.resolve()
    await pause(20)
    expect(pane.message().value).toBe('for b')
  })

  test('is still there after another worktree and after the pane was closed', async () => {
    const source = scripted()
    source.repo.entries = [{ path: 'a.txt', staged: 'M', unstaged: '.' }]
    const pane = await mount(source)
    pane.type('half typed')
    pane.setWorktreeId('wt-b')
    await until(() => pane.message()?.value !== 'half typed', 'the other worktree')
    pane.type('')
    pane.setWorktreeId('wt-a')
    await until(() => pane.message()?.value === 'half typed', 'the message of the first worktree')
    disposers.splice(0).forEach((dispose) => dispose())
    const reopened = await mount(source)
    await until(() => reopened.message().value === 'half typed', 'the message after reopening')
    reopened.named('Commit').click()
    await until(() => reopened.message().value === '', 'the cleared message')
    disposers.splice(0).forEach((dispose) => dispose())
    source.repo.entries = [{ path: 'b.txt', staged: 'M', unstaged: '.' }]
    expect((await mount(source)).message().value).toBe('')
  })
})

const told = () => toasts.filter((title) => title === 'Stage changes to commit').length

test('Enter on a message with nothing staged says what is missing', async () => {
  const source = scripted()
  source.repo.entries = [{ path: 'a.txt', staged: '.', unstaged: 'M' }]
  const pane = await mount(source)
  pane.type('ready')
  await promisesSettled()
  const enter = () =>
    pane
      .message()
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      )
  enter()
  await until(() => told() === 1, 'the reason')
  enter()
  await until(() => told() === 2, 'the reason again')
  expect(source.of('dev.git.commit')).toHaveLength(0)
  expect(pane.message().value).toBe('ready')
})

describe('after the tree moves', () => {
  test('the open diff follows the file, and closes once the file has no changes', async () => {
    const source = scripted()
    source.repo.entries = [{ path: 'a.txt', staged: '.', unstaged: 'M' }]
    source.repo.diffs = { 'worktree:a.txt': ['first edit'] }
    const pane = await mount(source)
    pane.row('a.txt').click()
    await until(() => pane.diffText().includes('first edit'), 'the diff')
    const shownHunk = pane.container.querySelector('.dev-sc__diff-hunk')

    // Nothing changed in this file: its lines, and the keyboard focus in them, stay as they are.
    source.treeMoved()
    await until(() => source.of('dev.git.diff').length === 2, 'the second read')
    await pause(20)
    expect(pane.container.querySelector('.dev-sc__diff-hunk')).toBe(shownHunk)

    source.repo.diffs = { 'worktree:a.txt': ['second edit'] }
    source.treeMoved()
    await until(() => pane.diffText().includes('second edit'), 'the new edit')
    expect(pane.diffText()).not.toContain('first edit')

    source.repo.entries = []
    source.treeMoved()
    await until(() => pane.container.querySelector('.dev-sc__diff-dock') === null, 'a closed diff')
  })

  test('a note being written is not lost to a changed diff', async () => {
    const source = scripted()
    source.repo.entries = [{ path: 'a.txt', staged: '.', unstaged: 'M' }]
    source.repo.diffs = { 'worktree:a.txt': ['first edit'] }
    const pane = await mount(source)
    pane.row('a.txt').click()
    const noteButton = 'Add a review note on hunk 1 of a.txt'
    await until(() => pane.named(noteButton) !== null, 'the hunk note button')
    pane.named(noteButton).click()
    await until(() => pane.container.querySelector('textarea') !== null, 'the composer')
    const field = pane.container.querySelector('textarea')
    source.repo.diffs = { 'worktree:a.txt': ['second edit'] }
    source.repo.entries = [{ path: 'b.txt', staged: '.', unstaged: 'M' }]
    source.treeMoved()
    await until(() => pane.row('b.txt') !== undefined, 'the new status')
    await pause(20)
    expect(pane.container.querySelector('textarea')).toBe(field)
  })

  test('history is read again when the branch has a new commit, and only then', async () => {
    const source = scripted()
    source.repo.entries = [{ path: 'a.txt', staged: 'M', unstaged: '.' }]
    source.repo.commits = ['older']
    const pane = await mount(source)
    source.repo.entries = [{ path: 'b.txt', staged: '.', unstaged: 'M' }]
    source.treeMoved()
    await until(() => pane.row('b.txt') !== undefined, 'an edit')
    expect(source.of('dev.git.history')).toHaveLength(1)
    // An agent commits from its terminal.
    source.repo.commits = ['by an agent', 'older']
    source.repo.headSha = 'c'.repeat(40)
    source.treeMoved()
    await until(() => pane.container.textContent!.includes('by an agent'), 'the new commit')
  })
})

test('a push confirmed for one branch is not a push of the branch checked out since', async () => {
  const source = scripted()
  source.repo.id = 'repo-1'
  source.repo.entries = [{ path: 'a.txt', staged: '.', unstaged: 'M' }]
  source.answer('dev.github.repository', elsewhere)
  source.answer('dev.gitlab.repository', elsewhere)
  const pane = await mount(source)
  const push = () =>
    [...pane.container.querySelectorAll('button')].find((entry) =>
      /Publish Branch|Confirm push/.test(entry.textContent ?? '')
    )!
  await until(() => push() !== undefined, 'the push button')
  push().click()
  await until(() => push().textContent!.includes('Confirm push'), 'the armed push')
  // An agent switches the branch before the second press.
  source.repo.headRef = 'other'
  source.treeMoved()
  await until(() => push().textContent!.includes('Publish Branch'), 'a push to confirm again')
  expect(source.of('dev.git.pushCommit')).toHaveLength(0)
})

test('a branch that origin has is pushed to, not published again', async () => {
  const source = scripted()
  source.repo.id = 'repo-1'
  source.repo.entries = [{ path: 'a.txt', staged: '.', unstaged: 'M' }]
  source.answer('dev.github.repository', elsewhere)
  source.answer('dev.gitlab.repository', elsewhere)
  source.answer('dev.git.pushPlan', (body) =>
    ok({
      id: 'plan',
      digest: 'd',
      blockers: body.ref === 'feat' ? [{ code: 'already_completed', message: 'has it' }] : [],
      factVersions: body.ref === 'feat' ? { remoteSha: 'a'.repeat(40) } : {},
    })
  )
  const pane = await mount(source)
  const says = (text: string) =>
    until(
      () => pane.container.querySelector('.dev-sc__publish button')?.textContent?.trim() === text,
      text
    )
  await says('Push')
  source.repo.headRef = 'new-here'
  source.treeMoved()
  await says('Publish Branch')
})

test('Stage hunk on a new file stages the file', async () => {
  const source = scripted()
  source.repo.entries = [{ path: 'new.txt', staged: '?', unstaged: '?', untracked: true }]
  source.repo.diffs['worktree:new.txt'] = ['all of it']
  const pane = await mount(source)
  pane.row('new.txt').click()
  await until(() => pane.named('Stage hunk 1 of new.txt') !== null, 'the hunk')
  pane.named('Stage hunk 1 of new.txt').click()
  await until(() => source.of('dev.git.stage').length === 1, 'the stage')
  expect(source.of('dev.git.hunkStagingPlan')).toHaveLength(0)
  expect(toasts).toEqual([])
})

test('a second press of Stage hunk waits for the first', async () => {
  const source = scripted()
  source.repo.entries = [{ path: 'a.txt', staged: '.', unstaged: 'M' }]
  source.repo.diffs = { 'worktree:a.txt': ['one', 'two'] }
  source.answer('dev.git.hunkStagingPlan', async () => {
    await pause(10)
    return ok({ id: 'plan', digest: 'digest' })
  })
  source.answer('dev.git.hunkStagingCommit', () => ok({}))
  const pane = await mount(source)
  pane.row('a.txt').click()
  const stage = 'Stage hunk 1 of a.txt'
  await until(() => pane.named(stage) !== null, 'the hunk')
  pane.named(stage).click()
  await Promise.resolve()
  pane.named(stage).click()
  await until(() => source.of('dev.git.hunkStagingCommit').length > 0, 'the staged hunk')
  await pause(30)
  expect(source.of('dev.git.hunkStagingPlan')).toHaveLength(1)
})

test('a slow fetch does not hold back staging', async () => {
  const source = scripted()
  source.repo.entries = [{ path: 'a.txt', staged: '.', unstaged: 'M' }]
  const network = Promise.withResolvers<void>()
  source.answer('dev.git.fetch', async () => {
    await network.promise
    return ok({})
  })
  const pane = await mount(source)
  pane.named('Fetch from origin').click()
  await until(() => source.of('dev.git.fetch').length === 1, 'the fetch')
  pane.row('a.txt').focus()
  pane
    .row('a.txt')
    .dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true }))
  await until(() => source.of('dev.git.stage').length === 1, 'the stage')
  network.resolve()
  await until(() => toasts.includes('Fetched origin.'), 'the fetch to end')
})

test('a change that has to wait for a commit says so', async () => {
  const { source, pane, hook } = await committing()
  pane
    .row('a.txt')
    .dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true }))
  await until(() => toasts.length > 0, 'a reason')
  expect(toasts).toEqual(['Wait for the commit to finish, then try again.'])
  expect(source.of('dev.git.unstage')).toHaveLength(0)
  hook.resolve()
  await until(() => source.repo.commits.length === 1, 'the commit')
})

test('a file opened while a hunk is staged keeps its own side', async () => {
  const source = scripted()
  source.repo.entries = [
    { path: 'a.txt', staged: '.', unstaged: 'M' },
    { path: 'b.txt', staged: 'M', unstaged: '.' },
  ]
  source.repo.diffs = { 'worktree:a.txt': ['one'], 'staged:b.txt': ['the staged line'] }
  const applied = Promise.withResolvers<void>()
  source.answer('dev.git.hunkStagingPlan', () => ok({ id: 'plan', digest: 'digest' }))
  source.answer('dev.git.hunkStagingCommit', async () => {
    await applied.promise
    return ok({})
  })
  const pane = await mount(source)
  pane.row('a.txt').click()
  await until(() => pane.named('Stage hunk 1 of a.txt') !== null, 'the hunk')
  pane.named('Stage hunk 1 of a.txt').click()
  await until(() => source.of('dev.git.hunkStagingCommit').length === 1, 'the stage')
  pane.row('b.txt').click()
  await until(() => pane.diffText().includes('the staged line'), 'the other diff')
  const reads = source.of('dev.git.status').length
  applied.resolve()
  await until(() => source.of('dev.git.status').length > reads, 'the status after it')
  await pause(30)
  expect(pane.diffText()).toContain('the staged line')
})

test('a local git action that is refused never blames the GitHub CLI', async () => {
  const source = scripted()
  source.repo.entries = [{ path: 'a.txt', staged: '.', unstaged: 'M' }]
  const pane = await mount(source)
  source.answer('dev.git.fetch', () => ({
    ok: false,
    error: { code: 'unauthenticated', message: 'the desktop session has expired' },
  }))
  pane.named('Fetch from origin').click()
  await until(() => toasts.length > 0, 'the reason')
  expect(toasts).toEqual(['The desktop session has expired'])
})

test('a file untracked again while its removal is staged keeps both of its rows', async () => {
  const source = scripted()
  const other = { path: 'a.txt', staged: '.', unstaged: 'M' }
  source.repo.entries = [{ path: 'b.txt', staged: '.', unstaged: 'M' }]
  const pane = await mount(source)
  // Another file is changed, and `git rm --cached b.txt` runs in a terminal: its removal is staged, and the file is untracked.
  source.repo.entries = [
    other,
    { path: 'b.txt', staged: 'D', unstaged: '.' },
    { path: 'b.txt', staged: '?', unstaged: '?', untracked: true },
  ]
  source.treeMoved()
  await until(() => pane.rows().length === 3, 'both rows')
  expect(pane.rows().map((row) => row.getAttribute('title'))).toEqual([
    'Modified: a.txt',
    'Deleted: b.txt',
    'Untracked: b.txt',
  ])
})

test('Unstage All leaves a conflicted file in conflict', async () => {
  const source = scripted()
  source.repo.entries = [
    { path: 'conflict.txt', staged: 'U', unstaged: 'U' },
    { path: 'staged.txt', staged: 'M', unstaged: '.' },
    { path: 'edited.txt', staged: '.', unstaged: 'M' },
  ]
  source.answer('dev.git.unstage', () => ok({ indexSha: 'f'.repeat(64) }))
  const pane = await mount(source)
  await pane.more('Changes', 'Unstage All Changes')
  await until(() => source.of('dev.git.unstage').length === 1, 'the unstage')
  const { paths } = source.of('dev.git.unstage')[0]!.body as Body
  expect(paths.map((path: Body) => path.relativePath)).toEqual(['staged.txt'])
})

test('a note being written stays on its lines while another hunk is staged', async () => {
  const source = scripted()
  source.repo.entries = [{ path: 'a.txt', staged: '.', unstaged: 'M' }]
  source.repo.diffs = { 'worktree:a.txt': ['first', 'second', 'third'] }
  source.answer('dev.git.hunkStagingPlan', () => ok({ id: 'plan', digest: 'd' }))
  source.answer('dev.git.hunkStagingCommit', () => {
    source.repo.diffs = { 'worktree:a.txt': ['second', 'third'] }
    return ok({})
  })
  const pane = await mount(source)
  pane.row('a.txt').click()
  const noteButton = 'Add a review note on hunk 2 of a.txt'
  await until(() => pane.named(noteButton) !== null, 'the hunk note button')
  pane.named(noteButton).click()
  const field = () => pane.container.querySelector('textarea')
  await until(() => field() !== null, 'the composer')
  field()!.value = 'Rename this'
  field()!.dispatchEvent(new Event('input', { bubbles: true }))
  pane.named('Stage hunk 1 of a.txt').click()
  await until(
    () => pane.diffText().includes('third') && !pane.diffText().includes('first'),
    'the rest'
  )
  await until(() => field() !== null, 'the composer again')
  expect(field()!.value).toBe('Rename this')
  const under = field()!.closest('.dev-sc__diff-hunk')
  expect(under?.textContent).toContain('second')
})

test('the count of changes says when there are more than the list holds', async () => {
  const source = scripted()
  source.repo.entries = Array.from({ length: 620 }, (_, index) => ({
    path: `f${index}.txt`,
    staged: 'M',
    unstaged: '.',
  }))
  const pane = await mount(source, 80)
  const count = () => pane.container.querySelector('.dev-sc__count')?.textContent
  expect(count()).toBe('500+')
  source.repo.entries = source.repo.entries.slice(0, 499)
  source.treeMoved()
  await until(() => count() === '499', 'the exact count')
})

test('an open diff follows its file when all of it is staged', async () => {
  const source = scripted()
  source.repo.entries = [{ path: 'a.txt', staged: '.', unstaged: 'M' }]
  source.repo.diffs = { 'worktree:a.txt': ['the edit'], 'staged:a.txt': [] }
  const pane = await mount(source)
  pane.row('a.txt').click()
  await until(() => pane.diffText().includes('the edit'), 'the diff')
  source.repo.diffs = { 'staged:a.txt': ['the edit'] }
  source.repo.entries = [{ path: 'a.txt', staged: 'M', unstaged: '.' }]
  source.treeMoved()
  await until(() => pane.named('Unstage hunk 1 of a.txt') !== null, 'the staged side')
  expect(pane.diffText()).toContain('the edit')
})

test('GitButler’s own branch of every session’s work is not offered for a push', async () => {
  const source = scripted()
  source.repo.id = 'repo-1'
  source.repo.headRef = 'adea/session'
  source.answer('dev.github.repository', elsewhere)
  source.answer('dev.gitlab.repository', elsewhere)
  const pane = await mount(source)
  const off = () =>
    pane.container.querySelector('.dev-sc__publish button')?.getAttribute('aria-disabled')
  await until(() => off() !== 'true' && off() !== undefined, 'a session’s own branch to push')
  // A second session's branch makes GitButler check out both, merged.
  source.repo.headRef = 'gitbutler/workspace'
  source.treeMoved()
  await until(() => off() === 'true', 'the button to go off')
})

test('a slow push shows that it runs, and is not started twice', async () => {
  const source = scripted()
  source.repo.id = 'repo-1'
  source.repo.entries = [{ path: 'a.txt', staged: '.', unstaged: 'M' }]
  source.answer('dev.github.repository', elsewhere)
  source.answer('dev.gitlab.repository', elsewhere)
  source.answer('dev.git.pushPlan', () => ok({ id: 'plan', digest: 'd', blockers: [] }))
  const link = Promise.withResolvers<void>()
  source.answer('dev.git.pushCommit', async () => {
    await link.promise
    return ok({})
  })
  const pane = await mount(source)
  const push = () => pane.container.querySelector<HTMLButtonElement>('.dev-sc__publish button')!
  const says = (text: string) => until(() => push()?.textContent?.trim() === text, text)
  await says('Publish Branch')
  push().click()
  await says('Confirm push')
  push().click()
  await says('Pushing…')
  push().click()
  await promisesSettled()
  expect(push().textContent?.trim()).toBe('Pushing…')
  link.resolve()
  await says('Publish Branch')
  expect(source.of('dev.git.pushCommit')).toHaveLength(1)
})

test('a diff that cannot be read says why and does not look like one loading', async () => {
  const source = scripted()
  source.repo.entries = [{ path: 'huge.txt', staged: '.', unstaged: 'M' }]
  source.answer('dev.git.diff', () => refused('This diff is too large to show.'))
  const pane = await mount(source)
  pane.row('huge.txt').click()
  await until(() => toasts.length > 0, 'the reason')
  expect(toasts).toEqual(['This diff is too large to show.'])
  await promisesSettled()
  expect(pane.container.querySelector('[aria-label="Rendering diff"]')).toBeNull()
  expect(pane.named('Close diff')).toBeNull()
})

test('the question before a push is information, and a refused push is an error', async () => {
  const source = scripted()
  source.repo.id = 'repo-1'
  source.repo.entries = [{ path: 'a.txt', staged: '.', unstaged: 'M' }]
  source.answer('dev.github.repository', elsewhere)
  source.answer('dev.gitlab.repository', elsewhere)
  source.answer('dev.git.pushPlan', () => refused('the branch is held'))
  const pane = await mount(source)
  const push = () =>
    [...pane.container.querySelectorAll('button')].find((entry) =>
      /Publish Branch|Confirm push/.test(entry.textContent ?? '')
    )!
  await until(() => push() !== undefined, 'the push button')
  push().click()
  await until(() => push().textContent!.includes('Confirm push'), 'the armed push')
  push().click()
  await until(() => toasts.includes('The branch is held'), 'the refusal')
  expect(tones.get('Select Confirm push to push feat.')).toBe('info')
  expect(tones.get('The branch is held')).toBe('error')
})

describe('a project folder without Git', () => {
  test('says so and starts a repository there when asked', async () => {
    const source = scripted()
    source.repo.id = 'repo-1'
    let git = false
    const withoutGit = {
      ok: false,
      error: {
        code: 'not_git_repo',
        message: 'This folder has no Git repository.',
        retryable: false,
      },
    }
    for (const operation of ['dev.git.status', 'dev.git.history'])
      source.answer(operation, (body) => (git ? source.defaults[operation]!(body) : withoutGit))
    source.answer('dev.repo.list', () =>
      ok({ items: [{ id: 'repo-1', kind: git ? 'git' : 'folder', version: 3 }] })
    )
    for (const forge of ['github', 'gitlab']) source.answer(`dev.${forge}.repository`, elsewhere)
    source.answer('dev.repo.initialize', () => {
      git = true
      return ok({ id: 'repo-1', kind: 'git', version: 4 })
    })
    const pane = await mount(source)
    const start = () =>
      [...pane.container.querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === 'Start a Git repository'
      )
    await until(() => start() !== undefined, 'the offer')
    expect(pane.container.textContent).toContain('This folder has no Git repository.')
    expect(pane.message()).toBeNull()
    // The pane says it: a toast on every session start would only repeat it.
    expect(toasts).toEqual([])
    start()!.click()
    await until(() => pane.message() !== null, 'the changes')
    expect(source.of('dev.repo.initialize')[0]!.body).toEqual({
      repoId: 'repo-1',
      expectedVersion: 3,
    })
    expect(start()).toBeUndefined()
  })
})
