// Watcher-driven git status invalidation (#399 residue): a bounded watcher
// per worktree root that tells the panes their status cache is stale when the
// tree changes underneath it, so file status refreshes because the tree moved
// — never because a poll loop burned subprocesses.
//
// Contract (docs/specs/dev-runtime.md, "Consolidated limits registry",
// "watcher/status" row, and the project-scanner watcher rules this lane
// shares): bursts coalesce for 500 ms into ONE invalidation; when the watcher
// is unavailable the lane degrades to a stat-fingerprint check no faster than
// once per 60 seconds — demand-driven on status reads, never a steady per-row
// subprocess poll.
//
// The lane is an invalidation source only. It holds no status and runs no
// git: `dev.git.status` stays authoritative and stateless, and each consumer
// re-reads it when told. (It used to re-read status itself after every burst
// into a cache nothing read: one wasted `git status` per 500 ms window for as
// long as the tree kept moving.)
//
// Fencing: every event carries the worktree generation it was produced under,
// and a `refence` (worktree recreated/moved) announces the new generation.
// Detection is `fs.watch` on the worktree root through an injectable handle
// factory with deprecation-safe recursive handling: a platform that cannot
// watch (or that errors mid-stream) degrades, it never crashes.
import { readFileSync, statSync, watch } from 'node:fs'
import { join, resolve } from 'node:path'

import { gitRootOf } from '../worktrees/identity'

/** Named watcher/status limits (spec: "Consolidated limits registry").
 *  Tightening is allowed; relaxing one requires a spec change. */
export const STATUS_WATCHER_LIMITS = {
  /** Events within one window collapse into a single invalidation. */
  coalesceMs: 500,
  /** Degraded-lane fingerprint check floor (spec: "no faster than"). */
  fingerprintMinIntervalMs: 60_000,
  /** Changed directories one invalidation names; past this it says `all`. */
  changedDirectoriesMax: 64,
} as const

export type StatusWatchEvent = Readonly<{
  worktreeId: string
  generation: number
  /** Monotonic invalidation counter for this watcher. */
  revision: number
  reason: 'tree_changed' | 'degraded' | 'refenced'
  /**
   * The worktree-relative directories whose entries changed in the burst (the parent of each
   * changed path; `''` is the root), sorted, or `all` when the burst is not known path by path:
   * an event without a filename, the root itself, more than `changedDirectoriesMax` directories,
   * a manual invalidation, a degraded check or a re-fence. A consumer that holds directory
   * listings re-lists only these. Status itself is still re-read whole.
   */
  directories: readonly string[] | 'all'
}>

export type WatcherHandle = Readonly<{ close(): void }>

/** Watcher callbacks. `onEvent` takes the changed path relative to the
 *  worktree root when the platform reports one; an event without a path is
 *  always relevant. */
export type WatcherHandlers = Readonly<{
  onEvent(filename?: string | Buffer | null): void
  onFailed(): void
}>

export type OpenWatcher = (handlers: WatcherHandlers) => WatcherHandle | undefined

export type Scheduler = (fn: () => void, ms: number) => () => void

export type StatusWatcherSnapshot = Readonly<{
  worktreeId: string
  generation: number
  mode: 'watching' | 'degraded' | 'stopped'
  revision: number
}>

export type StatusWatcherInput = {
  worktreeId: string
  /** The live worktree generation; every event is fenced by it. */
  generation: number
  canonicalRoot: string
  /** Invalidation notifications. */
  onChange?: (event: StatusWatchEvent) => void
  /** Injected watcher handle factory; production wraps `fs.watch` recursive
   *  and returns undefined when the platform cannot. */
  openWatcher?: OpenWatcher
  /** Asks git whether everything under a worktree-relative directory is
   *  invisible to `git status` (ignored, nothing tracked beneath it). Events
   *  under a top-level directory are dropped only once this answered true;
   *  without it, or until it answers, they invalidate. */
  isIgnoredDirectory?: (relativeDirectory: string) => Promise<boolean>
  /** Called synchronously whenever the tree may have moved: on each relevant tree event (before the
   *  coalesce window) and on every emitted invalidation. It carries nothing and is not a listener
   *  event; a status read uses it to stop joining a git run that began before the movement. */
  onTreeMoved?: () => void
  now?: () => number
  schedule?: Scheduler
  limits?: typeof STATUS_WATCHER_LIMITS
}

/** Remembered directory answers per watcher; past this the cache starts over. */
const IGNORED_DIRECTORY_CACHE_LIMIT = 256
/** Ignore lookups in flight at once; a directory past the bound is asked on its next event. */
const IGNORED_DIRECTORY_LOOKUPS_IN_FLIGHT = 4

/** `.git` entries that move status: the index, HEAD, refs, merge state, packed refs, the exclude file and
 *  the repository config (`core.excludesFile` and `core.fileMode` change what status shows). */
const STATUS_GIT_ENTRIES =
  /^(?:index|HEAD|ORIG_HEAD|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|packed-refs|config|info\/exclude|refs(?:\/.*)?)$/

function watchSegments(filename: string | Buffer): string[] {
  return filename.toString().replaceAll('\\', '/').split('/').filter(Boolean)
}

/**
 * Whether a watcher event for `filename` (relative to the worktree root) can
 * change the worktree's status as far as the path alone shows. Git's own
 * object, log and lock writes (which a status refresh itself produces) are
 * dropped; whether a top-level directory is ignored is git's call, made
 * by the watcher. A platform that reports no filename is always relevant.
 */
export function statusWatchRelevant(filename: string | Buffer | null | undefined): boolean {
  if (filename === null || filename === undefined) return true
  const segments = watchSegments(filename)
  if (segments.length === 0) return true
  if (segments[0] === '.git') {
    if (segments.length === 1) return true
    return STATUS_GIT_ENTRIES.test(segments.slice(1).join('/'))
  }
  return true
}

/** Edits that can change what git ignores or tracks: any `.gitignore`, the
 *  repository's exclude file, and the index (a `git add -f`). */
function ignoreAnswersChanged(segments: readonly string[]): boolean {
  if (segments.at(-1) === '.gitignore') return true
  const entry = segments[0] === '.git' ? segments.slice(1).join('/') : undefined
  return entry === 'index' || entry === 'info/exclude' || entry === 'config'
}

/**
 * ADEA's own folder in a project: `<project>/.adea/worktrees` holds the session worktrees (Worktree
 * location › In the project) and ADEA lists `/.adea/worktrees/` (older projects: `/.adea/`) in the
 * repository's `info/exclude`. `.adea/` itself may hold the repository's tracked configuration
 * (`.adea/actions.json`), so git is asked about `.adea/worktrees`, not the whole folder. A change to
 * the folder's own entries (the worktrees folder, a worktree made, moved into place or removed)
 * still invalidates, so the Files tree re-lists it; the churn inside a worktree's checkout is
 * dropped like any other ignored directory's.
 */
const ADEA_FOLDER = '.adea'
/** `.adea`, `.adea/worktrees`, `.adea/worktrees/<name>`: the entries Files shows of the folder. */
const ADEA_FOLDER_ENTRY_DEPTH = 3

function adeaFolderEntry(segments: readonly string[]): boolean {
  return segments[0] === ADEA_FOLDER && segments.length <= ADEA_FOLDER_ENTRY_DEPTH
}

/** The top-level directory an event sits under: the one directory whose ignore answer can drop it,
 *  whatever its name, so gitignored churn anywhere at the top is dropped (`.adea/worktrees` stands
 *  for its own top level, see above). Other nested directories get no name-based exemption, git's own `.git` is never one, and a file at the top has no directory to ask. */
function topLevelDirectory(segments: readonly string[]): string | undefined {
  const first = segments[0]
  if (segments.length < 2 || first === undefined || first === '.git') return undefined
  if (first === ADEA_FOLDER && segments[1] === 'worktrees' && segments.length > 2)
    return `${ADEA_FOLDER}/worktrees`
  return first
}

/** Where the index and HEAD are when that is outside the root: the folder that a linked worktree's or
 *  a submodule's `.git` file names, or the repository a plain folder lies in. Undefined when `.git`
 *  is a folder of the root itself, and for a folder without Git. */
function separateGitDir(canonicalRoot: string): string | undefined {
  const gitRoot = gitRootOf(canonicalRoot)
  if (gitRoot === undefined) return undefined
  const own = join(gitRoot, '.git')
  try {
    const pointer = /^gitdir: (.+?)\r?\n?$/.exec(readFileSync(own, 'utf8'))
    if (pointer) return resolve(gitRoot, pointer[1]!)
  } catch {
    // A folder: the repository's own.
  }
  return gitRoot === canonicalRoot ? undefined : own
}

/** Production handle factory: recursive watch with deprecation-safe
 *  handling — unsupported platforms and mid-stream failures both degrade.
 *  A separate git folder is watched too, its entries reported as `.git/…`:
 *  a stage, commit or checkout there touches nothing under the root. */
function openRecursiveFsWatcher(
  canonicalRoot: string,
  handlers: WatcherHandlers
): WatcherHandle | undefined {
  const open = (root: string, onEvent: WatcherHandlers['onEvent']) => {
    try {
      const watcher = watch(root, { recursive: true }, (_kind, filename) => onEvent(filename))
      watcher.on('error', handlers.onFailed)
      return watcher
    } catch {
      return undefined
    }
  }
  const tree = open(canonicalRoot, handlers.onEvent)
  if (!tree) return undefined
  const gitDir = separateGitDir(canonicalRoot)
  const git =
    gitDir === undefined
      ? undefined
      : open(gitDir, (filename) => {
          const entry = filename ? watchSegments(filename).join('/') : ''
          // The branch's own ref is in the shared repository; HEAD's log moves with it here.
          if (entry) handlers.onEvent(`.git/${entry === 'logs/HEAD' ? 'HEAD' : entry}`)
        })
  if (gitDir !== undefined && !git) {
    tree.close()
    return undefined
  }
  return {
    close: () => {
      tree.close()
      git?.close()
    },
  }
}

/** Cheap, bounded degraded-lane fingerprint: the stat facts that move when a
 *  worktree's status could have moved. No subprocess, no traversal. */
export function worktreeStatusFingerprint(canonicalRoot: string): string {
  const facts: string[] = []
  const gitDir = separateGitDir(canonicalRoot) ?? join(canonicalRoot, '.git')
  for (const path of [canonicalRoot, join(gitDir, 'HEAD'), join(gitDir, 'index')]) {
    try {
      const stats = statSync(path)
      facts.push(`${stats.size}:${stats.mtimeMs}`)
    } catch {
      facts.push('absent')
    }
  }
  return facts.join('|')
}

export function createWorktreeStatusWatcher(input: StatusWatcherInput) {
  const limits = input.limits ?? STATUS_WATCHER_LIMITS
  const now = input.now ?? Date.now
  const schedule =
    input.schedule ??
    ((fn: () => void, ms: number): (() => void) => {
      const timer = setTimeout(fn, ms)
      timer.unref?.()
      return () => clearTimeout(timer)
    })
  const openWatcher =
    input.openWatcher ??
    ((handlers: WatcherHandlers) => openRecursiveFsWatcher(input.canonicalRoot, handlers))

  let generation = input.generation
  let mode: 'watching' | 'degraded' | 'stopped' = 'stopped'
  let revision = 0
  let handle: WatcherHandle | undefined
  let coalesceCancel: (() => void) | undefined
  let fingerprint = ''
  // The directories the pending coalesce window has seen changed, or `all`.
  let changed: Set<string> | 'all' = new Set()
  let lastFingerprintAt = -Number.POSITIVE_INFINITY

  const listeners = new Set<(event: StatusWatchEvent) => void>()
  if (input.onChange) listeners.add(input.onChange)

  function emit(
    reason: StatusWatchEvent['reason'],
    directories: StatusWatchEvent['directories'] = 'all'
  ): void {
    input.onTreeMoved?.()
    revision += 1
    const event: StatusWatchEvent = {
      worktreeId: input.worktreeId,
      generation,
      revision,
      reason,
      directories,
    }
    // Set iteration tolerates a listener unsubscribing mid-emit.
    for (const listener of listeners) {
      try {
        listener(event)
      } catch {
        /* a listener never breaks the watcher */
      }
    }
  }

  // Git's answer per top-level directory: true means everything under it
  // is invisible to `git status`. An ignore-rule or index change forgets all
  // answers (the epoch discards lookups still in flight).
  const ignoredDirectories = new Map<string, boolean>()
  const lookups = new Set<string>()
  let ignoreEpoch = 0

  function forgetIgnoreAnswers(): void {
    ignoreEpoch += 1
    ignoredDirectories.clear()
  }

  function lookUpIgnored(directory: string): void {
    const query = input.isIgnoredDirectory
    if (!query || lookups.has(directory) || lookups.size >= IGNORED_DIRECTORY_LOOKUPS_IN_FLIGHT)
      return
    lookups.add(directory)
    const epoch = ignoreEpoch
    void query(directory)
      .catch(() => false)
      .then((ignored) => {
        lookups.delete(directory)
        if (mode === 'stopped' || epoch !== ignoreEpoch) return
        if (ignoredDirectories.size >= IGNORED_DIRECTORY_CACHE_LIMIT) ignoredDirectories.clear()
        ignoredDirectories.set(directory, ignored)
      })
  }

  /** Whether a tree event can move status. Under a top-level directory it is
   *  dropped only when git already said that directory is ignored; an unknown
   *  answer invalidates (and asks), so an edit to a tracked file is never lost. */
  function treeEventRelevant(filename: string | Buffer | null | undefined): boolean {
    if (!statusWatchRelevant(filename)) return false
    if (filename === null || filename === undefined) return true
    const segments = watchSegments(filename)
    if (ignoreAnswersChanged(segments)) {
      forgetIgnoreAnswers()
      return true
    }
    const directory = topLevelDirectory(segments)
    if (directory === undefined) return true
    if (adeaFolderEntry(segments)) return true
    const known = ignoredDirectories.get(directory)
    if (known === true) return false
    if (known === undefined) lookUpIgnored(directory)
    return true
  }

  /** Notes the directory a relevant event changed: the changed path's parent. */
  function noteChanged(filename: string | Buffer | null | undefined): void {
    if (changed === 'all') return
    const segments = filename === null || filename === undefined ? [] : watchSegments(filename)
    if (segments.length === 0) {
      changed = 'all'
      return
    }
    changed.add(segments.slice(0, -1).join('/'))
    if (changed.size > limits.changedDirectoriesMax) changed = 'all'
  }

  /** The window's directories, handed to the event that closes it; the next window starts empty. */
  function takeChanged(): StatusWatchEvent['directories'] {
    const directories = changed === 'all' ? 'all' : [...changed].toSorted()
    changed = new Set()
    return directories
  }

  /** One invalidation per burst: the coalesce window is scheduled only when
   *  no window is already pending, so a thousand-event burst ticks once. */
  function onTreeEvent(filename?: string | Buffer | null): void {
    if (mode !== 'watching') return
    if (!treeEventRelevant(filename)) return
    input.onTreeMoved?.()
    noteChanged(filename)
    if (coalesceCancel) return
    coalesceCancel = schedule(() => {
      coalesceCancel = undefined
      if (mode === 'watching') emit('tree_changed', takeChanged())
    }, limits.coalesceMs)
  }

  /** The watcher died mid-stream: degrade once, audibly to listeners. */
  function onWatcherFailed(): void {
    if (mode !== 'watching') return
    closeHandle()
    coalesceCancel?.()
    coalesceCancel = undefined
    changed = new Set()
    fingerprint = worktreeStatusFingerprint(input.canonicalRoot)
    lastFingerprintAt = now()
    mode = 'degraded'
    emit('degraded')
  }

  function closeHandle(): void {
    try {
      handle?.close()
    } catch {
      /* already gone */
    }
    handle = undefined
  }

  return {
    /** Starts watching; idempotent, restartable after stop. A platform that
     *  cannot watch degrades to the fingerprint lane, never throws. */
    start(): void {
      if (mode !== 'stopped') return
      // The rules may have moved while nothing was watching.
      forgetIgnoreAnswers()
      fingerprint = worktreeStatusFingerprint(input.canonicalRoot)
      lastFingerprintAt = now()
      handle = openWatcher({ onEvent: onTreeEvent, onFailed: onWatcherFailed })
      mode = handle ? 'watching' : 'degraded'
      if (mode === 'degraded') emit('degraded')
    },

    /** Closes the handle and cancels any pending coalesce window. */
    stop(): void {
      if (mode === 'stopped') return
      mode = 'stopped'
      coalesceCancel?.()
      coalesceCancel = undefined
      changed = new Set()
      closeHandle()
    },

    subscribe(listener: (event: StatusWatchEvent) => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    /** Re-fences to a new worktree generation: consumers re-resolve the
     *  worktree before trusting anything they cached under the old one. */
    refence(nextGeneration: number): void {
      if (nextGeneration === generation) return
      generation = nextGeneration
      forgetIgnoreAnswers()
      emit('refenced')
    },

    /** The degraded lane's demand-driven check, run from status reads: at
     *  most one fingerprint per minimum interval — never a timer, never a
     *  subprocess. A moved fingerprint invalidates; a watching lane needs no
     *  check. */
    check(): void {
      if (mode !== 'degraded') return
      const at = now()
      if (at - lastFingerprintAt < limits.fingerprintMinIntervalMs) return
      lastFingerprintAt = at
      const next = worktreeStatusFingerprint(input.canonicalRoot)
      if (next === fingerprint) return
      fingerprint = next
      emit('tree_changed')
    },

    /** Manual invalidation — a mutation lane that already knows the tree
     *  moved (stage/commit/status replies) skips the watcher latency. */
    invalidate(): void {
      if (mode === 'stopped') return
      emit('tree_changed')
    },

    snapshot(): StatusWatcherSnapshot {
      return { worktreeId: input.worktreeId, generation, mode, revision }
    },
  }
}

export type WorktreeStatusWatcher = ReturnType<typeof createWorktreeStatusWatcher>
