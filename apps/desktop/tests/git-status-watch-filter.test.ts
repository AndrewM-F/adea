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
    '.git/info/exclude',
    '.git/refs/heads/main',
    'src\\windows\\path.ts',
    // A build-output name alone proves nothing: git decides (see below).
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

test('build output git ignores is dropped once git has said so', async () => {
  const watched = filteredWatcher({ 'apps/web/dist': true, 'crates/core/target': true })
  try {
    // Unknown until git answers: the first event invalidates and asks.
    expect(await watched.fire('apps/web/dist/client/index.html')).toBe(true)
    expect(await watched.fire('apps/web/dist/client/app.js')).toBe(false)
    expect(await watched.fire('crates/core/target/debug/build')).toBe(true)
    expect(await watched.fire('crates/core/target/debug/deps/x')).toBe(false)
    // Source edits are never filtered.
    expect(await watched.fire('apps/web/src/app.ts')).toBe(true)
    expect(watched.asked).toEqual(['apps/web/dist', 'crates/core/target'])
  } finally {
    watched.stop()
  }
})

test('a .gitignore or index change forgets every answer', async () => {
  for (const change of ['.gitignore', 'apps/web/.gitignore', '.git/info/exclude', '.git/index']) {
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
