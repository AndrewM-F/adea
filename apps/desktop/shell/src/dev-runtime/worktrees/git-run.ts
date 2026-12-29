// Bounded, argv-only git execution for the worktree service.
//
// Every invocation is an argv array (never shell text) with a fixed minimal
// environment: `LC_ALL=C` for parseable output, `GIT_TERMINAL_PROMPT=0` so a
// credential problem fails typed instead of hanging the pipeline, and
// `GIT_OPTIONAL_LOCKS=0` so read paths never take the index lock. Time and
// output budgets are enforced by the runner; the default child limits follow
// the Dev Runtime limits registry (60 seconds and 10 MiB per git child).
import { signalHostProcess, hostFile } from '../../flatpak-host'
import { accessSync, constants, statSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import {
  childEnvPath,
  envHome,
  envPath,
  envValue,
  executableCandidates,
  splitPathList,
  windowsSystemEnv,
} from '../../env-path'
import { WorktreeError, type WorktreeErrorCode } from './errors'

export type GitRunOptions = Readonly<{
  cwd?: string
  timeoutMs?: number
  maxOutputBytes?: number
  /** Map a non-zero exit to a typed error; return undefined to use the default mapping. */
  classify?: (result: { exitCode: number; stderr: string }) => WorktreeErrorCode | undefined
  signal?: AbortSignal
  /** Extra child environment merged over the fixed minimal environment:
   *  the non-interactive SSH transport for managed clones, or the
   *  workspace-connection additions for ONE credentialed network child
   *  (connections/transport-env.ts). Never set for local reads. */
  env?: Readonly<Record<string, string>>
  /** `bytes` keeps stdout as one character per byte (latin1), for output that goes back to git:
   *  UTF-8 decoding would replace the bytes of a file in another encoding. */
  stdout?: 'text' | 'bytes'
  /** What the child reads on stdin (a patch for `git apply`); nothing by default. */
  stdin?: Uint8Array
}>

export type GitRunResult = Readonly<{
  stdout: string
  stderr: string
  exitCode: number
}>

export const GIT_CHILD_TIMEOUT_MS = 60_000
/** A commit or a push runs the person's own hooks (a whole test suite, say) and can send gigabytes. */
export const GIT_HOOKED_TIMEOUT_MS = 10 * 60_000
const GIT_CHILD_MAX_OUTPUT_BYTES = 10 * 1024 * 1024
/** After a timeout/cancel SIGTERM, how long the runner waits before SIGKILL. */
const GIT_CHILD_TERM_GRACE_MS = 1_000
/** After the SIGKILL, how long the runner waits for the child to be reaped
 *  before it gives up and reports the exit as unconfirmed. */
const GIT_CHILD_KILL_GRACE_MS = 5_000
/** How often a kill re-checks that git's process group has emptied. */
const GIT_GROUP_POLL_MS = 10
/** POSIX runs each git child as its own process group so a kill reaches
 *  the helpers it spawned; Windows has no process groups to signal. */
const PROCESS_GROUPS = process.platform !== 'win32'

/** A git child the runner killed (timeout, cancellation, or output budget).
 *  `exited` is true only when the runner observed the child's exit after
 *  the SIGKILL, so callers may clean up what it was writing; false means the
 *  child may still be running and nothing it touched may be deleted. */
export class GitChildKilledError extends WorktreeError {
  constructor(
    code: WorktreeErrorCode,
    message: string,
    readonly exited: boolean
  ) {
    super(code, message)
    this.name = 'GitChildKilledError'
  }
}

/**
 * Where the person's own sign-ins live when not in the default place: the SSH agent's socket and the
 * config folders of git, gh and glab. Paths only; without them a push or `gh` that works in a
 * terminal is signed out here.
 */
const SIGN_IN_LOCATION_KEYS = [
  'SSH_AUTH_SOCK',
  'XDG_CONFIG_HOME',
  'GH_CONFIG_DIR',
  'GLAB_CONFIG_DIR',
]

export function gitChildEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  const agent = envValue(env, 'SSH_AUTH_SOCK', platform)
  // Folders the person moved: git reads its identity from the first (and `gh` its sign-in), and
  // signing a commit reads its keys from the second.
  const configHome = envValue(env, 'XDG_CONFIG_HOME', platform)
  const gnupgHome = envValue(env, 'GNUPGHOME', platform)
  return {
    // Windows needs its system variables (SystemRoot for sockets and TLS, USERPROFILE for git's
    // own config); POSIX gets none of them.
    ...windowsSystemEnv(env, platform),
    ...Object.fromEntries(
      SIGN_IN_LOCATION_KEYS.flatMap((name) => {
        const value = envValue(env, name, platform)
        return value ? [[name, value]] : []
      })
    ),
    PATH: childEnvPath(env, platform),
    HOME: envHome(env, platform) ?? '/',
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    // Where the person's SSH agent listens (a path, not key material): a push, a fetch or an
    // SSH-signed commit whose key only the agent holds fails without it.
    ...(agent ? { SSH_AUTH_SOCK: agent } : {}),
    ...(configHome ? { XDG_CONFIG_HOME: configHome } : {}),
    ...(gnupgHome ? { GNUPGHOME: gnupgHome } : {}),
  }
}

/**
 * A regular file this process may run. A `git` without its execute bit (a broken Homebrew keg) is
 * skipped as a shell skips it, so the next one on PATH runs instead of every spawn failing EACCES.
 * Windows has no execute bit: any regular file counts there.
 */
function isRunnableFile(path: string, platform: NodeJS.Platform): boolean {
  const file = hostFile(path)
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return false
  if (platform === 'win32') return true
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Resolve a CLI executable by name for a spawn from this GUI process. A
 *  Dock-launched app inherits launchd's minimal PATH
 *  (/usr/bin:/bin:/usr/sbin:/sbin), so user-installed CLIs — Homebrew's
 *  /opt/homebrew/bin above all — are invisible to a bare name even though a
 *  login shell finds them; the discovery layer's family resolver probes the
 *  same candidate directories for harness CLIs for exactly this reason. PATH
 *  is searched first so an explicit local override still wins, then the
 *  user-local bins, then Homebrew. Returns the absolute path, or null when no
 *  candidate exists — callers fall back to the bare name so the spawn ENOENT
 *  keeps its typed "not installed" classification. On Windows PATH is split
 *  on `;` and each name is tried with the PATHEXT extensions (`gh.exe`). */
export function resolveCliExecutable(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  isFile: (path: string) => boolean = (path) => isRunnableFile(path, platform)
): string | null {
  const home = envHome(env, platform)
  // A relative PATH entry would be looked up in the child's folder, which may be a repository.
  const { isAbsolute } = platform === 'win32' ? win32 : posix
  const pathDirs = splitPathList(envPath(env, platform), platform).filter((dir) => isAbsolute(dir))
  const candidateDirs =
    platform === 'win32'
      ? pathDirs
      : [
          ...pathDirs,
          ...(home ? [`${home}/.local/bin`, `${home}/bin`] : []),
          '/opt/homebrew/bin',
          '/usr/local/bin',
        ]
  for (const dir of candidateDirs) {
    for (const candidate of executableCandidates(dir, name, env, platform)) {
      try {
        if (isFile(candidate)) return candidate
      } catch {
        // An unreadable directory must not abort the search.
      }
    }
  }
  return null
}

/** Git for Windows' install folders, which a running app's PATH lacks right after an install. */
function windowsGitDirs(env: Readonly<Record<string, string | undefined>>): string[] {
  const dirs: string[] = []
  const programFiles = envValue(env, 'ProgramFiles', 'win32')
  const localAppData = envValue(env, 'LOCALAPPDATA', 'win32')
  if (programFiles) dirs.push(win32.join(programFiles, 'Git', 'cmd'))
  if (localAppData) dirs.push(win32.join(localAppData, 'Programs', 'Git', 'cmd'))
  return dirs
}

/**
 * The git every git child runs, and the one the Git prerequisite checks (#336 Q29: the check said
 * Ready from a folder the runner never looked in). PATH first, then the CLI folders
 * `resolveCliExecutable` knows, then on Windows Git for Windows' own folders. Null when none has
 * it: a run then fails as "not installed".
 */
export function resolveGitExecutable(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  isFile: (path: string) => boolean = (path) => isRunnableFile(path, platform)
): string | null {
  const found = resolveCliExecutable('git', env, platform, isFile)
  if (found || platform !== 'win32') return found
  for (const dir of windowsGitDirs(env))
    for (const candidate of executableCandidates(dir, 'git', env, platform)) {
      try {
        if (isFile(candidate)) return candidate
      } catch {
        // An unreadable folder must not abort the search.
      }
    }
  return null
}

/** The resolved git per PATH, so a busy status poll does not search the disk on every run. */
let gitExecutableCache: Readonly<{ key: string; path: string }> | undefined

function installedGit(): string | null {
  const key = `${envPath(process.env) ?? ''}\u0000${envHome(process.env) ?? ''}`
  if (gitExecutableCache?.key === key) return gitExecutableCache.path
  const path = resolveGitExecutable()
  // A missing git is looked for again next time: it may be installed while the app runs.
  if (!path) return null
  gitExecutableCache = { key, path }
  return path
}

/** The git to spawn; the bare name when there is none, so the spawn fails as not found. */
export function gitExecutable(): string {
  return installedGit() ?? 'git'
}

function classifyGitFailure(stderr: string): WorktreeErrorCode {
  const text = stderr.toLowerCase()
  if (text.includes('not a git repository')) return 'not_git_repo'
  if (
    text.includes('authentication failed') ||
    text.includes('could not read username') ||
    text.includes('permission denied (publickey') ||
    text.includes('terminal prompts disabled') ||
    (text.includes('403') && text.includes('git-receive-pack'))
  ) {
    return 'auth_required'
  }
  if (
    text.includes('could not resolve host') ||
    text.includes('failed to connect') ||
    text.includes('connection timed out') ||
    text.includes('connection refused') ||
    text.includes('ssl')
  ) {
    return 'remote_unavailable'
  }
  if (
    text.includes('bad revision') ||
    text.includes('unknown revision') ||
    text.includes('ambiguous argument')
  ) {
    return 'base_not_found'
  }
  return 'invalid_state'
}

// NUL can appear in neither a path nor a Git ref, so field boundaries stay
// unambiguous when splitting NUL-delimited machine output.
export const GIT_FIELD_SEPARATOR = '\u0000'

/** Bun reports a missing working folder as `ENOENT … posix_spawn '/usr/bin/git'`, which reads as a
 *  missing git. Name the folder instead: a person moved or deleted it. */
function spawnFailure(error: unknown, cwd: string | undefined): unknown {
  if (cwd === undefined || statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return error
  return new WorktreeError('not_found', `Project folder is missing: ${cwd}`)
}

/** Run one bounded git child process. stdout/stderr are decoded as UTF-8 with
 *  replacement (git output is treated as machine text, never shell input). */
export async function runGit(
  args: readonly string[],
  options: GitRunOptions = {}
): Promise<GitRunResult> {
  const timeoutMs = options.timeoutMs ?? GIT_CHILD_TIMEOUT_MS
  const maxOutputBytes = options.maxOutputBytes ?? GIT_CHILD_MAX_OUTPUT_BYTES
  const executable = installedGit()
  if (!executable)
    throw new WorktreeError('unavailable', 'Git is not installed. Install Git, then try again')
  const spawnGit = () =>
    Bun.spawn([executable, ...args], {
      cwd: options.cwd,
      env: options.env ? { ...gitChildEnv(), ...options.env } : gitChildEnv(),
      stdin: options.stdin ?? 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      // Its own process group, so a kill reaches the helpers git spawns
      // (upload-pack, index-pack, remote helpers) and not just git itself.
      detached: PROCESS_GROUPS,
    })
  let proc: ReturnType<typeof spawnGit>
  try {
    proc = spawnGit()
  } catch (error) {
    throw spawnFailure(error, options.cwd)
  }

  /** Stop the child and wait (bounded) until it is reaped, so a caller never
   *  cleans up files a still-running child is writing. SIGTERM first — git
   *  then stops its own helpers (upload-pack, index-pack, remote helpers) —
   *  and SIGKILL if it has not exited within the term grace. The first kill
   *  wins; once killing, the run settles only with the kill's typed error. */
  let killing: Promise<never> | undefined
  function killAndReap(code: WorktreeErrorCode, message: string): Promise<never> {
    killing ??= (async (): Promise<never> => {
      /** Whether any process of the child's group is still running. A helper
       *  that outlives git can still write into the directory the caller is
       *  about to clean up (and recreate it), so the exit only counts once
       *  the whole group is gone. */
      const groupAlive = (): boolean => {
        if (!PROCESS_GROUPS) return false
        try {
          signalHostProcess(-proc.pid, 0)
          return true
        } catch (error) {
          return (error as NodeJS.ErrnoException).code !== 'ESRCH'
        }
      }
      const exitedWithin = async (ms: number): Promise<boolean> => {
        const deadline = Date.now() + ms
        let timer: ReturnType<typeof setTimeout> | undefined
        const exited = await Promise.race([
          proc.exited.then(() => true),
          new Promise<boolean>((resolveGrace) => {
            timer = setTimeout(() => resolveGrace(false), ms)
            timer.unref?.()
          }),
        ])
        if (timer) clearTimeout(timer)
        if (!exited) return false
        while (groupAlive()) {
          if (Date.now() >= deadline) return false
          await Bun.sleep(GIT_GROUP_POLL_MS)
        }
        return true
      }
      const signal = (name: 'SIGTERM' | 'SIGKILL') => {
        if (PROCESS_GROUPS) {
          try {
            signalHostProcess(-proc.pid, name)
            return
          } catch {
            // The group is gone; fall through for git itself.
          }
        }
        try {
          proc.kill(name)
        } catch {
          // Already exited.
        }
      }
      signal('SIGTERM')
      let exited = await exitedWithin(GIT_CHILD_TERM_GRACE_MS)
      if (!exited) {
        signal('SIGKILL')
        exited = await exitedWithin(GIT_CHILD_KILL_GRACE_MS)
      }
      throw new GitChildKilledError(code, message, exited)
    })()
    return killing
  }

  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      killAndReap('cancelled', 'git operation was cancelled').catch(reject)
    }
    if (options.signal?.aborted) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
  })

  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => {
      killAndReap('timeout', `git ${args[0]} exceeded ${timeoutMs}ms`).catch(reject)
    }, timeoutMs)
    timer.unref?.()
    timeoutTimer = timer
  })

  async function readCapped(
    stream: ReadableStream<Uint8Array>,
    what: string,
    bytes = false
  ): Promise<string> {
    const decoder = new TextDecoder('utf-8', { fatal: false })
    let total = 0
    let text = ''
    for await (const chunk of stream) {
      total += chunk.byteLength
      if (total > maxOutputBytes)
        return killAndReap('limit_exceeded', `git ${args[0]} ${what} exceeded output budget`)
      text += bytes
        ? Buffer.from(chunk).toString('latin1')
        : decoder.decode(chunk, { stream: true })
    }
    text += decoder.decode()
    return text
  }

  const work = (async (): Promise<GitRunResult> => {
    const [stdout, stderr, exitCode] = await Promise.all([
      readCapped(proc.stdout, 'stdout', options.stdout === 'bytes'),
      readCapped(proc.stderr, 'stderr'),
      proc.exited,
    ])
    // A child we killed exits too: report the kill, never its exit status.
    if (killing) return killing
    return { stdout, stderr, exitCode }
  })()

  try {
    return await Promise.race([work, aborted, timeout])
  } finally {
    // A finished run must never be killed later by its own budget timer.
    if (timeoutTimer) clearTimeout(timeoutTimer)
    if (onAbort) options.signal?.removeEventListener('abort', onAbort)
  }
}

/** Run one git child process and throw a typed error on a non-zero exit. */
export async function runGitChecked(
  args: readonly string[],
  options: GitRunOptions = {}
): Promise<GitRunResult> {
  const result = await runGit(args, options)
  if (result.exitCode !== 0) {
    const code = options.classify?.({ exitCode: result.exitCode, stderr: result.stderr })
    throw new WorktreeError(code ?? classifyGitFailure(result.stderr), trimmed(result.stderr))
  }
  return result
}

/** `rev-parse` style single-value output. */
export async function gitRevParse(repoPath: string, ref: string): Promise<string> {
  const result = await runGitChecked(['rev-parse', '--verify', '--end-of-options', ref], {
    cwd: repoPath,
  })
  return result.stdout.trim()
}

function trimmed(text: string): string {
  return text.trim().length > 0 ? text.trim().slice(0, 2048) : 'git exited non-zero'
}
