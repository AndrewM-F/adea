// Cross-process mutation ownership: real child processes contend for the
// per-repo lock, a killed owner is proven gone and recovered, and the
// idempotency ledger prevents duplicate work across timeout/retry — including
// across processes.
import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createCleanupJournal } from '../shell/src/dev-runtime/worktrees/journal'
import { createRepoMutationOwner } from '../shell/src/dev-runtime/worktrees/mutation-owner'
import { until } from '../../../packages/dev-view/tests/until'

const runtimeNodeId = '00000000-0000-4000-8000-000000000003'
const scratchRoots: string[] = []

afterAll(() => {
  for (const dir of scratchRoots) rmSync(dir, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'adea-mutation-owner-'))
  scratchRoots.push(dir)
  return dir
}

const CHILD_SCRIPT = `
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createRepoMutationOwner } from ${JSON.stringify(new URL('../shell/src/dev-runtime/worktrees/mutation-owner.ts', import.meta.url).pathname)}
const dataDir = process.env.CHILD_DATA_DIR!
const commonDir = process.env.CHILD_COMMON_DIR!
const mode = process.env.CHILD_MODE!
const owner = createRepoMutationOwner({ dataDir, runtimeNodeId: ${JSON.stringify(runtimeNodeId)} })
if (mode === 'hold') {
  const release = await owner.holdLock(commonDir, 'worktree-create', 5000)
  await Bun.write(join(commonDir, 'ready'), '1')
  // Hold until the parent signals or the guard elapses.
  const deadline = Date.now() + 20_000
  while (!existsSync(join(commonDir, 'release')) && Date.now() < deadline) {
    await Bun.sleep(50)
  }
  release()
  process.exit(0)
}
if (mode === 'complete') {
  const result = await owner.withMutation(
    { repoCommonDir: commonDir, operation: 'worktree-create', idempotencyKey: process.env.CHILD_KEY ?? 'key-1' },
    async () => {
      await Bun.write(join(commonDir, 'child-marker'), 'created-once')
      return { created: true, worktreeId: 'wt-child' }
    }
  )
  await Bun.write(join(commonDir, 'child-result'), JSON.stringify(result))
  process.exit(0)
}
process.exit(1)
`

function spawnChild(dir: string, commonDir: string, mode: string, extra?: { key?: string }) {
  return Bun.spawn(['bun', '-e', CHILD_SCRIPT], {
    env: {
      ...process.env,
      CHILD_DATA_DIR: dir,
      CHILD_COMMON_DIR: commonDir,
      CHILD_MODE: mode,
      ...(extra?.key ? { CHILD_KEY: extra.key } : {}),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
}

/** Waits for a `hold` child to report that it holds the lock, failing by name after 15 s. */
async function childHoldsLock(commonDir: string): Promise<void> {
  const deadline = Date.now() + 15_000
  while (!existsSync(join(commonDir, 'ready'))) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the child to hold the lock')
    await Bun.sleep(20)
  }
}

describe('cross-process repository mutation lock', () => {
  test('a live foreign owner blocks acquisition until lock_timeout', async () => {
    const dir = scratch()
    const commonDir = join(dir, 'repo')
    await Bun.write(join(commonDir, '.keep'), '')
    const child = spawnChild(dir, commonDir, 'hold')
    await childHoldsLock(commonDir)

    const owner = createRepoMutationOwner({ dataDir: dir, runtimeNodeId, pollIntervalMs: 20 })
    let timedOut = false
    try {
      await owner.withMutation(
        { repoCommonDir: commonDir, operation: 'worktree-create', timeoutMs: 300 },
        async () => 'x'
      )
    } catch (error) {
      timedOut = (error as { code?: string }).code === 'lock_timeout'
    }
    expect(timedOut).toBe(true)
    expect(owner.lockOwner(commonDir)?.pid).toBe(child.pid)

    writeFileSync(join(commonDir, 'release'), '1')
    await child.exited
    expect(owner.lockFileExists(commonDir)).toBe(false)
  })

  test('recovers a stale lock once the owner process is proven gone', async () => {
    const dir = scratch()
    const commonDir = join(dir, 'repo')
    await Bun.write(join(commonDir, '.keep'), '')
    const child = spawnChild(dir, commonDir, 'hold')
    await childHoldsLock(commonDir)

    // Kill the owner hard (no release): same-node PID death is proof.
    child.kill('SIGKILL')
    await child.exited

    const owner = createRepoMutationOwner({ dataDir: dir, runtimeNodeId, pollIntervalMs: 20 })
    let acquired = false
    await owner.withMutation(
      { repoCommonDir: commonDir, operation: 'worktree-create', timeoutMs: 10_000 },
      async () => {
        acquired = true
        return 'ok'
      }
    )
    expect(acquired).toBe(true)
  })

  test('a foreign node with no heartbeat for the stale window is stealable', async () => {
    const dir = scratch()
    const commonDir = join(dir, 'repo')
    await Bun.write(join(commonDir, '.keep'), '')
    const holder = createRepoMutationOwner({
      dataDir: dir,
      runtimeNodeId: 'other-node',
      clock: () => new Date(),
    })
    await holder.holdLock(commonDir, 'worktree-create', 1000)

    // A peer on another node whose clock observed 31s without a heartbeat.
    let now = Date.now()
    const stealer = createRepoMutationOwner({
      dataDir: dir,
      runtimeNodeId,
      pollIntervalMs: 20,
      clock: () => new Date((now += 1_000)),
    })
    let acquired = false
    // The fake clock advances 1s per call, so the acquire budget (60s fake)
    // must comfortably exceed the 30s stale-consideration window.
    await stealer.withMutation(
      { repoCommonDir: commonDir, operation: 'worktree-create', timeoutMs: 60_000 },
      async () => {
        acquired = true
        return 'ok'
      }
    )
    expect(acquired).toBe(true)
  })

  test('a lock file left empty by a crash or a full disk is taken over', async () => {
    const dir = scratch()
    const commonDir = join(dir, 'repo')
    const owner = createRepoMutationOwner({ dataDir: dir, runtimeNodeId, pollIntervalMs: 20 })
    const release = await owner.holdLock(commonDir, 'worktree-create')
    const [name] = readdirSync(join(dir, 'dev-runtime', 'worktrees', 'locks'))
    const file = join(dir, 'dev-runtime', 'worktrees', 'locks', name!)
    release()
    // Just made: its owner may be about to write it. The wait gives way and ends.
    writeFileSync(file, '')
    const input = { repoCommonDir: commonDir, operation: 'worktree-create', timeoutMs: 200 }
    await expect(owner.withMutation(input, async () => 'x')).rejects.toMatchObject({
      code: 'lock_timeout',
    })
    const old = new Date(Date.now() - 60_000)
    utimesSync(file, old, old)
    expect(await owner.withMutation(input, async () => 'made')).toBe('made')
  })

  test('a lock this process holds is never taken from it, however old it looks', async () => {
    const dir = scratch()
    const commonDir = join(dir, 'repo')
    // The computer sleeps: the clock jumps before the heartbeat gets a turn.
    let slept = 0
    const owner = createRepoMutationOwner({
      dataDir: dir,
      runtimeNodeId,
      pollIntervalMs: 20,
      clock: () => new Date(Date.now() + slept),
    })
    const order: string[] = []
    const finish = Promise.withResolvers<void>()
    const mutate = (name: string, work?: Promise<void>) =>
      owner.withMutation(
        { repoCommonDir: commonDir, operation: 'worktree-create', timeoutMs: 120_000 },
        async () => {
          order.push(`${name} starts`)
          await work
          order.push(`${name} ends`)
        }
      )
    const first = mutate('first', finish.promise)
    await until(() => order.length === 1)
    slept = 60_000
    const second = mutate('second')
    await Bun.sleep(100)
    finish.resolve()
    await Promise.all([first, second])
    expect(order).toEqual(['first starts', 'first ends', 'second starts', 'second ends'])
  })
})

describe('a lock whose owner never wrote its name', () => {
  // A process killed between creating the lock and writing it leaves an empty file.
  async function emptyLock(dir: string, commonDir: string): Promise<string> {
    const owner = createRepoMutationOwner({ dataDir: dir, runtimeNodeId })
    const release = await owner.holdLock(commonDir, 'worktree-create')
    const lockDir = join(dir, 'dev-runtime', 'worktrees', 'locks')
    const file = join(lockDir, readdirSync(lockDir)[0]!)
    release()
    writeFileSync(file, '')
    return file
  }

  test('is waited for while it may still be written, and taken over once it is old', async () => {
    const dir = scratch()
    const commonDir = join(dir, 'repo')
    const file = await emptyLock(dir, commonDir)
    // In its own process: a wait that never yields would stop this one with it.
    const attempt = () =>
      Bun.spawnSync({
        cmd: [
          process.execPath,
          '-e',
          `import { createRepoMutationOwner } from ${JSON.stringify(new URL('../shell/src/dev-runtime/worktrees/mutation-owner.ts', import.meta.url).pathname)}
           const owner = createRepoMutationOwner({ dataDir: ${JSON.stringify(dir)}, runtimeNodeId: ${JSON.stringify(runtimeNodeId)}, pollIntervalMs: 5 })
           try {
             (await owner.holdLock(${JSON.stringify(commonDir)}, 'worktree-create', 50))()
             console.log('held')
           } catch (error) { console.log(error.code) }`,
        ],
        timeout: 5_000,
        stderr: 'inherit',
      })
        .stdout.toString()
        .trim()
    expect(attempt()).toBe('lock_timeout')
    const old = new Date(Date.now() - 60_000)
    utimesSync(file, old, old)
    expect(attempt()).toBe('held')
    expect(existsSync(file)).toBe(false)
  })

  test('is never there without the name of its owner', async () => {
    const dir = scratch()
    const owner = createRepoMutationOwner({ dataDir: dir, runtimeNodeId })
    const lockDir = join(dir, 'dev-runtime', 'worktrees', 'locks')
    const { writeSync } = fs
    const atWrite: string[][] = []
    // Where a process that ends now stops: before the record is written.
    const write = spyOn(fs, 'writeSync').mockImplementation(((
      ...args: Parameters<typeof writeSync>
    ) => {
      atWrite.push(readdirSync(lockDir).filter((name) => name.endsWith('.lock')))
      return writeSync(...args)
    }) as typeof writeSync)
    try {
      ;(await owner.holdLock(join(dir, 'repo'), 'follow-up delivery'))()
    } finally {
      write.mockRestore()
    }
    expect(atWrite.length).toBeGreaterThan(0)
    expect(atWrite.flat()).toEqual([])
    expect(readdirSync(lockDir)).toEqual([])
  })

  test('is not left behind by a disk that cannot take it', () => {
    const dir = scratch()
    const child = Bun.spawnSync({
      cmd: [
        'sh',
        '-c',
        `trap '' XFSZ; ulimit -f 0; exec "$0" -e "$1"`,
        process.execPath,
        `import { createRepoMutationOwner } from ${JSON.stringify(new URL('../shell/src/dev-runtime/worktrees/mutation-owner.ts', import.meta.url).pathname)}
         const owner = createRepoMutationOwner({ dataDir: ${JSON.stringify(dir)}, runtimeNodeId: 'node' })
         try { await owner.holdLock('/repo', 'worktree-create', 50) } catch (error) { console.log(error.code) }`,
      ],
      timeout: 5_000,
      stderr: 'inherit',
    })
    expect(child.stdout.toString().trim()).toBe('EFBIG')
    expect(readdirSync(join(dir, 'dev-runtime', 'worktrees', 'locks'))).toEqual([])
  })
})

describe('cleanup journal', () => {
  test('an entry written after a torn last line is kept', () => {
    const file = join(scratch(), 'journal', 'plan.jsonl')
    const journal = createCleanupJournal({ file })
    const entry = { jobId: 'job', worktreeId: 'wt', step: 'quarantine' }
    journal.append({ ...entry, seq: 1, state: 'started' })
    const whole = readFileSync(file, 'utf8')
    writeFileSync(file, whole + whole.slice(0, 20))
    journal.append({ ...entry, seq: 2, state: 'completed', result: { trashRoot: '/trash' } })
    expect(journal.completedSteps('job').get('quarantine')?.result).toEqual({ trashRoot: '/trash' })
    expect(journal.replay().map(({ seq }) => seq)).toEqual([1, 2])
  })
})

describe('idempotency ledger', () => {
  test('replays the recorded result instead of repeating the side effect', async () => {
    const dir = scratch()
    const commonDir = join(dir, 'repo')
    const owner = createRepoMutationOwner({ dataDir: dir, runtimeNodeId })
    let runs = 0
    const first = await owner.withMutation(
      { repoCommonDir: commonDir, operation: 'worktree-create', idempotencyKey: 'retry-key' },
      async () => {
        runs += 1
        return { id: 'wt-1' }
      }
    )
    const second = await owner.withMutation(
      { repoCommonDir: commonDir, operation: 'worktree-create', idempotencyKey: 'retry-key' },
      async () => {
        runs += 1
        return { id: 'wt-2' }
      }
    )
    expect(runs).toBe(1)
    expect(first).toEqual({ id: 'wt-1' })
    expect(second).toEqual({ id: 'wt-1' })
  })

  test('a completed mutation is deduplicated across real processes', async () => {
    const dir = scratch()
    const commonDir = join(dir, 'repo')
    await Bun.write(join(commonDir, '.keep'), '')
    const child = spawnChild(dir, commonDir, 'complete', { key: 'shared-key' })
    await child.exited
    expect(child.exitCode).toBe(0)
    expect(readFileSync(join(commonDir, 'child-marker'), 'utf8')).toBe('created-once')

    // The parent retries the same logical mutation: no duplicate side effect,
    // the recorded result replays.
    const owner = createRepoMutationOwner({ dataDir: dir, runtimeNodeId })
    let ranLocally = false
    const replayed = await owner.withMutation(
      { repoCommonDir: commonDir, operation: 'worktree-create', idempotencyKey: 'shared-key' },
      async () => {
        ranLocally = true
        return { created: true, worktreeId: 'wt-parent' }
      }
    )
    expect(ranLocally).toBe(false)
    expect(replayed).toEqual({ created: true, worktreeId: 'wt-child' })
  })

  test('rejects malformed idempotency keys', async () => {
    const dir = scratch()
    const owner = createRepoMutationOwner({ dataDir: dir, runtimeNodeId })
    // Spaces are printable ASCII (valid per the limits registry); control
    // characters and over-long keys are not.
    expect(
      owner.withMutation(
        {
          repoCommonDir: join(dir, 'r'),
          operation: 'op',
          idempotencyKey: `bad${String.fromCharCode(1)}key`,
        },
        async () => 'x'
      )
    ).rejects.toMatchObject({ code: 'invalid_state' })
    expect(
      owner.withMutation(
        { repoCommonDir: join(dir, 'r'), operation: 'op', idempotencyKey: 'k'.repeat(129) },
        async () => 'x'
      )
    ).rejects.toMatchObject({ code: 'invalid_state' })
  })
})
