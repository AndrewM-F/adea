// The Files and Source Control panes act on the SELECTED session's worktree. They stay mounted
// across a session switch, so they must follow the id they are given (not the one they mounted
// with), and they must never bind to some other ready worktree when the selected one is not
// ready: every later stage, commit, create or delete would land there. The DOM is registered
// before the components load because Solid's browser build decides what it is when imported.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevRuntimeService } from '../src/platform'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { FilesPane } = await import('../src/files/files-pane')
const { SourceControlPane } = await import('../src/source-control/source-control-pane')
const { resolveWorktreeContext } = await import('../src/files/worktree-context')
const { createWorktreePaneContext } = await import('../src/files/worktree-pane-context')
const { createRoot } = await import('solid-js')
const { pause, promisesSettled, until } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const rootIdentity = { mtimeNs: '1', size: '1' }

type Worktree = { id: string; lifecycle: string; archived?: boolean }
type Command = { operation: string; body: Record<string, unknown> }
type StatusRow = { relativePath: string; staged: string; unstaged: string; untracked: boolean }
type FakeOptions = {
  /** Holds a read until the returned promise settles (undefined answers at once). */
  hold?: (operation: string, worktreeId: string | undefined) => Promise<void> | undefined
  entries?: (worktreeId: string) => readonly StatusRow[]
  history?: (worktreeId: string) => readonly string[]
  /** More files in the root listing, read on each listing. */
  extraRoot?: () => readonly string[]
  /** Folders listed under the root; each one lists a single file of its own. */
  directories?: readonly string[]
}

function worktreeItem(entry: Worktree) {
  return {
    id: entry.id,
    generation: 1,
    lifecycle: entry.lifecycle,
    archived: entry.archived ?? false,
    rootIdentity,
    headRef: `refs/heads/${entry.id}`,
  }
}

function fakeRuntime(
  worktrees: () => readonly Worktree[],
  pageSize = 50,
  statusGate?: (worktreeId: string) => Promise<string | undefined>,
  options: FakeOptions = {}
) {
  const calls: Command[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    execute: async (command: Command) => {
      calls.push(command)
      const body = command.body
      await options.hold?.(command.operation, body.worktreeId as string | undefined)
      if (command.operation === 'dev.worktree.list') {
        const all = worktrees().map(worktreeItem)
        const start = typeof body.cursor === 'string' ? Number(body.cursor) : 0
        const items = all.slice(start, start + pageSize)
        const next = start + pageSize < all.length ? String(start + pageSize) : undefined
        return { ok: true, value: { items, ...(next ? { nextCursor: next } : {}) } }
      }
      const worktreeId = body.worktreeId as string
      if (command.operation === 'dev.files.list') {
        const listed = (body.path as { relativePath: string }).relativePath
        const entry = (relativePath: string, kind = 'file') => ({
          path: { worktreeId, rootIdentity, relativePath },
          identity: { mtimeNs: '1', size: '1' },
          kind,
          size: '1',
          observedAt: '2026-11-12T00:00:00.000Z',
        })
        const items =
          listed === '.'
            ? [
                entry(`${worktreeId}.txt`),
                entry('folder', 'directory'),
                ...(options.directories ?? []).map((name) => entry(name, 'directory')),
                ...(options.extraRoot?.() ?? []).map((name) => entry(name)),
              ]
            : listed === 'folder'
              ? [entry('folder/inner.txt')]
              : (options.directories ?? []).includes(listed)
                ? [entry(`${listed}/inner.txt`)]
                : []
        return { ok: true, value: { items } }
      }
      if (command.operation === 'dev.git.status') {
        const branch = (await statusGate?.(worktreeId)) ?? worktreeId
        return {
          ok: true,
          value: {
            worktreeId,
            headRef: `refs/heads/${branch}`,
            headSha: 'a'.repeat(40),
            indexSha: 'b'.repeat(40),
            ahead: 0,
            behind: 0,
            entries: (options.entries?.(worktreeId) ?? []).map((row) => ({
              path: { worktreeId, rootIdentity, relativePath: row.relativePath },
              staged: row.staged,
              unstaged: row.unstaged,
              untracked: row.untracked,
            })),
          },
        }
      }
      if (command.operation === 'dev.git.history') {
        const items = (options.history?.(worktreeId) ?? []).map((subject, at) => ({
          sha: String(at).repeat(40).slice(0, 40),
          subject,
          authorName: 'Tester',
        }))
        return { ok: true, value: { items } }
      }
      return { ok: false, error: { code: 'unsupported', message: command.operation } }
    },
  } as unknown as DevRuntimeService
  return { runtime, calls }
}

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const targets = (calls: readonly Command[], operation: string) =>
  calls.filter((call) => call.operation === operation).map((call) => call.body.worktreeId)

describe('resolveWorktreeContext', () => {
  test('a preferred worktree that is not ready resolves to nothing, never another worktree', async () => {
    const { runtime } = fakeRuntime(() => [
      { id: 'wt-other', lifecycle: 'ready' },
      { id: 'wt-selected', lifecycle: 'preparing' },
    ])
    expect(await resolveWorktreeContext(runtime, scope, 'wt-selected')).toBeUndefined()
  })

  test('a preferred worktree missing from the list resolves to nothing', async () => {
    const { runtime } = fakeRuntime(() => [{ id: 'wt-other', lifecycle: 'ready' }])
    expect(await resolveWorktreeContext(runtime, scope, 'wt-gone')).toBeUndefined()
  })

  test('a preferred worktree past the first page is still found', async () => {
    const many = Array.from({ length: 7 }, (_, at) => ({ id: `wt-${at}`, lifecycle: 'ready' }))
    const { runtime } = fakeRuntime(() => many, 3)
    const context = await resolveWorktreeContext(runtime, scope, 'wt-6')
    expect(context?.worktreeId).toBe('wt-6')
  })

  test('with no preferred worktree the first ready one is used', async () => {
    const { runtime } = fakeRuntime(() => [
      { id: 'wt-preparing', lifecycle: 'preparing' },
      { id: 'wt-ready', lifecycle: 'ready' },
    ])
    expect((await resolveWorktreeContext(runtime, scope))?.worktreeId).toBe('wt-ready')
  })

  test('a malformed reply resolves to nothing instead of throwing', async () => {
    const runtime = {
      execute: async () => ({ ok: true, value: { items: [{ id: 'wt-1' }, 'junk'] } }),
    } as unknown as DevRuntimeService
    expect(await resolveWorktreeContext(runtime, scope, 'wt-1')).toBeUndefined()
    const missing = {
      execute: async () => ({ ok: true, value: null }),
    } as unknown as DevRuntimeService
    expect(await resolveWorktreeContext(missing, scope)).toBeUndefined()
  })
})

describe('panes follow the selected worktree', () => {
  test('Files re-lists the newly selected worktree without remounting', async () => {
    const { runtime, calls } = fakeRuntime(() => [
      { id: 'wt-a', lifecycle: 'ready' },
      { id: 'wt-b', lifecycle: 'ready' },
    ])
    const [selected, setSelected] = createSignal('wt-a')
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(render(() => <FilesPane runtime={runtime} worktreeId={selected()} />, container))
    await until(() => (container.textContent ?? '').includes('wt-a.txt'), 'the first tree')
    setSelected('wt-b')
    await until(() => (container.textContent ?? '').includes('wt-b.txt'), 'the second tree')
    expect(container.textContent).not.toContain('wt-a.txt')
    expect(targets(calls, 'dev.files.list').at(-1)).toBe('wt-b')
    expect(targets(calls, 'dev.git.status').at(-1)).toBe('wt-b')
  })

  // #336 Q08: a file made in a sandbox's guest showed only after a restart. Refresh re-listed
  // only folders opened after the first load, never the root, and the guest has no watcher.
  test('Refresh files re-reads the root listing, so a new file shows', async () => {
    let extra: readonly string[] = []
    const { runtime, calls } = fakeRuntime(
      () => [{ id: 'wt-a', lifecycle: 'ready' }],
      50,
      undefined,
      { extraRoot: () => extra }
    )
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(render(() => <FilesPane runtime={runtime} worktreeId="wt-a" />, container))
    await until(() => (container.textContent ?? '').includes('wt-a.txt'), 'the first tree')
    extra = ['made-in-guest.txt']
    const before = targets(calls, 'dev.files.list').length
    const refresh = container.querySelector<HTMLButtonElement>('[aria-label="Refresh files"]')!
    refresh.click()
    await until(
      () => (container.textContent ?? '').includes('made-in-guest.txt'),
      'the new file after Refresh'
    )
    expect(targets(calls, 'dev.files.list').length).toBeGreaterThan(before)
  })

  test('Files shows not-ready (not another tree) while the selected worktree prepares', async () => {
    const { runtime, calls } = fakeRuntime(() => [
      { id: 'wt-a', lifecycle: 'ready' },
      { id: 'wt-b', lifecycle: 'preparing' },
    ])
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(render(() => <FilesPane runtime={runtime} worktreeId="wt-b" />, container))
    await until(
      () => calls.some((call) => call.operation === 'dev.worktree.list'),
      'the worktree read'
    )
    // A listing of another tree would follow the worktree read through promises alone.
    await promisesSettled()
    expect(container.textContent).not.toContain('wt-a.txt')
    expect(targets(calls, 'dev.files.list')).toEqual([])
  })

  test('with a session selected and its worktree unknown, Files and Git read no other tree', async () => {
    // adea#338: a session's tools run in its own context only. Without its worktree known they
    // show nothing, never the first ready worktree on the node (here the project checkout).
    const { runtime, calls } = fakeRuntime(() => [{ id: 'wt-primary', lifecycle: 'ready' }])
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(
        () => (
          <>
            <FilesPane runtime={runtime} sessionScoped />
            <SourceControlPane runtime={runtime} runtimeSessionId="session-1" />
          </>
        ),
        container
      )
    )
    await promisesSettled()
    await pause(20)
    await promisesSettled()
    expect(container.textContent).not.toContain('wt-primary')
    expect(targets(calls, 'dev.files.list')).toEqual([])
    expect(targets(calls, 'dev.git.status')).toEqual([])
    expect(calls.filter((call) => call.operation === 'dev.worktree.list')).toEqual([])
  })

  test('Source Control reads status for the newly selected worktree', async () => {
    const { runtime, calls } = fakeRuntime(() => [
      { id: 'wt-a', lifecycle: 'ready' },
      { id: 'wt-b', lifecycle: 'ready' },
    ])
    const [selected, setSelected] = createSignal('wt-a')
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(() => <SourceControlPane runtime={runtime} worktreeId={selected()} />, container)
    )
    await until(() => targets(calls, 'dev.git.status').includes('wt-a'), 'the first status')
    await until(() => (container.textContent ?? '').includes('wt-a'), 'the first branch')
    setSelected('wt-b')
    await until(() => targets(calls, 'dev.git.status').includes('wt-b'), 'the second status')
    await until(() => (container.textContent ?? '').includes('wt-b'), 'the second branch')
    expect(container.textContent).not.toContain('wt-a')
    expect(targets(calls, 'dev.git.history').at(-1)).toBe('wt-b')
  })
})

describe('Files refresh', () => {
  test('a refresh keeps open folders open and reads status once', async () => {
    const { runtime, calls } = fakeRuntime(() => [{ id: 'wt-a', lifecycle: 'ready' }])
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(render(() => <FilesPane runtime={runtime} worktreeId="wt-a" />, container))
    const text = () => container.textContent ?? ''
    await until(() => text().includes('folder'), 'the root listing')
    const folder = [...container.querySelectorAll('[role="treeitem"]')].find((row) =>
      row.textContent?.includes('folder')
    ) as HTMLElement | undefined
    folder?.click()
    await until(() => text().includes('inner.txt'), 'the opened folder')
    const statusBefore = targets(calls, 'dev.git.status').length
    const refresh = container.querySelector('[aria-label="Refresh files"]') as HTMLElement
    refresh.click()
    await until(
      () => targets(calls, 'dev.git.status').length > statusBefore,
      'the refresh status read'
    )
    await until(() => text().includes('inner.txt'), 'the refreshed file list')
    expect(targets(calls, 'dev.git.status').length).toBe(statusBefore + 1)
  })

  test('an older status reply that resolves last does not overwrite the newer one', async () => {
    const held: Array<(branch: string) => void> = []
    let gate = false
    const { runtime, calls } = fakeRuntime(
      () => [{ id: 'wt-a', lifecycle: 'ready' }],
      50,
      async () => (gate ? new Promise<string>((resolve) => held.push(resolve)) : undefined)
    )
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(() => <SourceControlPane runtime={runtime} worktreeId="wt-a" />, container)
    )
    await until(() => targets(calls, 'dev.git.status').length > 0, 'the first status')
    await until(() => (container.textContent ?? '').includes('wt-a'), 'the branch')
    gate = true
    const refresh = container.querySelector('[aria-label="Refresh status"]') as HTMLElement
    refresh.click()
    await until(() => held.length === 1, 'the first held read')
    refresh.click()
    await until(() => held.length === 2, 'the second held read')
    // The newer read answers first, then the stale one: the stale reply must not win.
    const [older, newer] = held
    newer?.('fresh-branch')
    await until(() => (container.textContent ?? '').includes('fresh-branch'), 'the newer reply')
    older?.('stale-branch')
    // The stale reply would be drawn by the promise work its release queued.
    await promisesSettled()
    expect(container.textContent).toContain('fresh-branch')
    expect(container.textContent).not.toContain('stale-branch')
  })
})

describe('worktree pane context', () => {
  test('push invalidations follow the scope the context was read under', async () => {
    const otherScope = { ...scope, workspaceId: '00000000-0000-4000-8000-000000000009' }
    const [currentScope, setCurrentScope] = createSignal(scope)
    const { runtime } = fakeRuntime(() => [{ id: 'wt-a', lifecycle: 'ready' }])
    const subscriptions: {
      workspaceId: string
      disposed: boolean
      deliver: (event: unknown) => void
    }[] = []
    const scoped = {
      ...runtime,
      preferenceScope: currentScope,
      events: () => ({
        on: (_name: string, eventScope: typeof scope, deliver: (event: unknown) => void) => {
          const subscription = { workspaceId: eventScope.workspaceId, disposed: false, deliver }
          subscriptions.push(subscription)
          return () => {
            subscription.disposed = true
          }
        },
      }),
    } as unknown as DevRuntimeService
    let invalidations = 0
    let context!: ReturnType<typeof createWorktreePaneContext>
    const dispose = createRoot((stop) => {
      context = createWorktreePaneContext({
        runtime: scoped,
        worktreeId: () => 'wt-a',
        reset: () => undefined,
        load: async () => undefined,
        onError: () => undefined,
        onInvalidate: () => {
          invalidations += 1
        },
      })
      return stop
    })
    disposers.push(dispose)
    await until(() => context.worktree()?.worktreeId === 'wt-a', 'the context')
    expect(subscriptions.map((entry) => entry.workspaceId)).toEqual([scope.workspaceId])
    subscriptions[0]!.deliver({ worktreeId: 'wt-a', generation: 1, reason: 'tree_changed' })
    expect(invalidations).toBe(1)

    setCurrentScope(otherScope)
    await context.refresh()
    expect(subscriptions.map((entry) => entry.workspaceId)).toEqual([
      scope.workspaceId,
      otherScope.workspaceId,
    ])
    expect(subscriptions[0]!.disposed).toBe(true)
    await context.refresh()
    expect(subscriptions).toHaveLength(2)
  })
})

describe('Files re-lists its open folders once per push burst', () => {
  test('a burst of tree_changed pushes waits out the debounce, then re-lists once, four folders at a time', async () => {
    const folders = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot']
    const fake = fakeRuntime(() => [{ id: 'wt-a', lifecycle: 'ready' }], 50, undefined, {
      directories: folders,
    })
    // Each listing takes a moment, so overlapping listings are visible.
    let listing = 0
    let peak = 0
    const base = fake.runtime as unknown as { execute: (command: Command) => Promise<unknown> }
    const gated = async (command: Command) => {
      if (command.operation !== 'dev.files.list') return base.execute(command)
      listing += 1
      peak = Math.max(peak, listing)
      await new Promise((resolve) => setTimeout(resolve, 30))
      try {
        return await base.execute(command)
      } finally {
        listing -= 1
      }
    }
    const deliveries: Array<(event: unknown) => void> = []
    const runtime = {
      execute: gated,
      state: () => ({ status: 'ready' }),
      preferenceScope: () => scope,
      events: () => ({
        on: (_name: string, _scope: unknown, deliver: (event: unknown) => void) => {
          deliveries.push(deliver)
          return () => undefined
        },
      }),
    } as unknown as DevRuntimeService
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(render(() => <FilesPane runtime={runtime} worktreeId="wt-a" />, container))
    const text = () => container.textContent ?? ''
    const lists = () => fake.calls.filter((call) => call.operation === 'dev.files.list').length
    await until(() => text().includes('alpha'), 'the root listing')
    for (const folder of folders) {
      const row = [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')].find(
        (candidate) => candidate.textContent?.includes(folder)
      )
      row?.click()
    }
    await until(() => text().split('inner.txt').length - 1 === folders.length, 'every folder open')
    await until(() => listing === 0, 'the folder listings to settle')
    await promisesSettled()
    const before = lists()
    peak = 0
    expect(deliveries).toHaveLength(1)
    for (let push = 0; push < 5; push += 1) {
      deliveries[0]!({ worktreeId: 'wt-a', generation: 1, reason: 'tree_changed' })
    }
    // Inside the debounce window nothing is re-listed yet.
    await pause(100)
    expect(lists()).toBe(before)
    // Then one pass re-lists the root and the six open folders, never more than four at once.
    await until(() => lists() >= before + folders.length + 1, 'the re-list pass', 3_000)
    await until(() => listing === 0, 'the re-list pass to settle')
    await promisesSettled()
    expect(lists()).toBe(before + folders.length + 1)
    expect(peak).toBe(4)
    // Every folder still shows its contents after the pass.
    expect(text().split('inner.txt').length - 1).toBe(folders.length)
  }, 10_000)
})

describe('Files re-lists only the open folders a push names (#359)', () => {
  test('a push naming changed directories re-lists just those, and one saying all re-lists every open folder', async () => {
    const folders = ['alpha', 'bravo', 'charlie']
    const fake = fakeRuntime(() => [{ id: 'wt-a', lifecycle: 'ready' }], 50, undefined, {
      directories: folders,
    })
    const deliveries: Array<(event: unknown) => void> = []
    const runtime = {
      ...fake.runtime,
      events: () => ({
        on: (_name: string, _scope: unknown, deliver: (event: unknown) => void) => {
          deliveries.push(deliver)
          return () => undefined
        },
      }),
    } as unknown as DevRuntimeService
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(render(() => <FilesPane runtime={runtime} worktreeId="wt-a" />, container))
    const text = () => container.textContent ?? ''
    const listings = () =>
      fake.calls
        .filter((call) => call.operation === 'dev.files.list')
        .map((call) => (call.body.path as { relativePath: string }).relativePath)
    await until(() => text().includes('alpha'), 'the root listing')
    // One at a time: each open waits for its listing to show.
    for (const [opened, folder] of folders.entries()) {
      const row = [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')].find(
        (candidate) => candidate.textContent?.includes(folder)
      )
      row?.click()
      await until(() => text().split('inner.txt').length - 1 === opened + 1, `${folder} open`)
    }
    await promisesSettled()
    const push = (directories?: unknown) =>
      deliveries[0]!({
        worktreeId: 'wt-a',
        generation: 1,
        reason: 'tree_changed',
        ...(directories === undefined ? {} : { directories }),
      })
    const relisted = async (act: () => void, expected: number) => {
      const before = listings().length
      act()
      await until(() => listings().length >= before + expected, 'the re-list pass', 3_000)
      // Past the debounce once more, so a pass that listed too much would show.
      await pause(300)
      await promisesSettled()
      return listings().slice(before)
    }

    // Two pushes of one burst, naming an open folder and folders the pane does not hold.
    expect(
      await relisted(() => {
        push(['bravo', 'bravo/deeper'])
        push(['not-open'])
      }, 1)
    ).toEqual(['bravo'])
    // The root is a directory like any other.
    expect(await relisted(() => push(['']), 1)).toEqual(['.'])
    // A push saying all, or one from a shell that names nothing, re-lists every open folder.
    expect((await relisted(() => push('all'), 4)).toSorted()).toEqual(['.', ...folders].toSorted())
    expect((await relisted(() => push(), 4)).toSorted()).toEqual(['.', ...folders].toSorted())
    // A burst naming one folder that a push saying all joins re-lists everything once.
    expect(
      (
        await relisted(() => {
          push(['alpha'])
          push('all')
        }, 4)
      ).toSorted()
    ).toEqual(['.', ...folders].toSorted())
    expect(text().split('inner.txt').length - 1).toBe(folders.length)
  }, 15_000)
})

describe('a worktree switch with reads in flight', () => {
  test("Source Control never shows the previous worktree's status or history under the new one", async () => {
    // Reads held by key (`operation:worktreeId`) until the test releases them.
    const gates = new Map<string, () => void>()
    const holding = new Set<string>(['dev.git.status:wt-a', 'dev.git.history:wt-a'])
    const hold = (operation: string, worktreeId: string | undefined) => {
      const key = `${operation}:${worktreeId ?? ''}`
      if (!holding.has(key)) return undefined
      return new Promise<void>((resolve) => gates.set(key, resolve))
    }
    const release = (key: string) => {
      holding.delete(key)
      const open = gates.get(key)
      gates.delete(key)
      open?.()
    }
    const { runtime } = fakeRuntime(
      () => [
        { id: 'wt-a', lifecycle: 'ready' },
        { id: 'wt-b', lifecycle: 'ready' },
      ],
      50,
      undefined,
      {
        hold,
        entries: (id) => [
          { relativePath: `${id}-change.txt`, staged: '.', unstaged: 'M', untracked: false },
        ],
        history: (id) => [`${id} commit`],
      }
    )
    const [selected, setSelected] = createSignal('wt-a')
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(() => <SourceControlPane runtime={runtime} worktreeId={selected()} />, container)
    )
    const text = () => container.textContent ?? ''
    // A's status and history reads are in flight.
    await until(
      () => gates.has('dev.git.status:wt-a') && gates.has('dev.git.history:wt-a'),
      "A's held reads"
    )
    // Switch to B and hold B's context lookup and its status/history reads.
    holding.add('dev.worktree.list:')
    holding.add('dev.git.status:wt-b')
    holding.add('dev.git.history:wt-b')
    setSelected('wt-b')
    await until(() => gates.has('dev.worktree.list:'), "B's context lookup")
    // A's reads complete while B is still resolving.
    release('dev.git.status:wt-a')
    release('dev.git.history:wt-a')
    // A's rows would be drawn by the promise work the releases queued.
    await promisesSettled()
    expect(text()).not.toContain('wt-a-change.txt')
    expect(text()).not.toContain('wt-a commit')
    // B's context resolves; its own reads are still pending, so nothing of A may show.
    release('dev.worktree.list:')
    await until(
      () => gates.has('dev.git.status:wt-b') && gates.has('dev.git.history:wt-b'),
      "B's held reads"
    )
    await promisesSettled()
    expect(text()).not.toContain('wt-a-change.txt')
    expect(text()).not.toContain('wt-a commit')
    // B's reads complete: B's rows show, A's never do.
    release('dev.git.status:wt-b')
    release('dev.git.history:wt-b')
    await until(() => text().includes('wt-b-change.txt'), "B's status rows")
    await until(() => text().includes('wt-b commit'), "B's history")
    expect(text()).not.toContain('wt-a-change.txt')
    expect(text()).not.toContain('wt-a commit')
  })
})
