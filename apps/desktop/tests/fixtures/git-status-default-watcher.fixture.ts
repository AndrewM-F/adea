// Isolate the native handle double: production default selection and
// openRecursiveFsWatcher remain real, without polluting other test files.
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { mock } from 'bun:test'

const filesystem = await import('node:fs')
let callback: ((kind: string, filename: string) => void) | undefined
let failed: (() => void) | undefined
let opened = 0
let closed = 0
// A linked worktree: its `.git` is a file that names the folder holding its index and HEAD.
const linkedRoot = filesystem.mkdtempSync(join(tmpdir(), 'adea-linked-watcher-'))
const linkedGitDir = `${linkedRoot}-gitdir`
filesystem.writeFileSync(join(linkedRoot, '.git'), `gitdir: ../${basename(linkedGitDir)}\n`)
const linkedCallbacks = new Map<string, (kind: string, filename: string) => void>()
const linkedClosed: string[] = []
mock.module('node:fs', () => ({
  ...filesystem,
  watch: (root: string, options: { recursive: boolean }, listener: typeof callback) => {
    assert.deepEqual(options, { recursive: true })
    if (root === linkedRoot || root === linkedGitDir) {
      linkedCallbacks.set(root, listener!)
      return { on: () => undefined, close: () => linkedClosed.push(root) }
    }
    assert.equal(root, '/default-watcher-fixture')
    opened += 1
    callback = listener
    return {
      on: (event: string, errorListener: () => void) => {
        assert.equal(event, 'error')
        failed = errorListener
      },
      close: () => {
        closed += 1
      },
    }
  },
}))
const { createWorktreeStatusWatcher, STATUS_WATCHER_LIMITS } =
  await import('../../shell/src/dev-runtime/git/status-watcher')
let coalesced: (() => void) | undefined
const events: Array<{ reason: string; generation: number }> = []
const watcher = createWorktreeStatusWatcher({
  worktreeId: 'default-factory',
  generation: 1,
  canonicalRoot: '/default-watcher-fixture',
  // Deliberately no openWatcher: exercise the actual default selection.
  schedule: (fn, ms) => {
    assert.equal(ms, STATUS_WATCHER_LIMITS.coalesceMs)
    assert.equal(coalesced, undefined)
    coalesced = fn
    return () => {
      coalesced = undefined
    }
  },
  onChange: (event) => events.push(event),
})
try {
  watcher.start()
  assert.equal(opened, 1)
  assert.equal(watcher.snapshot().mode, 'watching')
  assert.deepEqual(events, [])
  assert.equal(coalesced, undefined)
  assert.ok(callback)
  // No setup callbacks are emitted by this handle. Only this explicit
  // target can schedule the production coalescer and invalidation.
  callback('change', 'touched.txt')
  assert.ok(coalesced, 'production factory must forward the native callback')
  ;(coalesced as () => void)()
  coalesced = undefined
  assert.deepEqual(
    events.map(({ reason, generation }) => ({ reason, generation })),
    [{ reason: 'tree_changed', generation: 1 }]
  )
  // A build-output name proves nothing on its own (dist/index.js may be
  // tracked): with no git answer the edit still invalidates.
  callback('change', 'dist/index.js')
  assert.ok(coalesced, 'a dist/ edit must reach the coalescer')
  ;(coalesced as () => void)()
  coalesced = undefined
  assert.equal(events.filter(({ reason }) => reason === 'tree_changed').length, 2)
  // Git's own object writes never do.
  callback('change', '.git/objects/ab/cdef')
  assert.equal(coalesced, undefined)
  assert.ok(failed)
  failed()
  assert.equal(watcher.snapshot().mode, 'degraded')
  assert.equal(closed, 1)
} finally {
  watcher.stop()
}
assert.equal(closed, 1)

const linkedEvents: unknown[] = []
const linked = createWorktreeStatusWatcher({
  worktreeId: 'linked',
  generation: 1,
  canonicalRoot: linkedRoot,
  schedule: (fn) => {
    coalesced = fn
    return () => undefined
  },
  onChange: (event) => linkedEvents.push(event.directories),
})
try {
  linked.start()
  const inGitDir = linkedCallbacks.get(linkedGitDir)
  assert.ok(inGitDir, 'the git folder of a linked worktree must be watched')
  // `git add` writes the index and `git commit` moves HEAD there, with no event under the root.
  for (const name of ['index', 'logs/HEAD']) {
    coalesced = undefined
    inGitDir('change', name)
    assert.ok(coalesced, `${name} must reach the coalescer`)
    ;(coalesced as () => void)()
  }
  assert.deepEqual(linkedEvents, [['.git'], ['.git']])
  coalesced = undefined
  inGitDir('change', 'index.lock')
  assert.equal(coalesced, undefined)
} finally {
  linked.stop()
  filesystem.rmSync(linkedRoot, { recursive: true, force: true })
}
assert.deepEqual(linkedClosed.toSorted(), [linkedRoot, linkedGitDir].toSorted())
console.log('default factory callback verified')
