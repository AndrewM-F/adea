// The repository lock and the cleanup journal after a crash, a full disk or a sleeping computer:
// one operation at a time, no wait without an end, and no journal entry lost to a torn one.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createCleanupJournal } from '../shell/src/dev-runtime/worktrees/journal'
import { createRepoMutationOwner } from '../shell/src/dev-runtime/worktrees/mutation-owner'
import { identityOfPath } from '../shell/src/dev-runtime/worktrees/identity'
import { quarantineWorktree, worktreeTrashRoot } from '../shell/src/dev-runtime/worktrees/trash'

const COMMON_DIR = '/repo/.git'
const NODE = 'node-1'
const undo: Array<() => void> = []

afterEach(() => {
  for (const step of undo.splice(0).toReversed()) step()
})

function scratch(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'adea-lock-faults-')))
  undo.push(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function lockFile(dataDir: string): string {
  const name = createHash('sha256').update(COMMON_DIR).digest('hex')
  return join(dataDir, 'dev-runtime', 'worktrees', 'locks', `${name}.lock`)
}

const owner = (dataDir: string, extra = {}) =>
  createRepoMutationOwner({ dataDir, runtimeNodeId: NODE, pollIntervalMs: 1, ...extra })

const lock = (dataDir: string, extra = {}, timeoutMs = 5) =>
  owner(dataDir, extra).holdLock(COMMON_DIR, 'worktree-create', timeoutMs)

/** Makes each write take at most `most` bytes, then fails after the first one when the disk is `full`. */
function shortWrites(most: number, full: boolean): void {
  const real = fs.writeSync
  let calls = 0
  const spy = spyOn(fs, 'writeSync').mockImplementation(((
    fd: number,
    data: Uint8Array | string,
    offset?: number
  ) => {
    calls += 1
    if (full && calls > 1) throw Object.assign(new Error('no space'), { code: 'ENOSPC' })
    const bytes = Buffer.from(data as string)
    const from = typeof data === 'string' ? 0 : (offset ?? 0)
    return real(fd, bytes, from, Math.min(most, bytes.length - from))
  }) as typeof fs.writeSync)
  undo.push(() => spy.mockRestore())
}

describe('the repository lock', () => {
  test('a lock file a crash left empty times out instead of hanging the app', async () => {
    const dataDir = scratch()
    owner(dataDir)
    fs.writeFileSync(lockFile(dataDir), '')
    // The busy wait never yielded: only another process can end it.
    const child = Bun.spawnSync(
      [
        process.execPath,
        '-e',
        `import { createRepoMutationOwner } from ${JSON.stringify(join(import.meta.dir, '../shell/src/dev-runtime/worktrees/mutation-owner.ts'))}
         const owner = createRepoMutationOwner({ dataDir: ${JSON.stringify(dataDir)}, runtimeNodeId: 'node-1', pollIntervalMs: 1 })
         await owner.holdLock(${JSON.stringify(COMMON_DIR)}, 'op', 5).catch((error) => console.log(error.code))`,
      ],
      { timeout: 4_000 }
    )
    expect(child.stdout.toString().trim()).toBe('lock_timeout')
  })

  test('an empty lock file is taken over once it is older than the stale window', async () => {
    const dataDir = scratch()
    owner(dataDir)
    const file = lockFile(dataDir)
    fs.writeFileSync(file, '')
    const old = new Date(Date.now() - 31_000)
    fs.utimesSync(file, old, old)
    const release = await lock(dataDir)
    expect(owner(dataDir).lockOwner(COMMON_DIR)?.pid).toBe(process.pid)
    release()
    expect(fs.existsSync(file)).toBe(false)
  })

  test('a lock the disk had no room for leaves no lock file behind', async () => {
    const dataDir = scratch()
    owner(dataDir)
    shortWrites(10, true)
    await expect(lock(dataDir)).rejects.toThrow('no space')
    expect(fs.existsSync(lockFile(dataDir))).toBe(false)
  })

  test('a lock written in pieces is whole', async () => {
    const dataDir = scratch()
    owner(dataDir)
    shortWrites(10, false)
    const release = await lock(dataDir)
    expect(owner(dataDir).lockOwner(COMMON_DIR)?.operation).toBe('worktree-create')
    release()
  })

  test('an operation still running in this app keeps its lock when the computer slept', async () => {
    const dataDir = scratch()
    const release = await lock(dataDir)
    // Woken 31 s later: the wait of a second operation runs before the holder's next heartbeat.
    const later = () => new Date(Date.now() + 31_000)
    await expect(lock(dataDir, { clock: later })).rejects.toMatchObject({ code: 'lock_timeout' })
    release()
    ;(await lock(dataDir))()
  })

  test('a waiter never takes over a lock that changed hands after it read it', async () => {
    const dataDir = scratch()
    owner(dataDir)
    const file = lockFile(dataDir)
    const at = new Date().toISOString()
    const record = (pid: number, nonce: string) =>
      JSON.stringify({
        pid,
        runtimeNodeId: NODE,
        nonce,
        operation: 'worktree-create',
        acquiredAt: at,
        heartbeatAt: at,
        commonDir: COMMON_DIR,
      })
    // A pid no process can have: the first owner is gone.
    fs.writeFileSync(file, record(2 ** 30, 'gone'))
    const live = record(process.ppid, 'live')
    let reads = 0
    const rename = fs.renameSync
    const swap = spyOn(fs, 'renameSync').mockImplementation(((from: string, to: string) => {
      // Another process took the stale lock over just before this rename.
      if (from === file && reads++ === 0) fs.writeFileSync(file, live)
      return rename(from, to)
    }) as typeof fs.renameSync)
    undo.push(() => swap.mockRestore())
    await expect(lock(dataDir)).rejects.toMatchObject({ code: 'lock_timeout' })
    expect(fs.readFileSync(file, 'utf8')).toBe(live)
    expect(reads).toBe(1)
  })

  test('releasing never removes the lock of a later operation', async () => {
    const dataDir = scratch()
    const file = lockFile(dataDir)
    const release = await lock(dataDir)
    const taken = JSON.parse(fs.readFileSync(file, 'utf8'))
    fs.writeFileSync(file, JSON.stringify({ ...taken, nonce: 'someone-else' }))
    release()
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).nonce).toBe('someone-else')
  })
})

describe('the cleanup journal', () => {
  const entry = (step: string, state: 'started' | 'completed' | 'rolled_back') => ({
    jobId: 'job',
    worktreeId: 'wt',
    seq: 1,
    step,
    state,
  })

  test('an entry after a torn one is kept: a rollback is never forgotten', () => {
    const file = join(scratch(), 'job.jsonl')
    const journal = createCleanupJournal({ file })
    journal.append(entry('quarantine', 'completed'))
    fs.appendFileSync(file, '{"jobId":"job","wor')
    journal.append(entry('quarantine', 'rolled_back'))
    expect(journal.replay().map((item) => item.state)).toEqual(['completed', 'rolled_back'])
    expect(journal.completedSteps('job').size).toBe(0)
  })

  test('an entry written in pieces is whole', () => {
    const journal = createCleanupJournal({ file: join(scratch(), 'job.jsonl') })
    shortWrites(10, false)
    journal.append(entry('unregister', 'completed'))
    expect([...journal.completedSteps('job').keys()]).toEqual(['unregister'])
  })
})

describe('moving a worktree to the trash', () => {
  test('a record that cannot be written puts the worktree back', () => {
    const dir = scratch()
    const worktreePath = join(dir, 'base', 'worktree')
    fs.mkdirSync(worktreePath, { recursive: true })
    fs.writeFileSync(join(worktreePath, 'work.txt'), 'work\n')
    const identity = identityOfPath(worktreePath)
    const spy = spyOn(fs, 'writeFileSync').mockImplementation(() => {
      throw Object.assign(new Error('no space'), { code: 'ENOSPC' })
    })
    undo.push(() => spy.mockRestore())
    expect(() =>
      quarantineWorktree({
        worktreeId: 'wt',
        worktreePath,
        repoPath: join(dir, 'repo'),
        expectedIdentity: { device: identity.device ?? '', inode: identity.inode ?? '' },
      })
    ).toThrow('no space')
    expect(fs.readFileSync(join(worktreePath, 'work.txt'), 'utf8')).toBe('work\n')
    expect(fs.readdirSync(worktreeTrashRoot(worktreePath))).toEqual([])
  })
})
