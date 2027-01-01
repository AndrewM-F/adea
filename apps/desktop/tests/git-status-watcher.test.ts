// Watcher-driven git status invalidation (#399 residue): bursts coalesce
// into one invalidation and at most one refresh (injected scheduler, no real
// sleeps), every cache entry and in-flight refresh is generation-fenced, a
// watcher that cannot open or that fails mid-stream degrades to the bounded
// stat-fingerprint lane (no faster than the 60-second floor), concurrent
// refreshes dedupe through the bounded gate, and stop/restart is clean. All
// clocks and timers are injected except for the bounded native construction
// test, which proves real filename-specific delivery through the registrar.
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  watch,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  devCommandProofMessage,
  devOperationDefinitions,
  type DevCommand,
  type DevReply,
  type FileIdentity,
} from '../../../packages/types/src/dev-runtime'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import { registerGitRuntime } from '../shell/src/dev-runtime/git/register'
import {
  STATUS_WATCHER_LIMITS,
  createWorktreeStatusWatcher,
  worktreeStatusFingerprint,
  type OpenWatcher,
  type StatusWatchEvent,
  type WatcherHandle,
} from '../shell/src/dev-runtime/git/status-watcher'
import { directoryIdentity } from '../shell/src/dev-runtime/worktrees/identity'
import { git, initRepo, scope } from './worktree-fixtures'

/** Deterministic clock + timer wheel: no real sleeps anywhere. */
function manualClock() {
  let nowMs = 1_000_000
  const timers: Array<{ at: number; fn: () => void; cancelled: boolean }> = []
  return {
    now: (): number => nowMs,
    schedule(fn: () => void, ms: number): () => void {
      const timer = { at: nowMs + ms, fn, cancelled: false }
      timers.push(timer)
      return () => {
        timer.cancelled = true
      }
    },
    get pendingTimers(): number {
      return timers.filter((timer) => !timer.cancelled).length
    },
    advance(ms: number): void {
      const deadline = nowMs + ms
      for (const timer of timers.toSorted((left, right) => left.at - right.at)) {
        if (timer.cancelled || timer.at > deadline) continue
        timer.cancelled = true
        nowMs = Math.max(nowMs, timer.at)
        timer.fn()
      }
      nowMs = deadline
    },
  }
}

/** Scripted watcher handle whose events the test fires directly. */
function scriptedWatcher(): {
  open: OpenWatcher
  fire: () => void
  fail: () => void
  closed: () => boolean
} {
  let onEvent: (() => void) | undefined
  let onFailed: (() => void) | undefined
  let closed = false
  return {
    open: (handlers) => {
      onEvent = handlers.onEvent
      onFailed = handlers.onFailed
      return {
        close: () => {
          closed = true
        },
      } satisfies WatcherHandle
    },
    fire: () => onEvent?.(),
    fail: () => onFailed?.(),
    closed: () => closed,
  }
}

function watcherRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'adea-status-watcher-'))
  // The stat facts a worktree really has.
  mkdirSync(join(root, '.git'), { recursive: true })
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(root, '.git', 'index'), 'INDEX')
  return root
}

describe('burst coalescing', () => {
  test('a thousand-event burst schedules one window and invalidates once, running nothing', () => {
    const clock = manualClock()
    const handle = scriptedWatcher()
    const events: StatusWatchEvent[] = []
    const watcher = createWorktreeStatusWatcher({
      worktreeId: 'wt-1',
      generation: 3,
      canonicalRoot: watcherRoot(),
      onChange: (event) => events.push(event),
      openWatcher: handle.open,
      now: clock.now,
      schedule: clock.schedule,
    })
    watcher.start()
    watcher.subscribe(() => undefined)
    // A whole burst inside one window: the scheduler must hold exactly one
    // pending window the entire time.
    for (let index = 0; index < 1000; index += 1) handle.fire()
    expect(clock.pendingTimers).toBe(1)
    // One tick under the window: still pending, nothing announced.
    clock.advance(STATUS_WATCHER_LIMITS.coalesceMs - 1)
    expect(clock.pendingTimers).toBe(1)
    expect(events).toEqual([])
    // The window elapses: exactly one invalidation, and nothing left scheduled.
    clock.advance(1)
    expect(clock.pendingTimers).toBe(0)
    // The scripted events name no path, so the burst is not known path by path.
    expect(events).toEqual([
      {
        worktreeId: 'wt-1',
        generation: 3,
        revision: 1,
        reason: 'tree_changed',
        directories: 'all',
      },
    ])
    // Events landing after the tick start a NEW window.
    handle.fire()
    expect(clock.pendingTimers).toBe(1)
    clock.advance(STATUS_WATCHER_LIMITS.coalesceMs)
    expect(events.map((event) => event.reason)).toEqual(['tree_changed', 'tree_changed'])
    watcher.stop()
  })
})

describe('changed directories (#359)', () => {
  function watching(limits = STATUS_WATCHER_LIMITS) {
    const clock = manualClock()
    const events: StatusWatchEvent[] = []
    let onEvent: ((filename?: string | Buffer | null) => void) | undefined
    let onFailed: (() => void) | undefined
    const watcher = createWorktreeStatusWatcher({
      worktreeId: 'wt-1',
      generation: 3,
      canonicalRoot: watcherRoot(),
      onChange: (event) => events.push(event),
      openWatcher: (handlers) => {
        onEvent = handlers.onEvent
        onFailed = handlers.onFailed
        return { close: () => undefined }
      },
      now: clock.now,
      schedule: clock.schedule,
      limits,
    })
    watcher.start()
    const burst = (...paths: Array<string | Buffer | null>) => {
      for (const path of paths) onEvent?.(path)
      clock.advance(limits.coalesceMs)
      return events.at(-1)?.directories
    }
    const fire = (path: string) => onEvent?.(path)
    return { watcher, events, burst, fire, fail: () => onFailed?.() }
  }

  test('an invalidation names the parent of every changed path, sorted, once each', () => {
    const { watcher, events, burst } = watching()
    expect(
      burst(
        'src/lib/a.ts',
        'src/lib/b.ts',
        'README.md',
        'src\\win\\c.ts',
        Buffer.from('docs/x.md'),
        'src/lib',
        '.git/index'
      )
    ).toEqual(['', '.git', 'docs', 'src', 'src/lib', 'src/win'])
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ reason: 'tree_changed', revision: 1 })
    // The next window starts empty.
    expect(burst('docs/y.md')).toEqual(['docs'])
    // Dropped events add nothing: git's own object writes never name `.git/objects`.
    expect(burst('.git/objects/ab/cdef', 'pkg/z.ts')).toEqual(['pkg'])
    watcher.stop()
  })

  test('a burst not known path by path says all', () => {
    const { watcher, burst } = watching()
    // A platform event without a filename, or one naming the root itself.
    expect(burst('src/a.ts', null)).toBe('all')
    expect(burst('src/a.ts', '')).toBe('all')
    expect(burst('src/a.ts', '/')).toBe('all')
    watcher.stop()
  })

  test('past the directory limit an invalidation says all, and the next window narrows again', () => {
    const limits = { ...STATUS_WATCHER_LIMITS, changedDirectoriesMax: 3 }
    const { watcher, burst } = watching(limits)
    expect(burst('a/1', 'b/1', 'c/1')).toEqual(['a', 'b', 'c'])
    expect(burst('a/1', 'b/1', 'c/1', 'd/1')).toBe('all')
    expect(burst('a/2')).toEqual(['a'])
    expect(STATUS_WATCHER_LIMITS.changedDirectoriesMax).toBe(64)
    watcher.stop()
  })

  test('manual, re-fence and degraded invalidations say all', () => {
    const { watcher, events, fail } = watching()
    watcher.invalidate()
    watcher.refence(4)
    fail()
    expect(events.map((event) => [event.reason, event.directories])).toEqual([
      ['tree_changed', 'all'],
      ['refenced', 'all'],
      ['degraded', 'all'],
    ])
    watcher.stop()
  })

  test('a window cut short by stop does not leak into the next one', () => {
    const { watcher, events, fire, burst } = watching()
    fire('old/a.ts')
    watcher.stop()
    watcher.start()
    expect(burst('new/b.ts')).toEqual(['new'])
    expect(events).toHaveLength(1)
    watcher.stop()
  })
})

describe('generation fencing', () => {
  test('a refence announces the new generation once, and later events carry it', () => {
    const clock = manualClock()
    const handle = scriptedWatcher()
    const events: StatusWatchEvent[] = []
    const watcher = createWorktreeStatusWatcher({
      worktreeId: 'wt-1',
      generation: 7,
      canonicalRoot: watcherRoot(),
      onChange: (event) => events.push(event),
      openWatcher: handle.open,
      now: clock.now,
      schedule: clock.schedule,
    })
    watcher.start()
    watcher.refence(8)
    watcher.refence(8)
    handle.fire()
    clock.advance(STATUS_WATCHER_LIMITS.coalesceMs)
    expect(events.map((event) => [event.reason, event.generation])).toEqual([
      ['refenced', 8],
      ['tree_changed', 8],
    ])
    expect(watcher.snapshot()).toMatchObject({ generation: 8, mode: 'watching', revision: 2 })
    watcher.stop()
  })
})

describe('degraded fingerprint lane', () => {
  test('a missing linked Git directory degrades until the watch can restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-partial-watch-'))
    const root = join(dir, 'tree')
    const metadata = join(dir, 'metadata')
    mkdirSync(root)
    writeFileSync(join(root, '.git'), `gitdir: ${metadata}\n`)
    const clock = manualClock()
    const events: StatusWatchEvent[] = []
    const watcher = createWorktreeStatusWatcher({
      canonicalRoot: root,
      worktreeId: 'wt-1',
      generation: 1,
      now: clock.now,
      schedule: clock.schedule,
      onChange: (event) => events.push(event),
    })
    try {
      watcher.start()
      mkdirSync(metadata)
      writeFileSync(join(metadata, 'index'), 'restored')
      clock.advance(STATUS_WATCHER_LIMITS.fingerprintMinIntervalMs + 1)
      watcher.check()
      expect(events.map((event) => event.reason)).toEqual(['degraded', 'tree_changed'])
      watcher.stop()
      watcher.start()
      expect(watcher.snapshot().mode).toBe('watching')
    } finally {
      watcher.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('an unopenable watcher degrades at start and invalidates no faster than the floor', () => {
    const clock = manualClock()
    const root = watcherRoot()
    try {
      const events: StatusWatchEvent[] = []
      const watcher = createWorktreeStatusWatcher({
        worktreeId: 'wt-1',
        generation: 1,
        canonicalRoot: root,
        onChange: (event) => events.push(event),
        openWatcher: () => undefined,
        now: clock.now,
        schedule: clock.schedule,
      })
      watcher.start()
      expect(watcher.snapshot().mode).toBe('degraded')
      expect(events.map((event) => event.reason)).toContain('degraded')
      // Baseline fingerprint taken; a real tree change is invisible until
      // the 60-second floor elapses — no matter how often it is checked.
      writeFileSync(join(root, 'changed.txt'), 'one')
      utimesSync(join(root, '.git', 'index'), new Date(clock.now()), new Date(clock.now()))
      clock.advance(30_000)
      watcher.check()
      expect(events.filter((event) => event.reason === 'tree_changed').length).toBe(0)
      clock.advance(31_000)
      watcher.check()
      // The floor elapsed AND the fingerprint moved: invalidated.
      expect(events.filter((event) => event.reason === 'tree_changed').length).toBe(1)
      watcher.stop()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('an unchanged tree never invalidates, however often it is checked', () => {
    const clock = manualClock()
    const root = watcherRoot()
    try {
      const events: StatusWatchEvent[] = []
      const watcher = createWorktreeStatusWatcher({
        worktreeId: 'wt-1',
        generation: 1,
        canonicalRoot: root,
        onChange: (event) => events.push(event),
        openWatcher: () => undefined,
        now: clock.now,
        schedule: clock.schedule,
      })
      watcher.start()
      for (let day = 0; day < 5; day += 1) {
        clock.advance(STATUS_WATCHER_LIMITS.fingerprintMinIntervalMs + 1)
        watcher.check()
      }
      expect(events.filter((event) => event.reason === 'tree_changed').length).toBe(0)
      watcher.stop()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a watcher that fails mid-stream degrades once and ignores further events', () => {
    const clock = manualClock()
    const handle = scriptedWatcher()
    const events: StatusWatchEvent[] = []
    const watcher = createWorktreeStatusWatcher({
      worktreeId: 'wt-1',
      generation: 1,
      canonicalRoot: watcherRoot(),
      onChange: (event) => events.push(event),
      openWatcher: handle.open,
      now: clock.now,
      schedule: clock.schedule,
    })
    watcher.start()
    handle.fire()
    handle.fail()
    expect(watcher.snapshot().mode).toBe('degraded')
    expect(events.filter((event) => event.reason === 'degraded').length).toBe(1)
    // The pending window died with the watcher; events after the death are not watching events.
    expect(clock.pendingTimers).toBe(0)
    handle.fire()
    expect(clock.pendingTimers).toBe(0)
    handle.fail()
    expect(events.filter((event) => event.reason === 'degraded').length).toBe(1)
    watcher.stop()
  })
})

describe('manual invalidation, stop, and restart', () => {
  test('invalidate announces at once; stop is silent and restart rewatches', () => {
    const clock = manualClock()
    const handle = scriptedWatcher()
    const events: StatusWatchEvent[] = []
    const watcher = createWorktreeStatusWatcher({
      worktreeId: 'wt-1',
      generation: 1,
      canonicalRoot: watcherRoot(),
      onChange: (event) => events.push(event),
      openWatcher: handle.open,
      now: clock.now,
      schedule: clock.schedule,
    })
    watcher.start()
    watcher.invalidate()
    expect(events.map((event) => event.reason)).toEqual(['tree_changed'])
    watcher.stop()
    expect(watcher.snapshot().mode).toBe('stopped')
    expect(handle.closed()).toBe(true)
    // A stopped watcher announces nothing; stop is idempotent; restart rewatches cleanly.
    watcher.invalidate()
    watcher.stop()
    expect(events.length).toBe(1)
    watcher.start()
    expect(watcher.snapshot().mode).toBe('watching')
    watcher.stop()
  })

  test('a pending coalesce window is cancelled by stop, never fired', () => {
    const clock = manualClock()
    const handle = scriptedWatcher()
    const events: StatusWatchEvent[] = []
    const watcher = createWorktreeStatusWatcher({
      worktreeId: 'wt-1',
      generation: 1,
      canonicalRoot: watcherRoot(),
      onChange: (event) => events.push(event),
      openWatcher: handle.open,
      now: clock.now,
      schedule: clock.schedule,
    })
    watcher.start()
    handle.fire()
    expect(clock.pendingTimers).toBe(1)
    watcher.stop()
    clock.advance(STATUS_WATCHER_LIMITS.coalesceMs * 10)
    expect(events.filter((event) => event.reason === 'tree_changed').length).toBe(0)
  })
})

describe('production fingerprint facts', () => {
  test('the fingerprint moves with index and HEAD facts, absent stays absent', () => {
    const root = watcherRoot()
    try {
      const baseline = worktreeStatusFingerprint(root)
      utimesSync(join(root, '.git', 'index'), new Date(5_000), new Date(5_000))
      const moved = worktreeStatusFingerprint(root)
      expect(moved).not.toBe(baseline)
      const empty = mkdtempSync(join(tmpdir(), 'adea-status-watcher-empty-'))
      try {
        // No .git at all: facts are 'absent', never fabricated.
        expect(worktreeStatusFingerprint(empty).endsWith('|absent|absent')).toBe(true)
        // A linked worktree's facts are in the folder its `.git` file names.
        writeFileSync(join(empty, '.git'), `gitdir: ${join(root, '.git')}\n`)
        const linked = worktreeStatusFingerprint(empty)
        utimesSync(join(root, '.git', 'index'), new Date(9_000), new Date(9_000))
        expect(worktreeStatusFingerprint(empty)).not.toBe(linked)
      } finally {
        rmSync(empty, { recursive: true, force: true })
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// ─── Production construction (the git registrar's composed lane) ────────────
//
// The registrar builds one bounded watcher per ready worktree on the git
// dispatch path: created on the first ready sighting, refenced when the live
// generation moves, stopped and discarded when the worktree closes or stops
// being ready. Status is read ONLY through the registered `dev.git.status`
// provider — the same handler the authority's gate dispatches — never a
// private shortcut.

const WATCHTREE_ID = 'wt-watcher-compose-0001'

/** Scripted handle factory tracking opens/closes across reconcile runs. */
function recordingWatcher(): {
  open: OpenWatcher
  opened(): number
  fire(): void
  fail(): void
  closedCount(): number
} {
  let onEvent: (() => void) | undefined
  let onFailed: (() => void) | undefined
  let openCount = 0
  let closeCount = 0
  return {
    open: (handlers) => {
      openCount += 1
      onEvent = handlers.onEvent
      onFailed = handlers.onFailed
      return {
        close: () => {
          closeCount += 1
        },
      } satisfies WatcherHandle
    },
    opened: () => openCount,
    fire: () => onEvent?.(),
    fail: () => onFailed?.(),
    closedCount: () => closeCount,
  }
}

/** Bounded real-time wait for subprocess-backed async work (real git reads);
 *  the explicit per-test timeouts bound the whole thing. */
async function waitUntil(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('watcher condition not met before its timeout')
}

/** Test-local evidence on ONE native handle. fs.watch has no ready event:
 * observing our probe proves registration, while only the subsequent named
 * mutation may reach the production invalidation/coalescing path. Setup
 * callbacks and late probe callbacks cannot satisfy the mutation assertion. */
function nativeMutationEvidence(onMutation: () => void) {
  let ready = false
  let armed = false
  let mutations = 0
  return {
    get ready() {
      return ready
    },
    get mutations() {
      return mutations
    },
    observe(filename: string | undefined) {
      if (filename === 'watcher-ready.txt') ready = true
      if (armed && filename === 'touched.txt') {
        mutations += 1
        onMutation()
      }
    },
    arm() {
      if (!ready) throw new Error('native watcher has not observed its readiness probe')
      armed = true
    },
  }
}

/** A `dev.git.stage` command for worktree-relative `paths`, bound to the fixture's root identity. */
function makeStageCommand(
  worktreeId: string,
  generation: number,
  rootIdentity: FileIdentity,
  paths: readonly string[]
): DevCommand {
  const definition = devOperationDefinitions['dev.git.stage']
  return {
    schemaVersion: 1,
    operation: 'dev.git.stage',
    requestId: randomUUID(),
    nonce: Buffer.from(randomBytes(16)).toString('base64url'),
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    scope,
    capabilities: [...definition.capabilities],
    resource: { kind: 'worktree', id: worktreeId, generation },
    body: {
      worktreeId,
      paths: paths.map((relativePath) => ({ worktreeId, rootIdentity, relativePath })),
    },
  }
}

function makeStatusCommand(worktreeId: string, generation: number): DevCommand {
  const definition = devOperationDefinitions['dev.git.status']
  return {
    schemaVersion: 1,
    operation: 'dev.git.status',
    requestId: randomUUID(),
    nonce: Buffer.from(randomBytes(16)).toString('base64url'),
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    scope,
    capabilities: [...definition.capabilities],
    resource: { kind: 'worktree', id: worktreeId, generation },
    body: { worktreeId, limit: 100 },
  }
}

/** A disposable git repository registered on a real channel authority, with
 *  the worktree record mutable so tests can re-fence and close it. */
function watcherFixture(
  seams: { openWatcher?: OpenWatcher; schedule?: (fn: () => void, ms: number) => () => void } = {},
  tempRoot = tmpdir(),
  shape: { repoFor?: (base: string) => string } = {}
) {
  const base = mkdtempSync(join(tempRoot, 'adea-watcher-compose-'))
  const presentedRepoPath = shape.repoFor ? shape.repoFor(base) : initRepo(join(base, 'worktree'))
  const identity = directoryIdentity(presentedRepoPath)
  const repoPath = identity.path
  const rootIdentity = { ...identity.identity } as FileIdentity
  let record:
    | {
        canonicalRoot: string
        rootIdentity: FileIdentity
        generation: number
        lifecycle: string
      }
    | undefined = {
    canonicalRoot: repoPath,
    rootIdentity,
    generation: 1,
    lifecycle: 'ready',
  }
  const events: StatusWatchEvent[] = []
  const authority = createChannelAuthority({
    shellHost: '127.0.0.1',
    shellOrigin: 'https://127.0.0.1:4789',
  })
  const registered = registerGitRuntime({
    authority,
    scope,
    resolveWorktree: (worktreeId) => (worktreeId === WATCHTREE_ID ? record : undefined),
    onWatcherEvent: (event) => events.push(event),
    ...(seams.openWatcher || seams.schedule
      ? {
          watcher: {
            ...(seams.openWatcher ? { openWatcher: seams.openWatcher } : {}),
            ...(seams.schedule ? { schedule: seams.schedule } : {}),
          },
        }
      : {}),
  })
  const bootstrap = authority.issueLaunchBootstrap()
  const at = Date.now()
  const handshake = authority.handshake(
    {
      schemaVersion: 1,
      method: 'dev.runtime.handshake.v1',
      requestId: '00000000-0000-4000-8000-000000000031',
      bootstrap,
      supportedProtocolVersions: ['1'],
      nonce: 'dGhpcy1ub25jZS1oYXMtYXQtbGVhc3QtMTI4LWJpdHM',
      issuedAt: new Date(at - 1000).toISOString(),
      expiresAt: new Date(at + 30_000).toISOString(),
    },
    { trusted: true }
  )
  if (!handshake.ok) throw new Error('handshake refused')
  const channel = {
    identity: { channelId: handshake.channelId, clientCredentialId: handshake.clientCredentialId },
    secret: Buffer.from(handshake.clientSecret, 'base64url'),
  }
  const dispatchCommand = async (command: DevCommand): Promise<DevReply> => {
    const proof = createHmac('sha256', channel.secret)
      .update(
        devCommandProofMessage({
          channelId: channel.identity.channelId,
          clientCredentialId: channel.identity.clientCredentialId,
          command,
        }),
        'utf8'
      )
      .digest('base64url')
    return authority.execute(
      {
        channelId: channel.identity.channelId,
        clientCredentialId: channel.identity.clientCredentialId,
        command,
        proof,
      },
      { trusted: true }
    )
  }
  const dispatch = (generation: number): Promise<DevReply> =>
    dispatchCommand(makeStatusCommand(WATCHTREE_ID, generation))
  return {
    base,
    repoPath,
    presentedRepoPath,
    rootIdentity,
    recordedCanonicalRoot: () => record?.canonicalRoot,
    events,
    registered,
    dispatch,
    dispatchCommand,
    setRecord: (next: typeof record) => {
      record = next
    },
  }
}

/** Records the subcommand of every git child the process spawns, without changing what it does.
 *  `holdNextStatus(gate)` withholds the output of the next `status` child until `gate` resolves: the
 *  child still runs to completion, but its run stays in flight for as long as the test needs. */
function gitSpawnLog() {
  const real = Bun.spawn as unknown as (...args: unknown[]) => { stdout: unknown }
  const subcommands: string[] = []
  let nextStatusGate: Promise<unknown> | undefined
  Bun.spawn = ((command: unknown, ...rest: unknown[]) => {
    let subcommand: string | undefined
    if (Array.isArray(command) && /(^|\/)git$/.test(String(command[0]))) {
      const args = command.slice(1).map(String)
      // `git -c name=value <subcommand>`: the subcommand is the first word after the config pairs.
      let at = 0
      while (args[at] === '-c') at += 2
      subcommand = args[at] ?? ''
      subcommands.push(subcommand)
    }
    const proc = real(command, ...rest)
    const gate = subcommand === 'status' ? nextStatusGate : undefined
    if (subcommand === 'status') nextStatusGate = undefined
    if (!gate) return proc as ReturnType<typeof real>
    const output = proc.stdout as ReadableStream<Uint8Array>
    const withheld = new ReadableStream<Uint8Array>({
      async start(controller) {
        await gate
        for await (const chunk of output) controller.enqueue(chunk)
        controller.close()
      },
    })
    return new Proxy(proc as object, {
      get(target, key) {
        if (key === 'stdout') return withheld
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as ReturnType<typeof real>
  }) as unknown as typeof Bun.spawn
  return {
    count: (subcommand: string) => subcommands.filter((name) => name === subcommand).length,
    holdNextStatus: (gate: Promise<unknown>) => {
      nextStatusGate = gate
    },
    restore: () => {
      Bun.spawn = real as unknown as typeof Bun.spawn
    },
  }
}

function deferredGate(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => undefined
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

function observedAtOf(reply: DevReply): string {
  if (!reply.ok) throw new Error(`status refused: ${JSON.stringify(reply.error)}`)
  return (reply.value as { observedAt: string }).observedAt
}

function stagedOf(reply: DevReply, relativePath: string): string | undefined {
  if (!reply.ok) throw new Error(`status refused: ${JSON.stringify(reply.error)}`)
  const value = reply.value as {
    entries: ReadonlyArray<{ path: { relativePath: string }; staged: string }>
  }
  return value.entries.find((entry) => entry.path.relativePath === relativePath)?.staged
}

function entryPaths(reply: DevReply): string[] {
  if (!reply.ok) throw new Error(`status refused: ${JSON.stringify(reply.error)}`)
  const value = reply.value as { entries: ReadonlyArray<{ path: { relativePath: string } }> }
  return value.entries.map((entry) => entry.path.relativePath)
}

describe('production construction (git registrar lane)', () => {
  test('watcher fixture canonicalizes a worktree reached through a symlinked parent', () => {
    const base = mkdtempSync(join(tmpdir(), 'adea-watcher-canonical-parent-'))
    const targetRoot = join(base, 'target')
    const aliasRoot = join(base, 'alias')
    let fixture: ReturnType<typeof watcherFixture> | undefined
    try {
      mkdirSync(targetRoot)
      symlinkSync(targetRoot, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir')
      fixture = watcherFixture({}, aliasRoot)
      // Negative control: the presented input really is aliased, so retaining
      // the uncanonicalized string cannot satisfy this fixture contract.
      expect(fixture.presentedRepoPath).not.toBe(fixture.repoPath)
      expect(fixture.repoPath).toBe(realpathSync(fixture.presentedRepoPath))
      expect(fixture.recordedCanonicalRoot()).toBe(fixture.repoPath)
    } finally {
      fixture?.registered.statusWatchers.stopAll()
      if (fixture) rmSync(fixture.base, { recursive: true, force: true })
      rmSync(base, { recursive: true, force: true })
    }
  })

  test('the production default factory forwards native callbacks through the coalescer', async () => {
    const fixture = new URL('./fixtures/git-status-default-watcher.fixture.ts', import.meta.url)
    const child = Bun.spawn([process.execPath, fixture.pathname], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ exit, stdout, stderr }).toEqual({
      exit: 0,
      stdout: 'default factory callback verified\n',
      stderr: '',
    })
  })

  test('native mutation evidence rejects setup, early mutation and missing post-readiness callbacks', () => {
    const clock = manualClock()
    const handle = scriptedWatcher()
    const watcher = createWorktreeStatusWatcher({
      worktreeId: WATCHTREE_ID,
      generation: 1,
      canonicalRoot: '/unused',
      openWatcher: handle.open,
      schedule: clock.schedule,
    })
    const evidence = nativeMutationEvidence(handle.fire)
    const events: StatusWatchEvent[] = []
    watcher.subscribe((event) => events.push(event))
    watcher.start()
    try {
      expect(() => evidence.arm()).toThrow('has not observed its readiness probe')
      evidence.observe('.git/index')
      evidence.observe('touched.txt')
      expect(evidence.ready).toBe(false)
      evidence.observe('watcher-ready.txt')
      evidence.arm()
      // Even after readiness, setup/probe/missing-name callbacks are not
      // evidence of the target mutation. Withhold touched.txt entirely.
      for (const filename of ['.git', '.git/index', 'watcher-ready.txt', undefined]) {
        evidence.observe(filename)
      }
      clock.advance(STATUS_WATCHER_LIMITS.coalesceMs)
      expect(evidence.mutations).toBe(0)
      expect(events).toEqual([])
      // Positive control: only the post-readiness target enters the real
      // production coalescer and emits its generation-fenced invalidation.
      evidence.observe('touched.txt')
      clock.advance(STATUS_WATCHER_LIMITS.coalesceMs)
      expect(evidence.mutations).toBe(1)
      expect(events).toMatchObject([{ reason: 'tree_changed', generation: 1 }])
    } finally {
      watcher.stop()
    }
  })

  test('a ready worktree constructs a watcher; a real tree move invalidates through the public status path', async () => {
    const inheritedDeadline = process.env.ADEA_NATIVE_REGISTRAR_DEADLINE
    if (inheritedDeadline === undefined) {
      // A fresh Bun process isolates native watcher/event-loop state from the
      // rest of the desktop suite. Startup consumes the SAME 10-second budget.
      const deadline = Date.now() + 10_000
      const root = mkdtempSync(join(tmpdir(), 'adea-native-registrar-process-'))
      const child = (() => {
        try {
          return Bun.spawn(
            [
              process.execPath,
              'test',
              import.meta.path,
              '--test-name-pattern',
              'a ready worktree constructs a watcher; a real tree move invalidates through the public status path$',
            ],
            {
              env: {
                ...process.env,
                ADEA_NATIVE_REGISTRAR_DEADLINE: String(deadline),
                ADEA_NATIVE_REGISTRAR_ROOT: root,
              },
              // POSIX setsid: this newly-created group contains only this
              // test child and its fixture Git descendants.
              detached: process.platform !== 'win32',
              stdout: 'pipe',
              stderr: 'pipe',
            }
          )
        } catch (error) {
          rmSync(root, { recursive: true, force: true })
          throw error
        }
      })()
      let terminationError: unknown
      let terminated = false
      let terminatedByDeadlineBackstop = false
      const terminateOwnedTree = () => {
        if (terminated) return
        terminated = true
        try {
          if (process.platform === 'win32') child.kill('SIGKILL')
          else process.kill(-child.pid, 'SIGKILL')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') terminationError = error
        }
      }
      // The child owns the original 10-second acceptance deadline and should
      // report/clean up its timed-out fixture there. Give it one bounded second
      // to exit before the parent kills any remaining owned descendants.
      const cleanupGraceMs = 1_000
      const timer = setTimeout(
        () => {
          terminatedByDeadlineBackstop = true
          terminateOwnedTree()
        },
        Math.max(0, deadline + cleanupGraceMs - Date.now())
      )
      try {
        const [exitResult, stdout, stderr] = await Promise.all([
          child.exited.then((exit) => ({ exit, exitedAt: Date.now() })),
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        if (terminationError) throw terminationError
        if (terminatedByDeadlineBackstop || exitResult.exitedAt > deadline) {
          throw new Error(
            `native registrar child missed its 10-second acceptance deadline\n${stdout}\n${stderr}`
          )
        }
        expect({ exit: exitResult.exit, stdout, stderr }).toMatchObject({ exit: 0 })
        expect(stderr).toContain('1 pass')
        expect(stderr).toContain('0 fail')
      } finally {
        clearTimeout(timer)
        if (child.exitCode === null && child.signalCode === null) terminateOwnedTree()
        await child.exited
        rmSync(root, { recursive: true, force: true })
      }
      return
    }
    const inheritedRoot = process.env.ADEA_NATIVE_REGISTRAR_ROOT
    const deadline = Number(inheritedDeadline)
    if (!inheritedRoot || !Number.isSafeInteger(deadline) || deadline <= Date.now())
      throw new Error('native registrar subprocess deadline or root is invalid')
    let repoPath = ''
    let evidence: ReturnType<typeof nativeMutationEvidence> | undefined
    let nativeFailureCode: string | undefined
    const safeNativeFailureCode = (error: unknown): string => {
      if (typeof error !== 'object' || error === null || !('code' in error)) return 'UNKNOWN'
      const code = error.code
      return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/u.test(code) ? code : 'UNKNOWN'
    }
    // Use the registrar's supported handle seam with a real recursive
    // fs.watch, retaining native failure/degraded behavior. Unlike the
    // runtime's filename-agnostic invalidation, this test must prove WHICH
    // write produced the event; unrelated .git setup is never forwarded.
    const fixture = watcherFixture(
      {
        openWatcher: (handlers) => {
          const observed = nativeMutationEvidence(handlers.onEvent)
          evidence = observed
          try {
            const native = watch(repoPath, { recursive: true }, (_kind, filename) => {
              observed.observe(filename?.toString())
            })
            native.on('error', (error) => {
              nativeFailureCode = safeNativeFailureCode(error)
              handlers.onFailed()
            })
            return { close: () => native.close() }
          } catch (error) {
            nativeFailureCode = safeNativeFailureCode(error)
            return undefined
          }
        },
      },
      inheritedRoot
    )
    repoPath = fixture.repoPath
    // The parent's original 10-second budget includes process startup,
    // construction, readiness, target delivery, coalescing and refresh.
    // The whole-test 20-second bound is unchanged.
    const remaining = () => Math.max(0, deadline - Date.now())
    try {
      expect((await fixture.dispatch(1)).ok).toBe(true)
      const snapshot = fixture.registered.statusWatchers.snapshot(WATCHTREE_ID)
      const requireNativeWatching = () => {
        if (fixture.registered.statusWatchers.snapshot(WATCHTREE_ID)?.mode === 'watching') return
        const detail = nativeFailureCode === undefined ? '' : ` (${nativeFailureCode})`
        throw new Error(`native watcher degraded before registrar event qualification${detail}`)
      }
      requireNativeWatching()
      expect(snapshot).toMatchObject({
        worktreeId: WATCHTREE_ID,
        generation: 1,
        mode: 'watching',
      })
      const observed = evidence!
      let probeRevision = 0
      // Bounded test-local stimulus until this SAME handle reports the
      // exact probe filename. No sleep is treated as readiness and no
      // runtime/global polling or retry loop is introduced.
      await waitUntil(() => {
        requireNativeWatching()
        if (observed.ready) return true
        writeFileSync(join(repoPath, 'watcher-ready.txt'), String(probeRevision++))
        return false
      }, remaining())
      expect(fixture.events).toEqual([])
      observed.arm()
      let mutationRevision = 0
      await waitUntil(() => {
        requireNativeWatching()
        if (observed.mutations > 0) return true
        writeFileSync(join(repoPath, 'touched.txt'), `moved ${mutationRevision++}\n`)
        return false
      }, remaining())
      await waitUntil(() => {
        requireNativeWatching()
        return fixture.events.some((event) => event.reason === 'tree_changed')
      }, remaining())
      // The lane only invalidates: no status read of its own follows the event.
      expect(fixture.events.every((event) => event.reason === 'tree_changed')).toBe(true)
      for (const event of fixture.events) expect(event.generation).toBe(1)
    } finally {
      fixture.registered.statusWatchers.stopAll()
      rmSync(fixture.base, { recursive: true, force: true })
    }
  }, 20_000)

  test('a generation move refences the lane: events carry the new generation', async () => {
    const clock = manualClock()
    const handle = recordingWatcher()
    const fixture = watcherFixture({ openWatcher: handle.open, schedule: clock.schedule })
    try {
      expect((await fixture.dispatch(1)).ok).toBe(true)
      expect(handle.opened()).toBe(1)
      handle.fire()
      clock.advance(STATUS_WATCHER_LIMITS.coalesceMs)
      expect(fixture.events.map((event) => [event.reason, event.generation])).toEqual([
        ['tree_changed', 1],
      ])
      // The live record moves: the next dispatch re-proves and refences.
      fixture.setRecord({
        canonicalRoot: fixture.repoPath,
        rootIdentity: { device: '', inode: '', mtimeNs: '', size: '' } as FileIdentity,
        generation: 2,
        lifecycle: 'ready',
      })
      expect((await fixture.dispatch(2)).ok).toBe(true)
      expect(fixture.registered.statusWatchers.snapshot(WATCHTREE_ID)).toMatchObject({
        generation: 2,
        mode: 'watching',
      })
      expect(
        fixture.events.some((event) => event.reason === 'refenced' && event.generation === 2)
      ).toBe(true)
      // The lane's manual invalidation (the mutation lane) is reachable and
      // emits the fenced tree_changed event.
      fixture.registered.statusWatchers.invalidate(WATCHTREE_ID)
      expect(
        fixture.events.some((event) => event.reason === 'tree_changed' && event.generation === 2)
      ).toBe(true)
    } finally {
      fixture.registered.statusWatchers.stopAll()
      rmSync(fixture.base, { recursive: true, force: true })
    }
  })

  test('a closed or non-ready worktree stops the watcher and drops it from the lane', async () => {
    const clock = manualClock()
    const handle = recordingWatcher()
    const fixture = watcherFixture({ openWatcher: handle.open, schedule: clock.schedule })
    try {
      expect((await fixture.dispatch(1)).ok).toBe(true)
      expect(fixture.registered.statusWatchers.snapshot(WATCHTREE_ID)).toBeDefined()
      // The record disappears: even the refused command reconciles first —
      // the watcher is stopped and discarded.
      fixture.setRecord(undefined)
      expect((await fixture.dispatch(1)).ok).toBe(false)
      expect(fixture.registered.statusWatchers.snapshot(WATCHTREE_ID)).toBeUndefined()
      expect(handle.closedCount()).toBe(1)
      // A non-ready lifecycle is equally terminal (no re-construction).
      fixture.setRecord({
        canonicalRoot: fixture.repoPath,
        rootIdentity: { device: '', inode: '', mtimeNs: '', size: '' } as FileIdentity,
        generation: 2,
        lifecycle: 'archived',
      })
      expect((await fixture.dispatch(2)).ok).toBe(false)
      expect(fixture.registered.statusWatchers.snapshot(WATCHTREE_ID)).toBeUndefined()
      expect(handle.closedCount()).toBe(1)
    } finally {
      fixture.registered.statusWatchers.stopAll()
      rmSync(fixture.base, { recursive: true, force: true })
    }
  })

  test('a platform that cannot watch degrades typed and never refuses the command', async () => {
    const fixture = watcherFixture({ openWatcher: () => undefined })
    try {
      // Truthful unavailability: the provider answers normally; the lane
      // reports the typed degraded mode, audibly once.
      expect((await fixture.dispatch(1)).ok).toBe(true)
      expect(fixture.registered.statusWatchers.snapshot(WATCHTREE_ID)?.mode).toBe('degraded')
      expect(
        fixture.events.some((event) => event.reason === 'degraded' && event.generation === 1)
      ).toBe(true)
    } finally {
      fixture.registered.statusWatchers.stopAll()
      rmSync(fixture.base, { recursive: true, force: true })
    }
  })
})

describe('ignored directories (git registrar lane)', () => {
  test('a tracked file under an ignored top-level directory keeps invalidating; ignored untracked output is dropped', async () => {
    const clock = manualClock()
    let onEvent: ((filename?: string | Buffer | null) => void) | undefined
    const fixture = watcherFixture({
      openWatcher: (handlers) => {
        onEvent = handlers.onEvent
        return { close: () => undefined }
      },
      schedule: clock.schedule,
    })
    const repo = fixture.repoPath
    try {
      // dist/ is ignored, yet dist/index.js is tracked (force-added), so git status reports its edits.
      // out/ is ignored and holds only untracked output.
      writeFileSync(join(repo, '.gitignore'), 'dist/\nout/\n')
      mkdirSync(join(repo, 'dist'))
      writeFileSync(join(repo, 'dist', 'index.js'), 'export {}\n')
      mkdirSync(join(repo, 'out'))
      writeFileSync(join(repo, 'out', 'bundle.js'), 'built\n')
      git(repo, ['add', '.gitignore'])
      git(repo, ['add', '-f', 'dist/index.js'])
      git(repo, ['commit', '-m', 'track dist/index.js'])
      expect((await fixture.dispatch(1)).ok).toBe(true)
      const changes = () => fixture.events.filter((event) => event.reason === 'tree_changed').length
      const invalidates = (filename: string): boolean => {
        const before = changes()
        onEvent?.(filename)
        clock.advance(STATUS_WATCHER_LIMITS.coalesceMs)
        return changes() > before
      }
      // Ignored output invalidates until git has answered, then drops.
      expect(invalidates('out/bundle.js')).toBe(true)
      await waitUntil(() => !invalidates('out/bundle.js'))
      // The tracked file: git's answer for dist/ is "not ignored", so every
      // edit invalidates, before and after that answer lands.
      writeFileSync(join(repo, 'dist', 'index.js'), 'export const edited = true\n')
      for (let round = 0; round < 8; round += 1) {
        expect(invalidates('dist/index.js')).toBe(true)
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      const reply = await fixture.dispatch(1)
      expect(reply.ok).toBe(true)
      expect(JSON.stringify(reply)).toContain('dist/index.js')
    } finally {
      fixture.registered.statusWatchers.stopAll()
      rmSync(fixture.base, { recursive: true, force: true })
    }
  }, 20_000)
})

describe('top-level ignored churn (git registrar lane)', () => {
  test('gitignored output under any top-level directory is dropped once git answers', async () => {
    const clock = manualClock()
    let onEvent: ((filename?: string | Buffer | null) => void) | undefined
    const fixture = watcherFixture({
      openWatcher: (handlers) => {
        onEvent = handlers.onEvent
        return { close: () => undefined }
      },
      schedule: clock.schedule,
    })
    const repo = fixture.repoPath
    try {
      writeFileSync(join(repo, '.gitignore'), 'coverage/\n')
      mkdirSync(join(repo, 'coverage'))
      writeFileSync(join(repo, 'coverage', 'lcov.info'), 'lines\n')
      git(repo, ['add', '.gitignore'])
      git(repo, ['commit', '-m', 'ignore coverage'])
      expect((await fixture.dispatch(1)).ok).toBe(true)
      const changes = () => fixture.events.filter((event) => event.reason === 'tree_changed').length
      const invalidates = (filename: string): boolean => {
        const before = changes()
        onEvent?.(filename)
        clock.advance(STATUS_WATCHER_LIMITS.coalesceMs)
        return changes() > before
      }
      // Unknown until git has answered: the event invalidates and asks.
      expect(invalidates('coverage/lcov.info')).toBe(true)
      await waitUntil(() => !invalidates('coverage/lcov.info'))
      // Git's answer for `coverage/` is ignored with nothing tracked under it: dropped from now on.
      expect(invalidates('coverage/lcov.info')).toBe(false)
    } finally {
      fixture.registered.statusWatchers.stopAll()
      rmSync(fixture.base, { recursive: true, force: true })
    }
  }, 20_000)
})

describe('status reads: single flight, nothing kept (git registrar lane)', () => {
  test('a read is stateless across time: a change made with no watcher event is seen by the next read', async () => {
    const clock = manualClock()
    const handle = recordingWatcher()
    const fixture = watcherFixture({ openWatcher: handle.open, schedule: clock.schedule })
    const log = gitSpawnLog()
    try {
      expect((await fixture.dispatch(1)).ok).toBe(true)
      writeFileSync(join(fixture.repoPath, 'appeared.txt'), 'new\n')
      expect(entryPaths(await fixture.dispatch(1))).toContain('appeared.txt')
      expect(log.count('status')).toBe(2)
    } finally {
      log.restore()
      fixture.registered.statusWatchers.stopAll()
      rmSync(fixture.base, { recursive: true, force: true })
    }
  })

  test('concurrent reads share the git run in flight, and nothing is kept once it completes', async () => {
    const clock = manualClock()
    const handle = recordingWatcher()
    const fixture = watcherFixture({ openWatcher: handle.open, schedule: clock.schedule })
    const log = gitSpawnLog()
    const withheld = deferredGate()
    try {
      log.holdNextStatus(withheld.promise)
      const first = fixture.dispatch(1)
      await waitUntil(() => log.count('status') === 1)
      // Reads that arrive while that run is in flight share it: no second git run starts.
      const joined = [fixture.dispatch(1), fixture.dispatch(1)]
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(log.count('status')).toBe(1)
      withheld.open()
      const replies = await Promise.all([first, ...joined])
      expect(replies.every((reply) => reply.ok)).toBe(true)
      expect(new Set(replies.map((reply) => observedAtOf(reply))).size).toBe(1)
      // Once that run has completed, the next read starts a new one.
      expect((await fixture.dispatch(1)).ok).toBe(true)
      expect(log.count('status')).toBe(2)
    } finally {
      log.restore()
      fixture.registered.statusWatchers.stopAll()
      rmSync(fixture.base, { recursive: true, force: true })
    }
  })

  test('a movement the watcher reports stops later reads from joining a run already in flight', async () => {
    const clock = manualClock()
    const handle = recordingWatcher()
    const fixture = watcherFixture({ openWatcher: handle.open, schedule: clock.schedule })
    const log = gitSpawnLog()
    const withheld = deferredGate()
    try {
      log.holdNextStatus(withheld.promise)
      const first = fixture.dispatch(1)
      await waitUntil(() => log.count('status') === 1)
      // A file appears and the watcher reports it: the held run must not be shared with this read.
      writeFileSync(join(fixture.repoPath, 'late.txt'), 'new\n')
      handle.fire()
      const later = await fixture.dispatch(1)
      expect(log.count('status')).toBe(2)
      expect(entryPaths(later)).toContain('late.txt')
      withheld.open()
      expect((await first).ok).toBe(true)
    } finally {
      log.restore()
      fixture.registered.statusWatchers.stopAll()
      rmSync(fixture.base, { recursive: true, force: true })
    }
  })

  test('a stage through the registrar never joins a read that began before it', async () => {
    const clock = manualClock()
    const handle = recordingWatcher()
    const fixture = watcherFixture({ openWatcher: handle.open, schedule: clock.schedule })
    const log = gitSpawnLog()
    const withheld = deferredGate()
    try {
      writeFileSync(join(fixture.repoPath, 'staged-now.txt'), 'new\n')
      log.holdNextStatus(withheld.promise)
      // A read starts while the file is untracked, and its output is withheld.
      const read = fixture.dispatch(1)
      await waitUntil(() => log.count('status') === 1)
      // The stage writes the index and reads the status itself: it must show the file staged.
      const stage = await fixture.dispatchCommand(
        makeStageCommand(WATCHTREE_ID, 1, fixture.rootIdentity, ['staged-now.txt'])
      )
      expect(stage.ok).toBe(true)
      expect(stagedOf(stage, 'staged-now.txt')).toBe('A')
      expect(log.count('status')).toBe(2)
      withheld.open()
      expect((await read).ok).toBe(true)
    } finally {
      log.restore()
      fixture.registered.statusWatchers.stopAll()
      rmSync(fixture.base, { recursive: true, force: true })
    }
  })

  test('a watcher that cannot watch reads stateless too: a change is seen by the next read', async () => {
    const fixture = watcherFixture({ openWatcher: () => undefined })
    const log = gitSpawnLog()
    try {
      expect((await fixture.dispatch(1)).ok).toBe(true)
      writeFileSync(join(fixture.repoPath, 'appeared.txt'), 'new\n')
      expect(entryPaths(await fixture.dispatch(1))).toContain('appeared.txt')
      expect(log.count('status')).toBe(2)
    } finally {
      log.restore()
      fixture.registered.statusWatchers.stopAll()
      rmSync(fixture.base, { recursive: true, force: true })
    }
  })

  test('a linked worktree reads stateless too: staging made by git itself is seen by the next read', async () => {
    const clock = manualClock()
    const handle = recordingWatcher()
    const fixture = watcherFixture(
      { openWatcher: handle.open, schedule: clock.schedule },
      undefined,
      {
        repoFor: (base) => {
          const main = initRepo(join(base, 'main'))
          const linked = join(base, 'linked')
          git(main, ['worktree', 'add', '-q', '-b', 'linked-work', linked])
          return linked
        },
      }
    )
    const log = gitSpawnLog()
    try {
      expect((await fixture.dispatch(1)).ok).toBe(true)
      // The staging reaches no event in the linked root; the read must still see it.
      writeFileSync(join(fixture.repoPath, 'staged.txt'), 'new\n')
      git(fixture.repoPath, ['add', 'staged.txt'])
      expect(entryPaths(await fixture.dispatch(1))).toContain('staged.txt')
      expect(log.count('status')).toBe(2)
    } finally {
      log.restore()
      fixture.registered.statusWatchers.stopAll()
      rmSync(fixture.base, { recursive: true, force: true })
    }
  }, 20_000)
})
