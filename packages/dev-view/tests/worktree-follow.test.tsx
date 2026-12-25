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
const { createSignal, flush } = await import('solid-js')
const { resetShortcuts, setShortcutChord } = await import('../src/shortcuts')
const { FilesPane } = await import('../src/files/files-pane')
const { SourceControlPane } = await import('../src/source-control/source-control-pane')
const { FileSourceControlSlot } = await import('../src/sidebar/file-source-control-slot')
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
  onDelete?: (relativePath: string) => void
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
      if (command.operation === 'dev.files.delete' && options.onDelete) {
        options.onDelete((body.path as { relativePath: string }).relativePath)
        return { ok: true, value: null }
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

/** The Rename row of the open file menu. */
const renameItem = () =>
  [...document.querySelectorAll('[role="menuitem"]')].find((item) =>
    item.textContent?.includes('Rename')
  )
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

  test('Rename in a file menu names the keys chosen for it, and none while off', async () => {
    const { runtime } = fakeRuntime(() => [{ id: 'wt-a', lifecycle: 'ready' }])
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(resetShortcuts)
    disposers.push(render(() => <FilesPane runtime={runtime} worktreeId="wt-a" />, container))
    const more = () =>
      container.querySelector<HTMLButtonElement>('[aria-label="More actions for wt-a.txt"]')
    await until(() => more() !== null, 'the file row')
    more()!.click()
    await until(() => renameItem() !== undefined, 'the file menu')
    expect(renameItem()!.getAttribute('aria-keyshortcuts')).toBe('F2')
    expect(renameItem()!.textContent).toBe('RenameF2')
    expect(setShortcutChord('focus.files-rename', { key: 'f4' })).toEqual({ ok: true })
    flush()
    expect(renameItem()!.getAttribute('aria-keyshortcuts')).toBe('F4')
    expect(renameItem()!.textContent).toBe('RenameF4')
    expect(setShortcutChord('focus.files-rename', null)).toEqual({ ok: true })
    flush()
    expect(renameItem()!.hasAttribute('aria-keyshortcuts')).toBe(false)
    expect(renameItem()!.textContent).toBe('Rename')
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

  test.each(['files', 'source_control'] as const)(
    'a selected project with no checkout shows none in %s, not another project',
    async (pane) => {
      // A project folder that is no Git repository: Git showed, and could commit and publish, the
      // branch of the first ready worktree on the node, which was another project's.
      const { runtime, calls } = fakeRuntime(() => [{ id: 'wt-other-project', lifecycle: 'ready' }])
      const container = document.createElement('div')
      document.body.appendChild(container)
      const shown = { pane, side: 'left', visible: true, width: 300 } as const
      disposers.push(
        render(
          () => (
            <FileSourceControlSlot
              panes={[
                { ...shown, pane: 'files' },
                { ...shown, pane: 'source_control' },
              ]}
              visiblePane={shown}
              runtime={runtime}
              runtimeSessionId={undefined}
              projectSelected
              sessionWorktreeId={undefined}
              location={undefined}
              scope={scope}
              openPath={undefined}
              followFolder={undefined}
              externalOpen={undefined}
              capabilityOf={() => ({ granted: true })}
              onShow={() => undefined}
              onCollapse={() => undefined}
              parts={{
                Bar: (props) => <p>{props.label}</p>,
                FilesPane,
                SourceControlPane,
                LocationFilesPane: () => <></>,
                LocationChangesPane: () => <></>,
              }}
            />
          ),
          container
        )
      )
      await promisesSettled()
      await pause(20)
      await promisesSettled()
      expect(container.textContent).not.toContain('wt-other-project')
      if (pane === 'files') {
        // It said "Select a project to browse files." with a project selected.
        expect(container.textContent).toContain(
          'Files shows projects that are the main folder of a Git repository.'
        )
        expect(container.textContent).not.toContain('Select a project')
      }
      expect(targets(calls, 'dev.files.list')).toEqual([])
      expect(targets(calls, 'dev.git.status')).toEqual([])
    }
  )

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

  test('emptying the filter box also ends the search inside files', async () => {
    const { runtime } = fakeRuntime(() => [{ id: 'wt-a', lifecycle: 'ready' }])
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(render(() => <FilesPane runtime={runtime} worktreeId="wt-a" />, container))
    await until(() => (container.textContent ?? '').includes('folder'), 'the root listing')
    const box = container.querySelector<HTMLInputElement>('[aria-label="Filter files"]')!
    const fill = (text: string) => {
      box.value = text
      box.dispatchEvent(new InputEvent('input', { bubbles: true }))
    }
    const results = () => container.querySelector('[aria-label="Content search results"]')
    fill('inner')
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await until(() => results() !== null, 'the search results')
    fill('')
    await until(() => results() === null, 'the results to close')
  })

  test('New file goes to the root until a row is picked, then to the picked folder', async () => {
    const { runtime, calls } = fakeRuntime(() => [{ id: 'wt-a', lifecycle: 'ready' }])
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(render(() => <FilesPane runtime={runtime} worktreeId="wt-a" />, container))
    const created = () =>
      calls
        .filter((call) => call.operation === 'dev.files.create')
        .map((call) => (call.body.path as { relativePath: string }).relativePath)
    const make = async (name: string) => {
      const before = created().length
      const button = container.querySelector<HTMLButtonElement>('[aria-label="New file"]')!
      button.focus()
      button.click()
      await until(() => container.querySelector('[aria-label="New file name"]') !== null, 'the row')
      const input = container.querySelector<HTMLInputElement>('[aria-label="New file name"]')!
      input.value = name
      input.dispatchEvent(new InputEvent('input', { bubbles: true }))
      await promisesSettled()
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await until(() => created().length > before, 'the create command')
      // This runtime refuses the command, which leaves the name row open.
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await until(() => container.querySelector('[aria-label="New file name"]') === null, 'no row')
    }
    await until(() => (container.textContent ?? '').includes('folder'), 'the root listing')
    await make('top.txt')
    expect(created()).toEqual(['top.txt'])
    const folder = [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')].find((row) =>
      row.textContent?.includes('folder')
    )!
    folder.focus()
    await make('inside.txt')
    expect(created()).toEqual(['top.txt', 'folder/inside.txt'])
  })

  test('deleting a file moves on to the next row, not the top of the tree', async () => {
    let extra = ['one.txt', 'three.txt', 'two.txt']
    const { runtime } = fakeRuntime(() => [{ id: 'wt-a', lifecycle: 'ready' }], 50, undefined, {
      extraRoot: () => extra,
      onDelete: (path) => (extra = extra.filter((name) => name !== path)),
    })
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(render(() => <FilesPane runtime={runtime} worktreeId="wt-a" />, container))
    const row = (id: string) => container.querySelector<HTMLElement>(`[data-tree-id="${id}"]`)
    await until(() => row('one.txt') !== null, 'the root listing')
    row('one.txt')!.focus()
    const press = () =>
      row('one.txt')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    await promisesSettled()
    press()
    await until(() => row('one.txt')!.textContent!.includes('Confirm'), 'the delete question')
    press()
    await until(() => row('one.txt') === null, 'the file to go')
    await promisesSettled()
    expect((document.activeElement as HTMLElement).dataset.treeId).toBe('three.txt')
  })

  test('a picked file removed on disk hands its place to the next row', async () => {
    let extra = ['one.txt', 'three.txt', 'two.txt']
    const { runtime } = fakeRuntime(() => [{ id: 'wt-a', lifecycle: 'ready' }], 50, undefined, {
      extraRoot: () => extra,
    })
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(render(() => <FilesPane runtime={runtime} worktreeId="wt-a" />, container))
    const row = (id: string) => container.querySelector<HTMLElement>(`[data-tree-id="${id}"]`)
    const tabStop = () =>
      container.querySelector<HTMLElement>('[data-tree-id][tabindex="0"]')?.dataset.treeId
    await until(() => row('three.txt') !== null, 'the root listing')
    row('three.txt')!.focus()
    await until(() => tabStop() === 'three.txt', 'the picked row')
    const refresh = async () => {
      container.querySelector<HTMLElement>('[aria-label="Refresh files"]')!.click()
      await promisesSettled()
    }
    extra = ['one.txt', 'two.txt']
    await refresh()
    await until(() => row('three.txt') === null, 'the file to go')
    expect(tabStop()).toBe('two.txt')
    // And again, for the row that took over.
    extra = ['one.txt']
    await refresh()
    await until(() => row('two.txt') === null, 'the second file to go')
    expect(tabStop()).toBe('wt-a.txt')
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

  test('the bar over Git names the branch a checkout in a terminal moved to', async () => {
    let head = 'wt-a'
    let push: ((event: unknown) => void) | undefined
    const { runtime } = fakeRuntime(
      () => [{ id: 'wt-a', lifecycle: 'ready' }],
      50,
      async () => head
    )
    const container = document.createElement('div')
    document.body.appendChild(container)
    const shown = { pane: 'source_control', side: 'left', visible: true, width: 300 } as const
    disposers.push(
      render(
        () => (
          <FileSourceControlSlot
            panes={[{ ...shown, pane: 'files' }, shown]}
            visiblePane={shown}
            runtime={Object.assign(runtime, {
              events: () => ({
                on: (_name: string, _scope: unknown, listener: typeof push) => {
                  push = listener
                  return () => undefined
                },
              }),
            })}
            runtimeSessionId="ses-1"
            sessionWorktreeId="wt-a"
            location={undefined}
            scope={scope}
            openPath={undefined}
            followFolder={undefined}
            externalOpen={undefined}
            capabilityOf={() => ({ granted: true })}
            onShow={() => undefined}
            onCollapse={() => undefined}
            parts={{
              Bar: (props) => <p data-bar="">{props.label}</p>,
              FilesPane,
              SourceControlPane,
              LocationFilesPane: () => <></>,
              LocationChangesPane: () => <></>,
            }}
          />
        ),
        container
      )
    )
    const bar = () => container.querySelector('[data-bar]')?.textContent
    await until(() => bar() === 'wt-a' && push !== undefined, 'the branch at first')
    // `git switch -c topic`: the worktree record still names the branch it was added with.
    head = 'topic'
    push?.({
      worktreeId: 'wt-a',
      generation: 1,
      revision: 2,
      reason: 'tree_changed',
      directories: 'all',
    })
    await until(() => bar() === 'topic', 'the new branch')
  })
})

function type(field: HTMLInputElement, value: string) {
  field.value = value
  field.dispatchEvent(new InputEvent('input', { bubbles: true }))
}
const press = (target: Element, key: string, init: KeyboardEventInit = {}) =>
  target.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  )
const match = (worktreeId: string, relativePath: string) => ({
  path: { worktreeId, rootIdentity, relativePath },
  identity: rootIdentity,
  line: 1,
  column: 1,
  preview: 'hit',
  ranges: [],
})

describe('Files actions on the shown tree', () => {
  type Reply = Readonly<{ ok: boolean; value?: unknown; error?: unknown }>
  /** The pane on `wt-a`, with `answer` taking the operations a test decides itself. */
  async function openPane(
    answer: (command: Command) => Promise<Reply> | undefined,
    options: FakeOptions = {}
  ) {
    const fake = fakeRuntime(
      () => [
        { id: 'wt-a', lifecycle: 'ready' },
        { id: 'wt-b', lifecycle: 'ready' },
      ],
      50,
      undefined,
      options
    )
    const base = fake.runtime as unknown as { execute: (command: Command) => Promise<Reply> }
    const sent: Command[] = []
    const deliveries: Array<(event: unknown) => void> = []
    const runtime = {
      ...fake.runtime,
      execute: (command: Command) => {
        sent.push(command)
        return answer(command) ?? base.execute(command)
      },
      events: () => ({
        on: (_name: string, _scope: unknown, deliver: (event: unknown) => void) => {
          deliveries.push(deliver)
          return () => undefined
        },
      }),
    } as unknown as DevRuntimeService
    const [selected, setSelected] = createSignal('wt-a')
    const container = document.createElement('div')
    document.body.appendChild(container)
    const opened: string[] = []
    disposers.push(
      render(
        () => (
          <FilesPane
            runtime={runtime}
            worktreeId={selected()}
            onOpenFile={(request) => opened.push(request.relativePath)}
          />
        ),
        container
      )
    )
    const text = () => container.textContent ?? ''
    await until(() => text().includes('wt-a.txt'), 'the first tree')
    const input = (label: string) =>
      container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
    const count = (operation: string) =>
      sent.filter((command) => command.operation === operation).length
    const rename = async (name: string) => {
      const row = [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')].find((item) =>
        item.textContent?.includes(name)
      )!
      row.focus()
      await promisesSettled()
      press(row, 'F2')
      await until(() => input(`Rename ${name}`) !== null, 'the rename box')
      return input(`Rename ${name}`)!
    }
    const row = (id: string) => container.querySelector<HTMLElement>(`[data-tree-id="${id}"]`)
    return { container, text, input, sent, count, rename, deliveries, setSelected, opened, row }
  }

  test('the filter finds files in folders that were never opened, in the worktree on screen', async () => {
    const pane = await openPane((command) => {
      if (command.operation === 'dev.files.stat')
        return Promise.resolve({ ok: true, value: { identity: rootIdentity } })
      return command.operation === 'dev.files.find'
        ? Promise.resolve({
            ok: true,
            value: {
              items:
                command.body.query === 'deep'
                  ? [{ relativePath: `a/b/deep-${String(command.body.worktreeId)}.txt` }]
                  : [],
            },
          })
        : undefined
    })
    type(pane.input('Filter files')!, 'deep')
    await until(() => pane.text().includes('a/b/deep-wt-a.txt'), 'the file in a closed folder')
    pane.setSelected('wt-b')
    await until(() => pane.text().includes('a/b/deep-wt-b.txt'), "the other worktree's file")
    expect(pane.text()).not.toContain('a/b/deep-wt-a.txt')
    const row = [...pane.container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('deep-wt-b')
    )!
    row.click()
    await until(() => pane.opened.length === 1, 'the opened file')
    expect(pane.opened).toEqual(['a/b/deep-wt-b.txt'])
    type(pane.input('Filter files')!, 'nowhere')
    await until(() => pane.text().includes('No match'), 'the words for no result')
  })

  test('a slow search never replaces the results of a newer one or of another worktree', async () => {
    const replies = new Map<string, (reply: Reply) => void>()
    const pane = await openPane((command) =>
      command.operation === 'dev.files.search'
        ? new Promise((resolve) => replies.set(command.body.query as string, resolve))
        : undefined
    )
    const search = async (query: string) => {
      const box = pane.input('Filter files')!
      type(box, query)
      press(box, 'Enter')
      await until(() => replies.has(query), `the search for ${query}`)
    }
    const answer = (query: string) =>
      replies.get(query)!({ ok: true, value: { items: [match('wt-a', `${query}-result.txt`)] } })
    await search('older')
    // A search still running has not found nothing.
    expect(pane.text()).not.toContain('No matches')
    await search('newer')
    answer('newer')
    await until(() => pane.text().includes('newer-result.txt'), 'the newer results')
    answer('older')
    await promisesSettled()
    expect(pane.text()).toContain('newer-result.txt')
    expect(pane.text()).not.toContain('older-result.txt')

    await search('left')
    pane.setSelected('wt-b')
    await promisesSettled()
    answer('left')
    await promisesSettled()
    expect(pane.text()).not.toContain('left-result.txt')
  })

  test('Rename takes the keyboard, and an unchanged name just closes it', async () => {
    const pane = await openPane((command) =>
      command.operation === 'dev.files.rename'
        ? Promise.resolve({ ok: false, error: { code: 'path_collision', message: 'taken' } })
        : undefined
    )
    const box = await pane.rename('wt-a.txt')
    await promisesSettled()
    expect(document.activeElement).toBe(box)
    press(box, 'Enter')
    await promisesSettled()
    expect(pane.count('dev.files.rename')).toBe(0)
    expect(pane.input('Rename wt-a.txt')).toBeNull()
  })

  test('a name typed after "already exists" is renamed to, and the existing file is left alone', async () => {
    const pane = await openPane(
      (command) => {
        if (command.operation !== 'dev.files.rename') return undefined
        const to = (command.body.to as { relativePath: string }).relativePath
        return Promise.resolve(
          to === 'taken.txt'
            ? { ok: false, error: { code: 'path_collision', message: 'taken' } }
            : { ok: true, value: {} }
        )
      },
      { extraRoot: () => ['taken.txt'] }
    )
    const box = await pane.rename('wt-a.txt')
    type(box, 'taken.txt')
    await promisesSettled()
    press(box, 'Enter')
    const confirm = () => pane.container.querySelector('[aria-label="Confirm overwrite taken.txt"]')
    await until(() => confirm() !== null, 'the overwrite question')
    type(box, 'free.txt')
    await promisesSettled()
    expect(confirm()).toBeNull()
    press(box, 'Enter')
    await until(() => pane.count('dev.files.rename') === 2, 'the second rename')
    await promisesSettled()
    const last = pane.sent.filter((command) => command.operation === 'dev.files.rename').at(-1)!
    expect((last.body.to as { relativePath: string }).relativePath).toBe('free.txt')
    expect(pane.count('dev.files.renameOverwritePlan')).toBe(0)
    expect(pane.count('dev.files.stat')).toBe(0)
  })

  test('holding Delete or Enter down asks once and never answers its own question', async () => {
    const pane = await openPane((command) =>
      command.operation === 'dev.files.rename'
        ? Promise.resolve({ ok: false, error: { code: 'path_collision', message: 'taken' } })
        : undefined
    )
    const row = pane.row('wt-a.txt')!
    row.focus()
    await promisesSettled()
    press(row, 'Delete')
    await until(() => row.textContent!.includes('Confirm'), 'the delete question')
    press(row, 'Delete', { repeat: true })
    await promisesSettled()
    expect(pane.count('dev.files.delete')).toBe(0)

    const box = await pane.rename('wt-a.txt')
    type(box, 'taken.txt')
    await promisesSettled()
    press(box, 'Enter')
    await until(() => pane.text().includes('Overwrite'), 'the overwrite question')
    press(box, 'Enter', { repeat: true })
    await promisesSettled()
    expect(pane.count('dev.files.stat')).toBe(0)
  })

  test('Escape takes back a delete that was asked for', async () => {
    const pane = await openPane(() => undefined)
    const row = pane.row('wt-a.txt')!
    row.focus()
    await promisesSettled()
    press(row, 'Delete')
    await until(() => row.textContent!.includes('Confirm'), 'the delete question')
    press(row, 'Escape')
    await until(() => !row.textContent!.includes('Confirm'), 'the question to close')
    press(row, 'Delete')
    await until(() => row.textContent!.includes('Confirm'), 'the question again')
    expect(pane.count('dev.files.delete')).toBe(0)
  })

  test('Enter that accepts a Japanese or Chinese suggestion does not commit the name', async () => {
    const pane = await openPane(() => undefined)
    pane.container.querySelector<HTMLButtonElement>('[aria-label="New file"]')!.click()
    await until(() => pane.input('New file name') !== null, 'the name row')
    const box = pane.input('New file name')!
    type(box, 'にほん')
    await promisesSettled()
    press(box, 'Enter', { isComposing: true })
    await promisesSettled()
    expect(pane.count('dev.files.create')).toBe(0)
    press(box, 'Escape')
    await until(() => pane.input('New file name') === null, 'no name row')
    const rename = await pane.rename('wt-a.txt')
    type(rename, 'にほん')
    await promisesSettled()
    press(rename, 'Enter', { isComposing: true })
    await promisesSettled()
    expect(pane.count('dev.files.rename')).toBe(0)
  })

  test('Quick open keeps searching the whole project after one refused search', async () => {
    let failing = true
    const pane = await openPane((command) => {
      if (command.operation !== 'dev.files.find') return undefined
      if (failing)
        return Promise.resolve({ ok: false, error: { code: 'unavailable', message: 'restarting' } })
      const path = `${command.body.worktreeId}/deep/${command.body.query}.ts`
      return Promise.resolve({ ok: true, value: { items: [{ relativePath: path }] } })
    })
    const openBox = async () => {
      pane.container.querySelector<HTMLButtonElement>('[data-quick-open-opener]')!.click()
      await until(() => pane.input('Quick open') !== null, 'the search box')
      return pane.input('Quick open')!
    }
    const box = await openBox()
    await promisesSettled()
    expect(pane.text()).not.toContain('No match')
    type(box, 'one')
    await until(() => pane.count('dev.files.find') === 1, 'the refused search', 3_000)
    await promisesSettled()
    failing = false
    type(box, 'two')
    await until(() => pane.text().includes('wt-a/deep/two.ts'), 'the match', 3_000)

    // Enter that accepts a suggestion is not Enter on the top match.
    press(box, 'Enter', { isComposing: true })
    await promisesSettled()
    expect(pane.input('Quick open')).not.toBeNull()
    press(box, 'Escape')
    await until(() => pane.input('Quick open') === null, 'no search box')

    // The other project is never offered this one's files, not even until its own search answers.
    pane.setSelected('wt-b')
    await until(() => pane.text().includes('wt-b.txt'), 'the second tree')
    type(await openBox(), 'two')
    await promisesSettled()
    expect(pane.text()).not.toContain('wt-a/deep/two.ts')
    await until(() => pane.text().includes('wt-b/deep/two.ts'), 'its own match', 3_000)
  }, 10_000)

  test('Refresh loads the tree again after it could not be loaded', async () => {
    let failing = false
    const pane = await openPane((command) =>
      failing && command.operation === 'dev.files.list'
        ? Promise.resolve({ ok: false, error: { code: 'timeout', message: 'busy' } })
        : undefined
    )
    failing = true
    pane.setSelected('wt-b')
    await until(() => pane.text().includes('Busy'), 'the reason')
    failing = false
    pane.container.querySelector<HTMLButtonElement>('[aria-label="Refresh files"]')!.click()
    await until(() => pane.text().includes('wt-b.txt'), 'the tree', 3_000)
  })

  test('a file deleted while the tree re-lists still moves on to the next row', async () => {
    let extra = ['one.txt', 'three.txt', 'two.txt']
    let finish: ((reply: Reply) => void) | undefined
    const pane = await openPane(
      (command) =>
        command.operation === 'dev.files.delete'
          ? new Promise((resolve) => {
              extra = extra.filter((name) => name !== 'one.txt')
              finish = resolve
            })
          : undefined,
      { extraRoot: () => extra }
    )
    pane.row('one.txt')!.focus()
    await promisesSettled()
    press(pane.row('one.txt')!, 'Delete')
    await until(() => pane.text().includes('Confirm'), 'the delete question')
    press(pane.row('one.txt')!, 'Delete')
    await until(() => finish !== undefined, 'the delete')
    pane.deliveries[0]!({
      worktreeId: 'wt-a',
      generation: 1,
      reason: 'tree_changed',
      directories: [''],
    })
    await until(() => pane.row('one.txt') === null, 'the watcher to drop the row', 3_000)
    finish!({ ok: true, value: null })
    await promisesSettled()
    expect((document.activeElement as HTMLElement).dataset.treeId).toBe('three.txt')
  })

  test('a new file the tree leaves out (a dotfile, with hidden files off) still opens', async () => {
    const pane = await openPane((command) =>
      command.operation === 'dev.files.create'
        ? Promise.resolve({ ok: true, value: { identity: { mtimeNs: '9', size: '0' } } })
        : undefined
    )
    pane.container.querySelector<HTMLButtonElement>('[aria-label="New file"]')!.click()
    await until(() => pane.input('New file name') !== null, 'the name row')
    const box = pane.input('New file name')!
    type(box, '.env')
    await promisesSettled()
    press(box, 'Enter')
    await promisesSettled()
    expect(pane.opened).toEqual(['.env'])
  })

  test('a listing that failed once is read again, so the tree keeps following the disk', async () => {
    let failing = false
    let extra: readonly string[] = []
    const pane = await openPane(
      (command) =>
        failing && command.operation === 'dev.files.list'
          ? Promise.resolve({ ok: false, error: { code: 'timeout', message: 'busy' } })
          : undefined,
      { extraRoot: () => extra }
    )
    const push = () =>
      pane.deliveries[0]!({
        worktreeId: 'wt-a',
        generation: 1,
        reason: 'tree_changed',
        directories: [''],
      })
    failing = true
    const before = pane.count('dev.files.list')
    push()
    await until(() => pane.count('dev.files.list') > before, 'the failed listing', 3_000)
    await promisesSettled()
    failing = false
    extra = ['made-later.txt']
    push()
    await until(() => pane.text().includes('made-later.txt'), 'the new file', 3_000)
  }, 10_000)
})
