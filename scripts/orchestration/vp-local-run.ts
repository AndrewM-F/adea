#!/usr/bin/env node
// Runs a Vite+ task with a local task cache that lives outside every checkout.
//
//   node scripts/orchestration/vp-local-run.ts [task] [-- vp-args...]        (default task: orch:build)
//
// Vite Task keeps one cache entry per task inside the directory `VITE_CACHE_PATH` names, and one `vp run` uses one
// directory. The directory is chosen by the state of the checkout:
//   - clean:   no local changes and no untracked files. The directory is shared by every clean checkout of the same
//              repository at the same commit (`repo-<repository>/head-<commit>/<environment>`).
//   - working: local changes, untracked files, or no commit. The directory belongs to this checkout alone
//              (`checkout-<path>/state-*/<environment>`), so its files are never replayed anywhere else.
// The environment part is the build-relevant environment (see `environmentKey`), so A, B, A replays the A entries.
//
// Sharing across checkouts is only as safe as the outputs are portable. Vite Task fingerprints the inputs of every task,
// including `ORCH_TOOLCHAIN` (the framework's toolchain-identity), and a task whose output embeds the absolute path of the checkout
// that built it carries that checkout's canonical path in its command (`ORCH_CHECKOUT`, see scripts/orchestration/orch-graph.ts). A
// different checkout therefore misses and rebuilds rather than replaying a path that is not its own. The directory only
// decides which entries are visible, never whether an entry is valid.
//
// Modes:
//   - bypass: `CI` is set, `VITE_CACHE_PATH` is already in the environment, the cache home is not absolute, the cache
//             directory fails the checks in `ensurePrivateDirectory`, the lock is malformed or foreign, or the checkout
//             changed while the run waited for the lock. The run is the plain `vp run <task>` it was before this wrapper.
//   - clean, working: the two shared-directory modes above, with `--cache`.
//
// Locking (`withLock`): a run holds `<directory>.lock`, and records the process group it started at `<directory>.lock.run`.
// A lock whose owner has exited is reclaimed only when no recorded group is still running. Reclaiming takes the
// `<directory>.lock.reclaim` mutex, which is never broken by age or guessed ownership: if it is held, the wait is bounded
// and the run fails with a message naming it. Malformed, symlinked or foreign lock files are never deleted.
//
// A lock that is released while another run is reading it is absent to that reader, not a failure: the reader waits for
// the lock again. The lock file's existence is what excludes a second holder, so a reader that finds it gone waits rather
// than runs, and a run that created the lock itself is the only one that may hold it.
//
// After the lock is acquired, `runUnderLock` plans the directory again. A checkout can change during a long wait, so if its
// commit, cleanliness or cache directory no longer matches the plan, nothing is launched against the shared directory.
// The root tsconfig targets ES2022; these scripts sort arrays and need the ES2023 array lib for `toSorted`.
/// <reference lib="es2023.array" />
import { Effect, Result } from 'effect'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostMain,
  runHostSync,
} from '../tooling/host-effect.ts'

export const DEFAULT_TASK = 'orch:build'

/** An environment the wrapper reads and extends. */
type Environment = Record<string, string | undefined>

/** A token a lock or run record carries: the process that wrote it and a fresh uuid. */
export interface LockToken {
  readonly pid: number
  readonly uuid: string
  readonly text: string
}

/** The interleaving seams the lock's own tests use. */
export interface LockHooks {
  beforeRead?: (path: string) => void
  staleObserved?: () => Promise<void>
  reclaimLocked?: () => Promise<void>
  reclaimRunRemoved?: () => Promise<void>
}

/** How long a wait may be, how often it looks, and the seams a test uses. */
export interface LockOptions {
  readonly timeoutMs?: number
  readonly pollMs?: number
  readonly hooks?: LockHooks
}

/** Records the process group the work started, so a later run waits for it. */
export type Register = (pid: number) => void

/** The material everything outside the commit that changes a cached build means is hashed from. */
export interface EnvironmentKeyInput {
  readonly root: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly nodeVersion: string
  readonly platform: string
  readonly arch: string
  readonly vitePlusVersion: string
}

/** What one run decided about the cache directory. */
export interface SharedCachePlan {
  readonly mode: 'clean' | 'working'
  readonly reason: string
  readonly cacheHome: string
  readonly directory: string
}

/** A run that keeps the plain `vp run` it had before this wrapper. */
export interface BypassPlan {
  readonly mode: 'bypass'
  readonly reason: string
}

/** The cache directory one run uses, or the reason it uses none. */
export type CachePlan = SharedCachePlan | BypassPlan

/** What `planCache` is asked for. */
export interface PlanCacheInput extends EnvironmentKeyInput {
  readonly home?: string
}

/** How a checkout stands: the commit it is at, and whether it has changes that commit does not record. */
export interface CheckoutState {
  readonly head: string | null
  readonly dirty: boolean
}

/** What running under the lock did, or why nothing ran under it. */
export type LockedOutcome<T> = { replanned: true; reason: string } | { replanned: false; value: T }

/** What `runVp` ends with. */
export interface VpRun {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
}
const SCHEMA = 'vp-local-run-v3'
const ENV_PREFIXES = [
  'NODE_ENV',
  'NODE_OPTIONS',
  'BUN_',
  'VITE_',
  'ORCH_',
  'NPM_CONFIG_',
  'npm_config_',
]
const LOCK_TIMEOUT_MS = 60 * 60_000
const LOCK_POLL_MS = 100
const TOKEN = /^([1-9]\d*)\n([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

/** A lock or run record that is not in the expected form. It is preserved and the run falls back to bypass. */
export class LockRefused extends Error {}

/** A refusal of the shared cache directory by its safety checks. Its message may name an environment-derived path. */
export class CacheRefusal extends Error {}

/** A rejected command line. Its message repeats the arguments it rejects. */
export class UsageError extends Error {}

/**
 * The only text the wrapper prints about a failure. Messages can name paths taken from the environment (the cache home)
 * or from the arguments, so no error message is printed; a failure is reported by its fixed category.
 */
export const CATEGORY = {
  refused: 'the shared cache directory failed its safety checks',
  unprepared: 'the shared cache directory could not be prepared',
  lockRecord: 'the shared cache lock record was refused',
  usage: 'usage: vp-local-run.ts [task] [-- arguments]',
  failed: 'the command failed',
}

/** The fixed category for a failure to prepare the cache directory. */
export function directoryCategory(error: unknown): string {
  return error instanceof CacheRefusal ? CATEGORY.refused : CATEGORY.unprepared
}

/** The fixed category for a failure of the command as a whole. */
export function failureCategory(error: unknown): string {
  return error instanceof UsageError ? CATEGORY.usage : CATEGORY.failed
}

const failWith = (error: unknown) => Effect.fail(new HostOperationFailure(error))
const sha256 = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex')
const shortHash = (value: string): string => sha256(value).slice(0, 32)

function gitEffect(
  root: string,
  args: readonly string[]
): Effect.Effect<string, HostOperationFailure> {
  return hostSync(() =>
    execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  )
}

function checkoutStateEffect(root: string): Effect.Effect<CheckoutState> {
  return Effect.gen(function* () {
    const head = yield* gitEffect(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    const dirty =
      (yield* gitEffect(root, ['status', '--porcelain', '--untracked-files=all'])) !== ''
    return { head: /^[0-9a-f]{40,64}$/.test(head) ? head : null, dirty }
  }).pipe(Effect.orElseSucceed(() => ({ head: null, dirty: true })))
}

/** The commit the checkout is at, and whether it has changes that commit does not record (untracked files count). */
export function checkoutState(root: string): CheckoutState {
  return runHostSync(checkoutStateEffect(root))
}

function repositoryDirectoryEffect(root: string): Effect.Effect<string | null> {
  return Effect.gen(function* () {
    const commonDir = yield* gitEffect(root, ['rev-parse', '--git-common-dir'])
    return yield* hostSync(() => realpathSync(resolve(root, commonDir)))
  }).pipe(Effect.orElseSucceed(() => null))
}

/** The canonical git common directory: every worktree of one repository names the same one. `null` if there is none. */
export function repositoryDirectory(root: string): string | null {
  return runHostSync(repositoryDirectoryEffect(root))
}

function fileDigestEffect(file: string): Effect.Effect<string, HostOperationFailure> {
  return hostSync(() => (existsSync(file) ? sha256(readFileSync(file)) : 'absent'))
}

/** The build-relevant environment, as sorted pairs. Variables outside the prefixes never affect the key. */
export function relevantEnvironment(
  env: Readonly<Record<string, string | undefined>>
): [string, string | undefined][] {
  return Object.keys(env)
    .filter(
      (name) => name !== 'VITE_CACHE_PATH' && ENV_PREFIXES.some((prefix) => name.startsWith(prefix))
    )
    .toSorted()
    .map((name) => [name, env[name]])
}

function environmentKeyEffect({
  root,
  env,
  nodeVersion,
  platform,
  arch,
  vitePlusVersion,
}: EnvironmentKeyInput): Effect.Effect<string, HostOperationFailure> {
  return Effect.gen(function* () {
    const lockfile =
      (yield* fileDigestEffect(join(root, 'bun.lock'))) +
      (yield* fileDigestEffect(join(root, 'bun.lockb')))
    const config = yield* fileDigestEffect(join(root, 'vite.config.ts'))
    const material = {
      schema: SCHEMA,
      vitePlus: vitePlusVersion,
      node: nodeVersion,
      platform,
      arch,
      lockfile,
      config,
      env: relevantEnvironment(env),
    }
    return shortHash(JSON.stringify(material))
  })
}

/** Everything outside the commit and the input files that changes what a cached build means, hashed into one name. */
export function environmentKey(input: EnvironmentKeyInput): string {
  return runHostSync(environmentKeyEffect(input))
}

/** The cache home: ADEA_VP_CACHE_HOME, else $XDG_CACHE_HOME/adea-vp, else ~/.cache/adea-vp. Only absolute paths count. */
export function defaultCacheHome(
  env: Readonly<Record<string, string | undefined>>,
  home: string = homedir()
): string | null {
  if (env.ADEA_VP_CACHE_HOME && isAbsolute(env.ADEA_VP_CACHE_HOME)) return env.ADEA_VP_CACHE_HOME
  if (env.XDG_CACHE_HOME && isAbsolute(env.XDG_CACHE_HOME))
    return join(env.XDG_CACHE_HOME, 'adea-vp')
  if (home && isAbsolute(home)) return join(home, '.cache', 'adea-vp')
  return null
}

function planCacheEffect({
  root,
  env,
  nodeVersion,
  platform,
  arch,
  vitePlusVersion,
  home,
}: PlanCacheInput): Effect.Effect<CachePlan, HostOperationFailure> {
  return Effect.gen(function* () {
    if (env.CI) return { mode: 'bypass', reason: 'CI is set' } as CachePlan
    if (env.VITE_CACHE_PATH !== undefined)
      return { mode: 'bypass', reason: 'VITE_CACHE_PATH is already set' } as CachePlan
    const cacheHome = defaultCacheHome(env, home)
    if (cacheHome === null) return { mode: 'bypass', reason: 'no absolute cache home' } as CachePlan
    const environment = yield* environmentKeyEffect({
      root,
      env,
      nodeVersion,
      platform,
      arch,
      vitePlusVersion,
    })
    const state = yield* checkoutStateEffect(root)
    const repository = yield* repositoryDirectoryEffect(root)
    if (state.head && !state.dirty && repository !== null)
      return {
        mode: 'clean',
        reason: 'clean checkout, shared by the repository at this commit',
        cacheHome,
        directory: join(
          cacheHome,
          `repo-${shortHash(repository)}`,
          `head-${state.head}`,
          environment
        ),
      } as CachePlan
    const realRoot = yield* hostSync(() => realpathSync(root))
    const checkout = `checkout-${shortHash(realRoot)}`
    const reason = !state.head
      ? 'no commit'
      : state.dirty
        ? 'local changes or untracked files'
        : 'no git repository'
    return {
      mode: 'working',
      reason,
      cacheHome,
      directory: join(
        cacheHome,
        checkout,
        state.head ? 'state-changed' : 'state-no-commit',
        environment
      ),
    } as CachePlan
  })
}

/**
 * Chooses the cache for one run (see the header). Nothing is created here; `ensurePrivateDirectory` does that and can
 * still refuse the directory, in which case the run falls back to bypass.
 */
export function planCache(input: PlanCacheInput): CachePlan {
  return runHostSync(planCacheEffect(input))
}

function lstatOrNullEffect(path: string): Effect.Effect<Stats | null, HostOperationFailure> {
  return hostSync(() => {
    try {
      return lstatSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  })
}

/** Components above the cache home may be system directories: owned by the user or root, not writable by others. */
function assertAncestor(path: string, stats: Stats, uid: number | null): void {
  if (stats.isSymbolicLink()) throw new CacheRefusal(`${path} is a symbolic link`)
  if (!stats.isDirectory()) throw new CacheRefusal(`${path} is not a directory`)
  if (uid !== null && stats.uid !== uid && stats.uid !== 0)
    throw new CacheRefusal(`${path} is owned by another user`)
  if (stats.mode & 0o022 && !(stats.mode & 0o1000))
    throw new CacheRefusal(`${path} is writable by group or others`)
}

/** Components under the cache home belong to the current user and are writable by no one else. */
function assertOwned(path: string, stats: Stats, uid: number | null): void {
  if (stats.isSymbolicLink()) throw new CacheRefusal(`${path} is a symbolic link`)
  if (!stats.isDirectory()) throw new CacheRefusal(`${path} is not a directory`)
  if (uid !== null && stats.uid !== uid) throw new CacheRefusal(`${path} is owned by another user`)
  if (stats.mode & 0o022) throw new CacheRefusal(`${path} is writable by group or others`)
}

/** Checks every ancestor of `home` that exists: a real directory, not writable by others unless sticky. */
function checkAncestorsEffect(
  home: string,
  uid: number | null
): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    for (
      let ancestor = dirname(home);
      ancestor !== dirname(ancestor);
      ancestor = dirname(ancestor)
    ) {
      const stats = yield* lstatOrNullEffect(ancestor)
      if (stats !== null) yield* hostSync(() => assertAncestor(ancestor, stats, uid))
    }
  })
}

function ensurePrivateDirectoryEffect(
  home: string,
  directory: string,
  { beforeCreate }: { beforeCreate?: (path: string) => void } = {}
): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    if (!isAbsolute(home) || !isAbsolute(directory))
      return yield* failWith(new CacheRefusal('cache home and directory must be absolute'))
    const inside = relative(home, directory)
    if (inside.startsWith('..') || isAbsolute(inside))
      return yield* failWith(new CacheRefusal(`${directory} is outside the cache home`))
    const uid = typeof process.getuid === 'function' ? process.getuid() : null

    // Existing ancestors are checked before anything is created. Missing ones are created with owner-only mode, and every
    // ancestor is checked again afterwards, so a component that appeared meanwhile is judged by what it is.
    yield* checkAncestorsEffect(home, uid)
    if ((yield* lstatOrNullEffect(home)) === null)
      yield* hostSync(() => mkdirSync(home, { recursive: true, mode: 0o700 }))
    yield* checkAncestorsEffect(home, uid)
    let current = home
    for (const part of ['', ...inside.split(sep).filter(Boolean)]) {
      if (part) current = join(current, part)
      let stats = yield* lstatOrNullEffect(current)
      if (stats === null) {
        if (beforeCreate) yield* hostSync(() => beforeCreate(current))
        const created = yield* Effect.result(hostSync(() => mkdirSync(current, { mode: 0o700 })))
        if (Result.isFailure(created)) {
          // Another run created it first. It is judged by what it is, not by which run made it.
          if ((created.failure.original as NodeJS.ErrnoException).code !== 'EEXIST')
            return yield* Effect.fail(created.failure)
        }
        stats = yield* lstatOrNullEffect(current)
        if (stats === null)
          return yield* failWith(new CacheRefusal(`${current} could not be created`))
      }
      const checkedStats = stats
      yield* hostSync(() => assertOwned(current, checkedStats, uid))
    }
    if ((yield* hostSync(() => realpathSync(directory))) !== directory)
      return yield* failWith(new CacheRefusal(`${directory} is not its own real path`))
  })
}

/**
 * Creates `directory` under `home`. Every ancestor of the home must be a real directory that is not writable by others
 * (sticky directories excepted); the home and everything below it must be real directories owned by the current user,
 * not writable by group or others; and the directory must be its own real path. Existing directories are never changed.
 *
 * Two runs that start at the same time can reach the same missing component. The one that creates it wins the race and
 * the other finds it there, so the loser of the race uses the directory the winner made and judges it by what it is.
 * `beforeCreate` is a test seam that runs after a component has been found missing and before it is created.
 */
export function ensurePrivateDirectory(
  home: string,
  directory: string,
  options: { beforeCreate?: (path: string) => void } = {}
): void {
  runHostSync(ensurePrivateDirectoryEffect(home, directory, options))
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Whether any process is still running in the process group `pgid`. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const newToken = (): string => `${process.pid}\n${randomUUID()}`
const parseToken = (content: string): LockToken | null => {
  const match = TOKEN.exec(content)
  return match ? { pid: Number(match[1]), uuid: match[2], text: content } : null
}

/** Publishes `content` at `path` only if nothing is there. The file is complete before it gets its name. */
function tryCreateEffect(
  path: string,
  content: string
): Effect.Effect<boolean, HostOperationFailure> {
  return Effect.gen(function* () {
    const staging = `${path}.${process.pid}.${randomUUID()}`
    yield* hostSync(() => writeFileSync(staging, content))
    return yield* hostSync(() => {
      try {
        linkSync(staging, path)
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
        throw error
      }
    }).pipe(Effect.ensuring(hostSync(() => rmSync(staging, { force: true })).pipe(Effect.orDie)))
  })
}

/** Replaces `path` with `content` atomically. Used only by the owner of a lock, for its own run record. */
function replaceEffect(path: string, content: string): Effect.Effect<void, HostOperationFailure> {
  return hostSync(() => {
    const staging = `${path}.${process.pid}.${randomUUID()}`
    writeFileSync(staging, content)
    renameSync(staging, path)
  })
}

/**
 * The content of a regular file, `null` when absent. A symbolic link or other non-file is refused, never followed.
 *
 * The check and the read are two operations, and the file can disappear between them: the owner of a lock removes it
 * when its run ends, and a reader that is looking at it then reads a file that is no longer there. That is the file
 * being absent, not a failure, so the read reports `null` and the caller waits for the lock again. The check is what
 * refuses a symbolic link before it is followed, so it stays in front of the read.
 */
function readRegularEffect(
  path: string,
  beforeRead?: (path: string) => void
): Effect.Effect<string | null, HostOperationFailure> {
  return Effect.gen(function* () {
    const stats = yield* lstatOrNullEffect(path)
    if (stats === null) return null
    if (!stats.isFile()) return yield* failWith(new LockRefused(`${path} is not a regular file`))
    if (beforeRead) yield* hostSync(() => beforeRead(path))
    return yield* hostSync(() => {
      try {
        return readFileSync(path, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
    })
  })
}

/**
 * Whether the lock's owner is gone. `live` = the owner process runs, or a process group it recorded is still running;
 * `dead` = neither; a malformed lock or run record is refused rather than judged.
 */
function ownerStateEffect(
  lock: string,
  content: string,
  hooks: LockHooks = {}
): Effect.Effect<{ state: 'live' | 'dead'; owner: LockToken }, HostOperationFailure> {
  return Effect.gen(function* () {
    const owner = parseToken(content)
    if (owner === null)
      return yield* failWith(new LockRefused(`${lock} is not a recognised lock record`))
    if (alive(owner.pid)) return { state: 'live', owner }
    const run = yield* readRegularEffect(`${lock}.run`, hooks.beforeRead)
    if (run === null) return { state: 'dead', owner }
    const record = parseToken(run)
    if (record === null)
      return yield* failWith(new LockRefused(`${lock}.run is not a recognised run record`))
    if (record.uuid !== owner.uuid) return { state: 'dead', owner }
    return { state: groupAlive(record.pid) ? 'live' : 'dead', owner }
  })
}

/**
 * Removes the dead lock `observed` while holding the reclaim mutex, after checking under the mutex that it still holds
 * the same bytes and is still dead. A held mutex is never broken: the caller waits, bounded by its timeout.
 */
function reclaimDeadEffect(
  lock: string,
  observed: string,
  owner: LockToken,
  hooks: LockHooks
): Effect.Effect<boolean, HostOperationFailure> {
  return Effect.gen(function* () {
    const mutex = `${lock}.reclaim`
    const mine = newToken()
    if (!(yield* tryCreateEffect(mutex, mine))) return false
    return yield* Effect.gen(function* () {
      if (hooks.reclaimLocked) yield* hostNative(() => hooks.reclaimLocked!())
      if ((yield* readRegularEffect(lock, hooks.beforeRead)) !== observed) return false
      if ((yield* ownerStateEffect(lock, observed, hooks)).state !== 'dead') return false
      // The stale lock still excludes every successor, so its run record is removed first: no successor can register
      // a new run record that this removal could then take away. The lock goes last.
      const run = yield* readRegularEffect(`${lock}.run`, hooks.beforeRead)
      if (run !== null && parseToken(run)?.uuid === owner.uuid)
        yield* hostSync(() => rmSync(`${lock}.run`, { force: true }))
      if (hooks.reclaimRunRemoved) yield* hostNative(() => hooks.reclaimRunRemoved!())
      yield* hostSync(() => rmSync(lock, { force: true }))
      return true
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          if ((yield* readRegularEffect(mutex, hooks.beforeRead)) === mine)
            yield* hostSync(() => rmSync(mutex, { force: true }))
        }).pipe(Effect.orDie)
      )
    )
  })
}

/**
 * Releases `lock` if it still holds this run's bytes and no process group recorded by this run is running. Otherwise the
 * lock is left in place: the next run finds its owner dead, sees the group still running, and waits. A malformed or foreign
 * file is left alone too.
 */
function releaseEffect(
  lock: string,
  run: string,
  mine: string,
  uuid: string,
  hooks: LockHooks = {}
): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    if ((yield* readRegularEffect(lock, hooks.beforeRead)) !== mine) return
    const record = parseToken((yield* readRegularEffect(run, hooks.beforeRead)) ?? '')
    if (record !== null && record.uuid === uuid && groupAlive(record.pid)) return
    if (record !== null && record.uuid === uuid) yield* hostSync(() => rmSync(run, { force: true }))
    yield* hostSync(() => rmSync(lock, { force: true }))
  }).pipe(
    Effect.catch((failure) =>
      failure.original instanceof LockRefused ? Effect.void : Effect.fail(failure)
    )
  )
}

function withLockProgramEffect<T>(
  directory: string,
  work: (register: Register) => Effect.Effect<T, HostOperationFailure>,
  { timeoutMs = LOCK_TIMEOUT_MS, pollMs = LOCK_POLL_MS, hooks = {} }: LockOptions = {}
): Effect.Effect<T, HostOperationFailure> {
  return Effect.gen(function* () {
    const lock = `${directory}.lock`
    const run = `${lock}.run`
    yield* hostSync(() => mkdirSync(dirname(directory), { recursive: true, mode: 0o700 }))
    const mine = newToken()
    // newToken() writes the form parseToken() reads, so the token is always understood.
    const { uuid } = parseToken(mine)!
    const deadline = Date.now() + timeoutMs
    let waiting = 'the owner is live'
    for (;;) {
      if (yield* tryCreateEffect(lock, mine)) break
      if (Date.now() >= deadline)
        return yield* failWith(
          new Error(`timed out waiting for the cache lock ${lock} (${waiting})`)
        )
      const observed = yield* readRegularEffect(lock, hooks.beforeRead)
      if (observed === null) continue
      const { state, owner } = yield* ownerStateEffect(lock, observed, hooks)
      if (state === 'dead') {
        if (hooks.staleObserved) yield* hostNative(() => hooks.staleObserved!())
        if (yield* reclaimDeadEffect(lock, observed, owner, hooks)) continue
        waiting = `the reclaim mutex ${lock}.reclaim is held`
      } else {
        waiting = `owner ${owner.pid} is live`
      }
      yield* Effect.sleep(pollMs)
    }
    // A run record present when a lock is newly acquired was left by something other than a clean release, and it may
    // describe a group that is still running. It is preserved, never overwritten, and nothing is run.
    const leftoverResult = yield* Effect.result(readRegularEffect(run, hooks.beforeRead))
    if (Result.isFailure(leftoverResult)) {
      if ((yield* readRegularEffect(lock, hooks.beforeRead)) === mine)
        yield* hostSync(() => rmSync(lock, { force: true }))
      return yield* Effect.fail(leftoverResult.failure)
    }
    if (leftoverResult.success !== null) {
      if ((yield* readRegularEffect(lock, hooks.beforeRead)) === mine)
        yield* hostSync(() => rmSync(lock, { force: true }))
      return yield* failWith(
        new LockRefused(`${run} is left from an earlier run; it is kept and nothing was run`)
      )
    }
    return yield* work((pid: number) => runHostSync(replaceEffect(run, `${pid}\n${uuid}`))).pipe(
      Effect.ensuring(releaseEffect(lock, run, mine, uuid, hooks).pipe(Effect.orDie))
    )
  })
}

/**
 * Runs `work(register)` while holding `<directory>.lock`. `register(pid)` records the process group the work started, so
 * that a later run does not reclaim the lock while that group still runs.
 *
 * Every wait is bounded by `timeoutMs`. Malformed, symlinked or foreign lock files raise `LockRefused` and are never deleted.
 * `hooks.staleObserved` runs after a dead owner was read and before the reclaim; `hooks.reclaimLocked` runs while a reclaimer
 * holds the reclaim mutex; `hooks.reclaimRunRemoved` runs after a stale run record is removed and before the stale lock is.
 * `hooks.beforeRead` runs after a lock or run record has been checked and before it is read, so a test can remove it in
 * that window and prove what the run does when the file it was reading is released. Tests use them to force interleavings.
 */
export function withLock<T>(
  directory: string,
  work: (register: Register) => T | Promise<T>,
  options: LockOptions = {}
): Promise<T> {
  return runHostEffect(
    withLockProgramEffect(
      directory,
      (register) => hostNative(() => Promise.resolve(work(register))),
      options
    )
  )
}

function runUnderLockEffect<T>({
  plan,
  replan,
  run,
}: {
  plan: SharedCachePlan
  replan: () => CachePlan
  run: (register: Register) => Effect.Effect<T, HostOperationFailure>
}): Effect.Effect<LockedOutcome<T>, HostOperationFailure> {
  return withLockProgramEffect(plan.directory, (register) =>
    Effect.gen(function* () {
      const current = yield* hostSync(() => replan())
      if (
        current.mode !== plan.mode ||
        !('directory' in current) ||
        current.directory !== plan.directory
      )
        return {
          replanned: true,
          reason: 'the checkout changed while waiting for the cache lock',
        } as LockedOutcome<T>
      const prepared = yield* Effect.result(
        ensurePrivateDirectoryEffect(current.cacheHome, current.directory)
      )
      if (Result.isFailure(prepared)) {
        return {
          replanned: true,
          reason: directoryCategory(prepared.failure.original),
        } as LockedOutcome<T>
      }
      return { replanned: false, value: yield* run(register) } as LockedOutcome<T>
    })
  )
}

/**
 * Runs `run(register)` for `plan` while holding its lock. Under the lock the checkout is planned again: if its commit,
 * its cleanliness or its cache directory no longer matches `plan`, nothing is launched and `{ replanned: true }` is
 * returned, so the caller can run without the shared directory.
 */
export function runUnderLock<T>({
  plan,
  replan,
  run,
}: {
  plan: SharedCachePlan
  replan: () => CachePlan
  run: (register: Register) => Promise<T>
}): Promise<LockedOutcome<T>> {
  return runHostEffect(
    runUnderLockEffect({
      plan,
      replan,
      run: (register) => hostNative(() => run(register)),
    })
  )
}

/** Argument parsing: an optional task name, then everything after `--` goes to `vp run` unchanged. */
export function parseArgs(argv: readonly string[]): { task: string; passthrough: string[] } {
  const separator = argv.indexOf('--')
  const head = separator === -1 ? argv : argv.slice(0, separator)
  const passthrough = separator === -1 ? [] : argv.slice(separator + 1)
  if (head.length > 1) throw new UsageError(`expected at most one task name, got ${head.join(' ')}`)
  const [task = DEFAULT_TASK] = head
  if (!/^[\w:.-]+$/.test(task)) throw new UsageError(`task name ${task} is not a plain task name`)
  return { task, passthrough }
}

/** The `vp run` arguments: `--cache` is added only when a shared cache is in use. */
export function vpRunArguments({
  task,
  passthrough,
  cacheEnabled,
}: {
  task: string
  passthrough: readonly string[]
  cacheEnabled: boolean
}): string[] {
  return ['run', ...(cacheEnabled ? ['--cache'] : []), task, ...passthrough]
}

/** Add one per-process Git config entry without replacing entries supplied by the caller. */
export function withGitExcludesFile(env: Environment, excludeFile: string): Environment {
  if (typeof excludeFile !== 'string' || excludeFile === '')
    throw new TypeError('the Git exclusion file must be a non-empty path')
  const count = env.GIT_CONFIG_COUNT === undefined ? 0 : Number(env.GIT_CONFIG_COUNT)
  if (!Number.isSafeInteger(count) || count < 0)
    throw new TypeError('GIT_CONFIG_COUNT must be a non-negative integer')
  return {
    ...env,
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: 'core.excludesFile',
    [`GIT_CONFIG_VALUE_${count}`]: excludeFile,
  }
}

function readVitePlusVersionEffect(root: string): Effect.Effect<string, HostOperationFailure> {
  const manifest = join(root, 'node_modules', 'vite-plus', 'package.json')
  return hostSync(() =>
    existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')).version : 'absent'
  )
}

export function readVitePlusVersion(root: string): string {
  return runHostSync(readVitePlusVersionEffect(root))
}

function runVpEffect({
  root,
  env,
  args,
  register,
}: {
  root: string
  env: Environment
  args: readonly string[]
  register?: Register
}): Effect.Effect<VpRun, HostOperationFailure> {
  return Effect.callback<VpRun, HostOperationFailure>((resume) => {
    let received: NodeJS.Signals | null = null
    let settled = false
    const signals: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM']
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(join(root, 'node_modules', '.bin', 'vp'), args, {
        cwd: root,
        env,
        stdio: 'inherit',
        detached: register !== undefined,
      })
      if (register && child.pid !== undefined) register(child.pid)
    } catch (error) {
      resume(failWith(error))
      return
    }
    const signalChild = (signal: NodeJS.Signals) => {
      try {
        if (register && child.pid !== undefined) process.kill(-child.pid, signal)
        else child.kill(signal)
      } catch {
        // the group has already exited
      }
    }
    const forward = (signal: NodeJS.Signals) => {
      received = signal
      signalChild(signal)
    }
    const detach = () => {
      for (const sig of signals) process.off(sig, forward)
    }
    for (const signal of signals) process.on(signal, forward)
    const onError = (error: Error) => {
      if (settled) return
      settled = true
      detach()
      resume(failWith(error))
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      detach()
      resume(Effect.succeed({ code, signal: received ?? signal }))
    }
    child.once('error', onError)
    child.once('exit', onExit)
    return Effect.callback<void>((done) => {
      detach()
      child.off('error', onError)
      child.off('exit', onExit)
      if (settled || child.exitCode !== null || child.signalCode !== null) {
        done(Effect.void)
        return
      }
      child.once('exit', () => done(Effect.void))
      child.once('error', () => done(Effect.void))
      signalChild(received ?? 'SIGTERM')
    })
  })
}

/**
 * Runs `vp`. With `register`, `vp` starts in its own process group, which is recorded through `register` so the lock
 * stays held while it runs, and signals go to the whole group. A signal that reaches the wrapper is reported even when
 * `vp` exits 0 after it.
 */
export function runVp(options: {
  root: string
  env: Environment
  args: readonly string[]
  register?: Register
}): Promise<VpRun> {
  return runHostEffect(runVpEffect(options))
}

export function exitCodeFor({
  code,
  signal,
}: {
  code: number | null
  signal: string | null
}): number {
  if (signal) return 128 + (signal === 'SIGINT' ? 2 : 15)
  return code ?? 1
}

function resolveRootEffect(): Effect.Effect<string, HostOperationFailure> {
  return hostSync(() => realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '../..')))
}

function mainEffect(
  argv: readonly string[],
  root?: string
): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    const resolvedRoot = root ?? (yield* resolveRootEffect())
    const { task, passthrough } = yield* hostSync(() => parseArgs(argv))
    const env: Environment = { ...process.env }
    const replan = () =>
      planCache({
        root: resolvedRoot,
        env,
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        vitePlusVersion: readVitePlusVersion(resolvedRoot),
        home: homedir(),
      })
    let plan = yield* hostSync(() => replan())
    if (plan.mode !== 'bypass') {
      const prepared = yield* Effect.result(
        ensurePrivateDirectoryEffect(plan.cacheHome, plan.directory)
      )
      if (Result.isFailure(prepared)) {
        console.warn(
          `vp-local-run: not using a shared cache: ${directoryCategory(prepared.failure.original)}`
        )
        plan = { mode: 'bypass', reason: 'cache directory refused' }
      }
    }
    const bypassArgs = vpRunArguments({ task, passthrough, cacheEnabled: false })
    const bypassEffect = (reason: string) =>
      Effect.gen(function* () {
        console.log(`vp-local-run: ${task}, no shared cache (${reason})`)
        const outcome = yield* runVpEffect({ root: resolvedRoot, env, args: bypassArgs })
        process.exitCode = exitCodeFor(outcome)
      })
    if (plan.mode === 'bypass') return yield* bypassEffect(plan.reason)

    const cachedEnv = { ...env, VITE_CACHE_PATH: plan.directory }
    const args = vpRunArguments({ task, passthrough, cacheEnabled: true })
    console.log(`vp-local-run: ${task}, ${plan.mode} cache (${plan.reason})`)
    const locked = yield* Effect.result(
      runUnderLockEffect({
        plan,
        replan,
        run: (register: Register) =>
          runVpEffect({ root: resolvedRoot, env: cachedEnv, args, register }),
      })
    )
    if (Result.isFailure(locked)) {
      if (!(locked.failure.original instanceof LockRefused))
        return yield* Effect.fail(locked.failure)
      console.warn(`vp-local-run: not using a shared cache: ${CATEGORY.lockRecord}`)
      return yield* bypassEffect('lock refused')
    }
    const outcome = locked.success
    if (outcome.replanned) {
      console.warn(`vp-local-run: ${outcome.reason}; running without the shared cache`)
      return yield* bypassEffect('checkout changed')
    }
    process.exitCode = exitCodeFor(outcome.value)
  })
}

/** The command: `argv` after the script name. `root` defaults to the checkout the script lives in. */
export function main(
  argv: readonly string[],
  root: string = runHostSync(resolveRootEffect())
): Promise<void> {
  return runHostEffect(mainEffect(argv, root))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runHostMain(
    mainEffect(process.argv.slice(2)).pipe(
      Effect.catch((failure) =>
        Effect.sync(() => {
          const error = failure instanceof HostOperationFailure ? failure.original : failure
          console.error(failureCategory(error))
          process.exitCode = 1
        })
      )
    )
  )
}
