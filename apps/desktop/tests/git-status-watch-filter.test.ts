import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  STATUS_WATCHER_LIMITS,
  createWorktreeStatusWatcher,
  statusWatchRelevant,
  type StatusWatchEvent,
} from '../shell/src/dev-runtime/git/status-watcher'

test('worktree edits and the git entries that move status are relevant', () => {
  for (const path of [
    'src/app.ts',
    'README.md',
    'packages/web/src/dist.ts',
    '.gitignore',
    '.git',
    '.git/index',
    '.git/HEAD',
    '.git/MERGE_HEAD',
    '.git/packed-refs',
    '.git/config',
    '.git/info/exclude',
    '.git/refs/heads/main',
    'src\\windows\\path.ts',
    // A directory name alone proves nothing: git decides, for the top-level directory (see below).
    'dist/index.js',
    'apps/web/dist/client/index.html',
    'node_modules/pkg/index.js',
    'crates/core/target/debug/build',
  ])
    expect([path, statusWatchRelevant(path)]).toEqual([path, true])
})

test('git internals are not', () => {
  for (const path of [
    '.git/objects/ab/cdef',
    '.git/index.lock',
    '.git/config.lock',
    '.git/logs/HEAD',
    '.git/FETCH_HEAD',
  ])
    expect([path, statusWatchRelevant(path)]).toEqual([path, false])
})

test('an event without a filename always counts', () => {
  expect(statusWatchRelevant(null)).toBe(true)
  expect(statusWatchRelevant(undefined)).toBe(true)
  expect(statusWatchRelevant(Buffer.from('.git/objects/x'))).toBe(false)
})

/** A watcher on a scripted handle and a manual coalesce timer, with git's
 *  ignored-directory answers scripted per directory. */
function filteredWatcher(answers: Record<string, boolean> | undefined) {
  const root = mkdtempSync(join(tmpdir(), 'adea-status-filter-'))
  mkdirSync(join(root, '.git'))
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  let onEvent: ((filename?: string | Buffer | null) => void) | undefined
  let pending: (() => void) | undefined
  const asked: string[] = []
  const events: StatusWatchEvent[] = []
  const watcher = createWorktreeStatusWatcher<string>({
    worktreeId: 'wt-filter',
    generation: 1,
    canonicalRoot: root,
    onChange: (event) => events.push(event),
    openWatcher: (handlers) => {
      onEvent = handlers.onEvent
      return { close: () => undefined }
    },
    schedule: (fn, ms) => {
      expect(ms).toBe(STATUS_WATCHER_LIMITS.coalesceMs)
      pending = fn
      return () => {
        pending = undefined
      }
    },
    ...(answers
      ? {
          isIgnoredDirectory: async (directory: string) => {
            asked.push(directory)
            return answers[directory] ?? false
          },
        }
      : {}),
  })
  watcher.start()
  return {
    asked,
    /** Fires one event, closes its coalesce window, and reports whether it invalidated. */
    async fire(filename: string): Promise<boolean> {
      const before = events.filter((event) => event.reason === 'tree_changed').length
      onEvent?.(filename)
      pending?.()
      pending = undefined
      // Let a lookup the event started settle before the next event.
      for (let round = 0; round < 5; round += 1) await Promise.resolve()
      return events.filter((event) => event.reason === 'tree_changed').length > before
    },
    stop: () => {
      watcher.stop()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

test('an edit to a tracked dist/ file always invalidates', async () => {
  const watched = filteredWatcher({ dist: false })
  try {
    expect(await watched.fire('dist/index.js')).toBe(true)
    // Git answered "not ignored": later edits keep invalidating.
    expect(await watched.fire('dist/index.js')).toBe(true)
    expect(await watched.fire('dist/nested/chunk.js')).toBe(true)
    expect(watched.asked).toEqual(['dist'])
  } finally {
    watched.stop()
  }
})

test('a nested build directory has no name-based exemption: only its top-level directory answer counts', async () => {
  // git calls `apps/web/dist` ignored, but `apps` is not: nothing under `apps` is dropped.
  const watched = filteredWatcher({ 'apps/web/dist': true, crates: true })
  try {
    expect(await watched.fire('apps/web/dist/client/index.html')).toBe(true)
    expect(await watched.fire('apps/web/dist/client/app.js')).toBe(true)
    expect(await watched.fire('apps/web/src/app.ts')).toBe(true)
    // An ignored top-level directory covers everything beneath it, nested build folders included.
    expect(await watched.fire('crates/core/target/debug/build')).toBe(true)
    expect(await watched.fire('crates/core/target/debug/deps/x')).toBe(false)
    // Only top-level directories are ever asked.
    expect(watched.asked).toEqual(['apps', 'crates'])
  } finally {
    watched.stop()
  }
})

test('gitignored churn under any top-level directory is dropped once git has said so', async () => {
  const watched = filteredWatcher({ coverage: true, '.cache': true })
  try {
    expect(await watched.fire('coverage/lcov.info')).toBe(true)
    expect(await watched.fire('coverage/lcov.info')).toBe(false)
    expect(await watched.fire('.cache/x/y.bin')).toBe(true)
    expect(await watched.fire('.cache/x/z.bin')).toBe(false)
    // A top-level directory git does not ignore is never dropped.
    expect(await watched.fire('src/app.ts')).toBe(true)
    expect(await watched.fire('src/app.ts')).toBe(true)
    expect(watched.asked).toEqual(['coverage', '.cache', 'src'])
  } finally {
    watched.stop()
  }
})

test("ADEA's own .adea folder: its worktrees' entries invalidate, their checkouts' churn does not", async () => {
  // `/.adea/worktrees/` is in info/exclude, so git calls the worktrees folder ignored even when the
  // repository tracks its own `.adea/actions.json` (adea#396). A worktree made in (or removed from)
  // `.adea/worktrees` must still reach the Files tree, which re-lists on these events.
  const watched = filteredWatcher({ '.adea/worktrees': true, '.adea': false })
  try {
    expect(await watched.fire('.adea/worktrees/calm-otter/README.md')).toBe(true)
    expect(await watched.fire('.adea/worktrees/calm-otter/src/app.ts')).toBe(false)
    expect(await watched.fire('.adea/worktrees/brisk-heron')).toBe(true)
    expect(await watched.fire('.adea/worktrees/brisk-heron')).toBe(true)
    expect(await watched.fire('.adea/worktrees')).toBe(true)
    expect(await watched.fire('.adea/actions.json')).toBe(true)
    expect(watched.asked).toEqual(['.adea/worktrees'])
  } finally {
    watched.stop()
  }
})

test('at most four ignore lookups run at once; a directory past the bound is asked on its next event', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adea-status-bound-'))
  mkdirSync(join(root, '.git'))
  let onEvent: ((filename?: string | Buffer | null) => void) | undefined
  const asked: string[] = []
  const settle: Array<() => void> = []
  const watcher = createWorktreeStatusWatcher({
    worktreeId: 'wt-bound',
    generation: 1,
    canonicalRoot: root,
    openWatcher: (handlers) => {
      onEvent = handlers.onEvent
      return { close: () => undefined }
    },
    schedule: () => () => undefined,
    isIgnoredDirectory: (directory) => {
      asked.push(directory)
      return new Promise<boolean>((resolve) => settle.push(() => resolve(false)))
    },
  })
  try {
    watcher.start()
    for (const directory of ['a', 'b', 'c', 'd', 'e']) onEvent?.(`${directory}/f.txt`)
    expect(asked).toEqual(['a', 'b', 'c', 'd'])
    for (const release of settle.splice(0)) release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    onEvent?.('e/f.txt')
    expect(asked).toEqual(['a', 'b', 'c', 'd', 'e'])
  } finally {
    watcher.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('onTreeMoved reports relevant events and emitted invalidations, never a dropped event', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adea-status-moved-'))
  mkdirSync(join(root, '.git'))
  let onEvent: ((filename?: string | Buffer | null) => void) | undefined
  let moved = 0
  const events: StatusWatchEvent[] = []
  const watcher = createWorktreeStatusWatcher({
    worktreeId: 'wt-moved',
    generation: 1,
    canonicalRoot: root,
    onChange: (event) => events.push(event),
    onTreeMoved: () => {
      moved += 1
    },
    openWatcher: (handlers) => {
      onEvent = handlers.onEvent
      return { close: () => undefined }
    },
    schedule: () => () => undefined,
    isIgnoredDirectory: async () => true,
  })
  try {
    watcher.start()
    // Unknown on the first event: relevant, so it moves the tree once and asks git.
    onEvent?.('out/a.js')
    expect(moved).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Git has said `out` is ignored: this event is dropped and moves nothing.
    onEvent?.('out/b.js')
    expect(moved).toBe(1)
    onEvent?.('.git/objects/ab/cdef')
    expect(moved).toBe(1)
    watcher.invalidate()
    expect(moved).toBe(2)
    expect(events.map((event) => event.reason)).toEqual(['tree_changed'])
  } finally {
    watcher.stop()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a .gitignore or index change forgets every answer', async () => {
  for (const change of [
    '.gitignore',
    'apps/web/.gitignore',
    '.git/info/exclude',
    '.git/index',
    '.git/config',
  ]) {
    const watched = filteredWatcher({ dist: true })
    try {
      expect(await watched.fire('dist/a.js')).toBe(true)
      expect(await watched.fire('dist/a.js')).toBe(false)
      expect(await watched.fire(change)).toBe(true)
      // The rules may now track or un-ignore dist/: invalidate and ask again.
      expect(await watched.fire('dist/a.js')).toBe(true)
      expect(await watched.fire('dist/a.js')).toBe(false)
      expect(watched.asked).toEqual(['dist', 'dist'])
    } finally {
      watched.stop()
    }
  }
})

test('without a git answer, build output still invalidates', async () => {
  const watched = filteredWatcher(undefined)
  try {
    expect(await watched.fire('node_modules/pkg/index.js')).toBe(true)
    expect(await watched.fire('node_modules/pkg/index.js')).toBe(true)
    expect(await watched.fire('.git/objects/ab/cdef')).toBe(false)
  } finally {
    watched.stop()
  }
})
