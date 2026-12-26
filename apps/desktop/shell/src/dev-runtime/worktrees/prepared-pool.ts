// Prepared worktree pool: a latency hedge for "New session" with worktrees on.
//
// Per repository and worktree base directory the pool keeps up to `size`
// checkouts made ahead of time in an Adea-owned `.adea-prepared` folder beside
// the session worktrees (same filesystem, so a claim is a rename): `git
// worktree add --detach --no-checkout --lock --reason adea-prepared`, then
// `git reset --hard <base>` fills it, with hooks and fsmonitor off. A ready
// entry carries a marker (the base SHA) in its own git admin directory.
//
// A create claims one: `git worktree move -f -f` to the target path, unlock,
// then `git checkout --no-track -b <branch> <base>` (a stale entry is first
// reset to the current base). The claim then rejoins the normal create path,
// which proves the toplevel, the gitdir backlink and the identity exactly as
// for a fresh `git worktree add`. Anything that goes wrong is swallowed and
// the normal path runs unchanged: the pool is never the only way to create.
//
// Prepared checkouts have no worktree record, so they never list as user
// worktrees; they stay locked, so git never prunes them and the janitor skips
// them. They are removed when the repository's project is unbound or its
// record is removed, and a refill clears crash leftovers.
//
// Primary donor: Orca (https://github.com/stablyai/orca)
// `src/main/workspaces/creation/preparation/worktree-create-preparation-pool.ts`,
// `src/main/git/worktrees/creation/worktree-preparation-add.ts`,
// `src/main/git/worktrees/creation/worktree-preparation-finalization-work.ts`,
// MIT License. Copyright (c) 2026 Stably AI, Inc.
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, isAbsolute, join, resolve } from 'node:path'

import { isCheckedOut } from './identity'
import { GitChildKilledError, runGit, type GitRunOptions, type GitRunResult } from './git-run'
import { parseWorktreeList } from './discovery'

/** The Adea-owned folder inside a worktree base directory that holds prepared checkouts. */
export const PREPARED_DIR_NAME = '.adea-prepared'
/** The lock reason that marks a checkout as Adea's prepared one. */
export const PREPARED_LOCK_REASON = 'adea-prepared'
/** Written into the entry's git admin dir once it is filled; holds the base SHA. */
const READY_MARKER = 'adea-prepared-ready'
/** Preparation never runs the user's hooks and never starts an fsmonitor daemon. */
const QUIET_GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'] as const
/** Filling a large checkout can take longer than the default git child budget. */
const PREPARE_TIMEOUT_MS = 10 * 60_000
const SHA_PATTERN = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/
/** Files written in the same second as the index are "racily clean": git
 *  re-reads every one of them on the next index refresh, which made the
 *  claim's `git checkout -b` ten times slower. The index is refreshed once
 *  this long after the fill, so the claim finds it clean by stat alone. */
export const INDEX_SETTLE_MS = 1_100

export type PoolRepo = Readonly<{
  id: string
  canonicalRoot: string
  /** The repository's git common dir (`<root>/.git`, or a bare clone itself). */
  commonDir: string
}>

type RunGit = (args: readonly string[], options?: GitRunOptions) => Promise<GitRunResult>

/**
 * Whether a path is inside an `.adea-prepared` folder, with either separator: git lists
 * worktrees with `/` on Windows too, so `path.sep` alone missed them there.
 */
const PREPARED_PATH = /[\\/]\.adea-prepared[\\/]/
export function isPreparedPath(path: string): boolean {
  return PREPARED_PATH.test(path)
}

type PreparedEntry = Readonly<{ path: string; adminDir: string; readySha?: string }>

export function createPreparedWorktreePool(options: {
  /** How many prepared checkouts to keep per repository and base directory. */
  size: number
  runGit?: RunGit
  /** Delay before the post-fill index refresh; 0 skips it (tests). */
  indexSettleMs?: number
  onError?: (stage: 'refill' | 'claim', repoId: string, error: unknown) => void
}) {
  const git = options.runGit ?? runGit
  const size = Math.max(0, Math.floor(options.size))
  const indexSettleMs = options.indexSettleMs ?? INDEX_SETTLE_MS
  /** Entries a claim or a refill is working on right now (single process). */
  const busy = new Set<string>()
  /** One background chain per repository, so refills never race each other. */
  const chains = new Map<string, Promise<void>>()

  function report(stage: 'refill' | 'claim', repoId: string, error: unknown): void {
    options.onError?.(stage, repoId, error)
  }

  async function gitOk(args: readonly string[], runOptions: GitRunOptions): Promise<boolean> {
    const result = await git(args, runOptions)
    return result.exitCode === 0
  }

  async function gitChecked(args: readonly string[], runOptions: GitRunOptions): Promise<void> {
    const result = await git(args, runOptions)
    if (result.exitCode !== 0)
      throw new Error(
        `git ${args.find((arg) => !arg.startsWith('-') && !arg.includes('=')) ?? ''} failed: ${result.stderr.trim().slice(0, 256)}`
      )
  }

  /** Fill the checkout at `sha`, then let its index settle (see INDEX_SETTLE_MS). */
  async function resetTo(path: string, sha: string): Promise<void> {
    await gitChecked([...QUIET_GIT, 'reset', '--hard', '--quiet', sha], {
      cwd: path,
      timeoutMs: PREPARE_TIMEOUT_MS,
    })
    if (indexSettleMs <= 0) return
    await new Promise((settled) => setTimeout(settled, indexSettleMs))
    await gitChecked([...QUIET_GIT, 'update-index', '-q', '--refresh'], {
      cwd: path,
      timeoutMs: PREPARE_TIMEOUT_MS,
    })
  }

  function preparedRoot(baseDir: string): string {
    return join(baseDir, PREPARED_DIR_NAME)
  }

  /** Whether the folder is a real one: a base directory inside a checkout may hold a link here. */
  function realFolder(path: string): boolean {
    return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true
  }

  function readText(path: string): string | undefined {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return undefined
    }
  }

  /** The admin dir a checkout's `.git` file names, when it is one of `repo`'s worktrees. */
  function adminDirOf(checkout: string, repo: PoolRepo): string | undefined {
    const dotGit = readText(join(checkout, '.git'))
    const match = dotGit?.match(/^gitdir: (.+)$/m)
    if (!match) return undefined
    const named = match[1]!.trim()
    const adminDir = isAbsolute(named) ? named : resolve(checkout, named)
    try {
      if (realpathSync(dirname(adminDir)) !== realpathSync(join(repo.commonDir, 'worktrees')))
        return undefined
    } catch {
      return undefined
    }
    return adminDir
  }

  /** Whether an admin dir is locked with the pool's own reason. */
  function ownedLock(adminDir: string): boolean {
    return readText(join(adminDir, 'locked'))?.trim() === PREPARED_LOCK_REASON
  }

  /** Prepared checkouts of `repo` in `baseDir`, read from disk (no git child). */
  function scan(
    repo: PoolRepo,
    baseDir: string
  ): {
    entries: PreparedEntry[]
    orphans: string[]
  } {
    const root = preparedRoot(baseDir)
    if (!realFolder(root)) return { entries: [], orphans: [] }
    let names: string[] = []
    try {
      names = readdirSync(root)
    } catch {
      return { entries: [], orphans: [] }
    }
    const entries: PreparedEntry[] = []
    const orphans: string[] = []
    for (const name of names) {
      const path = join(root, name)
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat?.isDirectory() || stat.isSymbolicLink()) continue
      const adminDir = adminDirOf(path, repo)
      if (!adminDir) {
        // A checkout whose `.git` points at an admin dir that no longer exists
        // (pruned, or the repository re-cloned) is a leftover in Adea's own folder.
        const dotGit = readText(join(path, '.git'))
        const named = dotGit?.match(/^gitdir: (.+)$/m)?.[1]?.trim()
        if (named && lstatSync(resolve(path, named), { throwIfNoEntry: false }) === undefined)
          orphans.push(path)
        continue
      }
      if (!ownedLock(adminDir)) continue
      const marker = readText(join(adminDir, READY_MARKER))?.trim()
      entries.push({
        path,
        adminDir,
        ...(marker && SHA_PATTERN.test(marker) ? { readySha: marker } : {}),
      })
    }
    return { entries, orphans }
  }

  /**
   * Remove one prepared checkout and its registration. The registration never outlives the
   * folder: a locked one whose folder is gone is skipped by `git worktree prune` for good, and
   * listed as a stale locked worktree (#336).
   */
  async function discard(repo: PoolRepo, path: string): Promise<void> {
    const cwd = repo.canonicalRoot
    const remove = () =>
      gitOk(['worktree', 'remove', '--force', '--force', path], { cwd }).catch(() => false)
    if (await remove()) return
    // Git refused (a half-made entry): the folder is Adea's own, so it goes.
    if (isPreparedPath(path)) rmSync(path, { recursive: true, force: true })
    // With the folder gone, the same command drops the registration, lock and all. Never a prune:
    // that also forgets every other worktree whose folder is away for now.
    await remove()
  }

  /**
   * Registrations the pool locked whose folder is gone (a prepare that failed, was aborted, or
   * whose folder was deleted by hand). `scan` reads folders, so it never sees them; they are
   * removed here before every refill, and by `sweep` when the host starts.
   */
  async function sweepRegistrations(repo: PoolRepo): Promise<void> {
    const listed = await git(['worktree', 'list', '--porcelain'], { cwd: repo.canonicalRoot })
    if (listed.exitCode !== 0) return
    for (const entry of parseWorktreeList(listed.stdout)) {
      if (entry.lockReason !== PREPARED_LOCK_REASON || !isPreparedPath(entry.path)) continue
      const path = resolve(entry.path)
      if (busy.has(path) || lstatSync(path, { throwIfNoEntry: false }) !== undefined) continue
      await discard(repo, path)
    }
  }

  async function fill(repo: PoolRepo, baseDir: string, baseSha: string): Promise<void> {
    const root = preparedRoot(baseDir)
    // Never with its parents: a project moved since the refill was queued must not get an empty
    // folder back at its old place.
    if (!realFolder(root)) mkdirSync(root, { mode: 0o700 })
    if (!realFolder(root)) throw new Error('the prepared folder is not a real folder')
    const path = join(root, randomBytes(6).toString('hex'))
    busy.add(path)
    try {
      await gitChecked(
        [
          ...QUIET_GIT,
          'worktree',
          'add',
          '--detach',
          '--no-checkout',
          '--lock',
          '--reason',
          PREPARED_LOCK_REASON,
          path,
          baseSha,
        ],
        { cwd: repo.canonicalRoot, timeoutMs: PREPARE_TIMEOUT_MS }
      )
      await resetTo(path, baseSha)
      const adminDir = adminDirOf(path, repo)
      if (!adminDir || !ownedLock(adminDir)) throw new Error('prepared checkout is not locked')
      writeFileSync(join(adminDir, READY_MARKER), `${baseSha}\n`, { mode: 0o600 })
    } catch (error) {
      await discard(repo, path).catch(() => undefined)
      throw error
    } finally {
      busy.delete(path)
    }
  }

  /** Bring the pool for `repo`/`baseDir` to `size` ready entries at `baseSha`. */
  async function refill(repo: PoolRepo, baseDir: string, baseSha: string): Promise<void> {
    await sweepRegistrations(repo)
    const { entries, orphans } = scan(repo, baseDir)
    for (const orphan of orphans) rmSync(orphan, { recursive: true, force: true })
    const live: PreparedEntry[] = []
    for (const entry of entries) {
      if (busy.has(entry.path)) continue
      // An entry without its marker was left half-made by an earlier run.
      if (entry.readySha === undefined) await discard(repo, entry.path)
      else live.push(entry)
    }
    // A claim may take an entry while this refill awaits git: each step re-checks.
    for (const extra of live.splice(size))
      if (!busy.has(extra.path)) await discard(repo, extra.path)
    for (const entry of live) {
      if (entry.readySha === baseSha || busy.has(entry.path)) continue
      // The base moved: bring the entry along now rather than at claim time.
      busy.add(entry.path)
      try {
        unlinkSync(join(entry.adminDir, READY_MARKER))
        await resetTo(entry.path, baseSha)
        writeFileSync(join(entry.adminDir, READY_MARKER), `${baseSha}\n`, { mode: 0o600 })
      } catch (error) {
        await discard(repo, entry.path).catch(() => undefined)
        throw error
      } finally {
        busy.delete(entry.path)
      }
    }
    for (let missing = size - live.length; missing > 0; missing -= 1)
      await fill(repo, baseDir, baseSha)
  }

  /** Queue a background refill; never throws, never blocks the caller. */
  function schedule(input: {
    repo: PoolRepo
    baseDir: string
    /** The base to prepare at; resolved when the refill runs. */
    baseSha: string | (() => Promise<string>)
  }): void {
    if (size === 0) return
    const previous = chains.get(input.repo.id) ?? Promise.resolve()
    const next = previous
      .then(async () => {
        const baseSha = typeof input.baseSha === 'string' ? input.baseSha : await input.baseSha()
        if (!SHA_PATTERN.test(baseSha)) return
        await refill(input.repo, input.baseDir, baseSha)
      })
      .catch((error) => report('refill', input.repo.id, error))
    chains.set(input.repo.id, next)
    void next.finally(() => {
      if (chains.get(input.repo.id) === next) chains.delete(input.repo.id)
    })
  }

  /**
   * Move a ready entry to `worktreePath` on a new branch at `baseSha`. True
   * when the checkout is in place on its branch, unlocked; false on any miss
   * or failure, with nothing left at `worktreePath`.
   */
  async function claim(input: {
    repo: PoolRepo
    baseDir: string
    worktreePath: string
    branchName: string
    baseSha: string
    signal?: AbortSignal
  }): Promise<boolean> {
    if (size === 0) return false
    let entry: PreparedEntry | undefined
    try {
      entry = scan(input.repo, input.baseDir).entries.find(
        (candidate) => candidate.readySha !== undefined && !busy.has(candidate.path)
      )
    } catch (error) {
      report('claim', input.repo.id, error)
      return false
    }
    if (!entry) return false
    busy.add(entry.path)
    const { repo, worktreePath } = input
    let moved = false
    try {
      // Taken off the pool before anything else, so a crash never offers it twice.
      unlinkSync(join(entry.adminDir, READY_MARKER))
      if (entry.readySha !== input.baseSha)
        await gitChecked([...QUIET_GIT, 'reset', '--hard', '--quiet', input.baseSha], {
          cwd: entry.path,
          ...(input.signal ? { signal: input.signal } : {}),
        })
      // Two forces move a locked worktree; it stays locked until it is ours.
      await gitChecked(['worktree', 'move', '-f', '-f', entry.path, worktreePath], {
        cwd: repo.canonicalRoot,
        ...(input.signal ? { signal: input.signal } : {}),
      })
      moved = true
      await gitChecked(['worktree', 'unlock', worktreePath], { cwd: repo.canonicalRoot })
      // The branch is made the way `git worktree add -b` makes it, hooks included.
      await gitChecked(
        ['checkout', '--quiet', '--no-track', '-b', input.branchName, input.baseSha],
        {
          cwd: worktreePath,
          ...(input.signal ? { signal: input.signal } : {}),
        }
      )
      return true
    } catch (error) {
      report('claim', input.repo.id, error)
      const branchRef = `refs/heads/${input.branchName}`
      const killed = error instanceof GitChildKilledError
      // Only the person's post-checkout hook failed: git runs it last, the checkout is in place.
      if (moved && !killed && (await isCheckedOut(worktreePath, branchRef, input.baseSha)))
        return true
      // Nothing of the claim may stay behind at the target: the normal create runs next.
      await discard(repo, moved ? worktreePath : entry.path).catch(() => undefined)
      if (moved) {
        rmSync(worktreePath, { recursive: true, force: true })
        // Its registration goes with its folder; never a prune, which forgets other worktrees too.
        await discard(repo, worktreePath).catch(() => undefined)
      }
      return false
    } finally {
      busy.delete(entry.path)
    }
  }

  /** Remove every prepared checkout of `repo`, wherever its base directory is. */
  async function discardAll(repo: PoolRepo): Promise<number> {
    const pending = chains.get(repo.id)
    if (pending) await pending
    const listed = await git(['worktree', 'list', '--porcelain'], { cwd: repo.canonicalRoot })
    if (listed.exitCode !== 0) return 0
    let removed = 0
    const roots = new Set<string>()
    for (const entry of parseWorktreeList(listed.stdout)) {
      if (entry.lockReason !== PREPARED_LOCK_REASON) continue
      if (!isPreparedPath(entry.path)) continue
      await discard(repo, entry.path)
      roots.add(dirname(entry.path))
      removed += 1
    }
    for (const root of roots) {
      try {
        if (readdirSync(root).length === 0) rmSync(root, { recursive: true, force: true })
      } catch {
        // Already gone.
      }
    }
    return removed
  }

  /**
   * Remove `repo`'s locked prepared registrations whose folder is gone, queued behind any refill
   * of the repository: the host runs it on start, so a failed or aborted prepare from an earlier
   * run is gone before the person clicks the project (#336). Never throws.
   */
  function sweep(repo: PoolRepo): Promise<void> {
    if (size === 0) return Promise.resolve()
    const previous = chains.get(repo.id) ?? Promise.resolve()
    const next = previous
      .then(() => sweepRegistrations(repo))
      .catch((error) => report('refill', repo.id, error))
    chains.set(repo.id, next)
    void next.finally(() => {
      if (chains.get(repo.id) === next) chains.delete(repo.id)
    })
    return next
  }

  /** Settles once every queued refill has finished (tests and shutdown). */
  async function idle(): Promise<void> {
    while (chains.size > 0) await Promise.all(chains.values())
  }

  return Object.freeze({ size, schedule, sweep, claim, discardAll, idle })
}
