// The watcher lane only invalidates (M12): a burst of tree events announces
// ONE `tree_changed` and runs no git of its own. `dev.git.status` stays the
// one status read; it used to be dispatched by the lane itself after every
// burst, into a cache nothing read. A degraded lane (no native events) checks
// its stat fingerprint on status reads, no faster than the floor.
import { randomBytes, randomUUID } from 'node:crypto'
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  devOperationDefinitions,
  type DevCommand,
  type FileIdentity,
} from '../../../packages/types/src/dev-runtime'

import {
  createChannelAuthority,
  INTERNAL_DISPATCH_MARKER,
} from '../shell/src/dev-runtime/channel/authority'
import { registerGitRuntime } from '../shell/src/dev-runtime/git/register'
import {
  STATUS_WATCHER_LIMITS,
  type OpenWatcher,
  type StatusWatchEvent,
} from '../shell/src/dev-runtime/git/status-watcher'
import { directoryIdentity } from '../shell/src/dev-runtime/worktrees/identity'
import { initRepo, scope } from './worktree-fixtures'

const WORKTREE_ID = 'wt-watcher-dispatch-0001'

/** Deterministic clock + timer wheel shared by the registrar and the
 *  authority, so the watcher's envelopes are always fresh to the gate. */
function manualClock() {
  let nowMs = Date.now()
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
  closed: () => boolean
} {
  let onEvent: (() => void) | undefined
  let closed = false
  return {
    open: (handlers) => {
      onEvent = handlers.onEvent
      return {
        close: () => {
          closed = true
        },
      }
    },
    fire: () => onEvent?.(),
    closed: () => closed,
  }
}

function makeStatusCommand(worktreeId: string, generation: number, at = Date.now()): DevCommand {
  const definition = devOperationDefinitions['dev.git.status']
  return {
    schemaVersion: 1,
    operation: 'dev.git.status',
    requestId: randomUUID(),
    nonce: Buffer.from(randomBytes(16)).toString('base64url'),
    issuedAt: new Date(at).toISOString(),
    expiresAt: new Date(at + 30_000).toISOString(),
    scope,
    capabilities: [...definition.capabilities],
    resource: { kind: 'worktree', id: worktreeId, generation },
    body: { worktreeId, limit: 100 },
  }
}

describe('the watcher lane invalidates and never reads status itself', () => {
  test('a burst announces one tree_changed and dispatches no status read', async () => {
    const base = mkdtempSync(join(tmpdir(), 'adea-watcher-gate-'))
    try {
      const repoPath = initRepo(join(base, 'worktree'))
      mkdirSync(join(repoPath, 'src'), { recursive: true })
      writeFileSync(join(repoPath, 'tracked.txt'), 'one\n')
      const identity = directoryIdentity(repoPath)
      const rootIdentity = { ...identity.identity } as FileIdentity

      const clock = manualClock()
      const watcher = scriptedWatcher()
      const events: StatusWatchEvent[] = []
      const authority = createChannelAuthority({
        now: clock.now,
        shellHost: '127.0.0.1',
        shellOrigin: 'https://127.0.0.1:4789',
      })
      const registered = registerGitRuntime({
        authority,
        scope,
        now: clock.now,
        resolveWorktree: (worktreeId) =>
          worktreeId === WORKTREE_ID
            ? { canonicalRoot: repoPath, rootIdentity, generation: 3, lifecycle: 'ready' }
            : undefined,
        onWatcherEvent: (event) => events.push(event),
        watcher: { openWatcher: watcher.open, schedule: clock.schedule },
      })
      try {
        // The construction dispatch reconciles the watcher map: the ready sighting starts it.
        const bootstrapReply = await authority.dispatchLocal(
          INTERNAL_DISPATCH_MARKER,
          makeStatusCommand(WORKTREE_ID, 3)
        )
        expect(bootstrapReply.ok).toBe(true)
        expect(registered.statusWatchers.snapshot(WORKTREE_ID)).toMatchObject({
          worktreeId: WORKTREE_ID,
          generation: 3,
          mode: 'watching',
        })
        const accepted = authority.countersSnapshot().commandsAccepted

        writeFileSync(join(repoPath, 'tracked.txt'), 'one\ntwo\n')
        for (let index = 0; index < 50; index += 1) watcher.fire()
        clock.advance(STATUS_WATCHER_LIMITS.coalesceMs + 1)
        // Quiet period for a negative check: give a (wrongly) scheduled read every chance to
        // land. Nothing signals that no read was scheduled.
        await new Promise((resolve) => setTimeout(resolve, 200))

        expect(events.map((event) => [event.reason, event.generation])).toEqual([
          ['tree_changed', 3],
        ])
        expect(authority.countersSnapshot().commandsAccepted).toBe(accepted)
      } finally {
        registered.statusWatchers.stopAll()
      }
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  test('a degraded lane checks its fingerprint on status reads, no faster than the floor', async () => {
    const base = mkdtempSync(join(tmpdir(), 'adea-watcher-degraded-'))
    try {
      const repoPath = initRepo(join(base, 'worktree'))
      const identity = directoryIdentity(repoPath)
      const rootIdentity = { ...identity.identity } as FileIdentity
      const clock = manualClock()
      const events: StatusWatchEvent[] = []
      const authority = createChannelAuthority({
        now: clock.now,
        shellHost: '127.0.0.1',
        shellOrigin: 'https://127.0.0.1:4789',
      })
      const registered = registerGitRuntime({
        authority,
        scope,
        now: clock.now,
        resolveWorktree: (worktreeId) =>
          worktreeId === WORKTREE_ID
            ? { canonicalRoot: repoPath, rootIdentity, generation: 4, lifecycle: 'ready' }
            : undefined,
        onWatcherEvent: (event) => events.push(event),
        watcher: { openWatcher: () => undefined, schedule: clock.schedule },
      })
      const read = async () => {
        const reply = await authority.dispatchLocal(
          INTERNAL_DISPATCH_MARKER,
          makeStatusCommand(WORKTREE_ID, 4, clock.now())
        )
        expect(reply.ok).toBe(true)
      }
      try {
        await read()
        expect(registered.statusWatchers.snapshot(WORKTREE_ID)?.mode).toBe('degraded')
        // The index moves; a read inside the floor does not look.
        writeFileSync(join(repoPath, 'new.txt'), 'x\n')
        Bun.spawnSync(['git', 'add', 'new.txt'], { cwd: repoPath })
        clock.advance(1_000)
        await read()
        expect(events.filter((event) => event.reason === 'tree_changed')).toEqual([])
        clock.advance(STATUS_WATCHER_LIMITS.fingerprintMinIntervalMs)
        await read()
        expect(events.filter((event) => event.reason === 'tree_changed').length).toBe(1)
      } finally {
        registered.statusWatchers.stopAll()
      }
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  test('a removed worktree stops being watched though nothing reads it again', async () => {
    const base = mkdtempSync(join(tmpdir(), 'adea-watcher-removed-'))
    try {
      const repoPath = initRepo(join(base, 'worktree'))
      const rootIdentity = { ...directoryIdentity(repoPath).identity } as FileIdentity
      const clock = manualClock()
      const ready = new Set(['wt-a', 'wt-b', 'wt-c'])
      let open = 0
      const authority = createChannelAuthority({
        now: clock.now,
        shellHost: '127.0.0.1',
        shellOrigin: 'https://127.0.0.1:4789',
      })
      const registered = registerGitRuntime({
        authority,
        scope,
        now: clock.now,
        resolveWorktree: (worktreeId) =>
          ready.has(worktreeId)
            ? { canonicalRoot: repoPath, rootIdentity, generation: 1, lifecycle: 'ready' }
            : undefined,
        watcher: {
          openWatcher: () => {
            open += 1
            return { close: () => void (open -= 1) }
          },
          schedule: clock.schedule,
        },
      })
      const read = async (worktreeId: string) => {
        const command = makeStatusCommand(worktreeId, 1, clock.now())
        expect((await authority.dispatchLocal(INTERNAL_DISPATCH_MARKER, command)).ok).toBe(true)
      }
      try {
        await read('wt-a')
        await read('wt-b')
        expect(open).toBe(2)
        ready.delete('wt-a')
        registered.statusWatchers.prune()
        expect(open).toBe(1)
        ready.delete('wt-b')
        await read('wt-c')
        expect(open).toBe(1)
        expect(registered.statusWatchers.snapshot('wt-c')?.mode).toBe('watching')
      } finally {
        registered.statusWatchers.stopAll()
      }
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
