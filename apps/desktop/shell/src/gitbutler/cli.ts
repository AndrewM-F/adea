// Argv-only calls to the user's own GitButler CLI (`but`). Adea never bundles `but` (FSL licence):
// it runs whichever binary detect.ts found. Every call is a bounded spawn with no shell, and every
// JSON reply is decoded strictly against the shapes captured from `but` 0.23.2
// (./fixtures/but-0.23.2-*.json); a shape change is a typed `but_bad_json` error, never a guess.
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { withTelemetryOptOut } from '../telemetry-opt-out'

const BUT_CALL_TIMEOUT_MS = 30_000

export type ButCliErrorCode =
  | 'but_not_found'
  | 'but_failed'
  | 'but_timeout'
  | 'but_bad_json'
  | 'but_not_a_repo'
  | 'but_invalid_argument'

export class ButCliError extends Error {
  constructor(
    readonly code: ButCliErrorCode,
    message: string,
    readonly stderr = ''
  ) {
    super(message)
    this.name = 'ButCliError'
  }
}

/** The files of `paths` a refused commit names: each stands on its own indented line of the error.
 *  0.23.2 commits nothing when one file builds on another branch's lines. */
export function refusedPaths(error: unknown, paths: readonly string[]): string[] {
  if (!(error instanceof ButCliError)) return []
  const named = new Set(error.stderr.split('\n'))
  return paths.filter((path) => named.has(`  ${path}`))
}

type ButRunResult = Readonly<{ exitCode: number; stdout: string; stderr: string }>
export type ButRun = (
  binary: string,
  args: readonly string[],
  options: Readonly<{ cwd: string; timeoutMs: number; env?: Record<string, string | undefined> }>
) => Promise<ButRunResult>

const MAX_OUTPUT = 4 * 1024 * 1024

/** Bounded, shell-free spawn. Rejects with `but_not_found` / `but_timeout`. */
const runBut: ButRun = (binary, args, options) =>
  new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(binary, [...args], {
        cwd: options.cwd,
        env: withTelemetryOptOut({ ...process.env, ...options.env, NO_COLOR: '1' }),
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      })
    } catch (error) {
      reject(new ButCliError('but_not_found', `could not start ${binary}: ${String(error)}`))
      return
    }
    let stdout = ''
    let stderr = ''
    // Decoded by the stream: a character can be split between two chunks of a long reply.
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk
    })
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < 65_536) stderr += chunk
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new ButCliError('but_timeout', `but ${args[0] ?? ''} took too long`))
    }, options.timeoutMs)
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      reject(
        new ButCliError(
          error.code === 'ENOENT' ? 'but_not_found' : 'but_failed',
          `could not run ${binary}: ${error.message}`
        )
      )
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ exitCode: code ?? -1, stdout, stderr })
    })
  })

// --- strict decoding -------------------------------------------------------------------------

type Json = Record<string, unknown>
const bad = (path: string, expected: string): never => {
  throw new ButCliError(
    'but_bad_json',
    `but returned unexpected JSON at ${path}: expected ${expected}`
  )
}
const obj = (value: unknown, path: string): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : bad(path, 'object')
const arr = (value: unknown, path: string): unknown[] =>
  Array.isArray(value) ? value : bad(path, 'array')
const str = (value: unknown, path: string): string =>
  typeof value === 'string' ? value : bad(path, 'string')
const bool = (value: unknown, path: string): boolean =>
  typeof value === 'boolean' ? value : bad(path, 'boolean')
const optBool = (value: unknown, path: string): boolean | null =>
  value === null || value === undefined ? null : bool(value, path)
const num = (value: unknown, path: string): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : bad(path, 'number')

type ButChangeType = 'added' | 'modified' | 'removed' | 'renamed'
type ButFileChange = Readonly<{ cliId: string; filePath: string; changeType: ButChangeType }>
type ButCommit = Readonly<{
  cliId: string
  changeId: string | null
  commitId: string
  createdAt: string
  message: string
  authorName: string
  authorEmail: string
  conflicted: boolean | null
}>
type ButBranch = Readonly<{
  cliId: string
  name: string
  commits: readonly ButCommit[]
  upstreamCommits: readonly ButCommit[]
  branchStatus: string
}>
type ButStack = Readonly<{
  cliId: string
  assignedChanges: readonly ButFileChange[]
  branches: readonly ButBranch[]
}>
export type ButStatus = Readonly<{
  uncommittedChanges: readonly ButFileChange[]
  stacks: readonly ButStack[]
  mergeBase: ButCommit
  upstreamBehind: number
}>

const CHANGE_TYPES = new Set<ButChangeType>(['added', 'modified', 'removed', 'renamed'])

function decodeChange(value: unknown, path: string): ButFileChange {
  const o = obj(value, path)
  const changeType = str(o.changeType, `${path}.changeType`)
  if (!CHANGE_TYPES.has(changeType as ButChangeType))
    bad(`${path}.changeType`, 'a known change type')
  return {
    cliId: str(o.cliId, `${path}.cliId`),
    filePath: str(o.filePath, `${path}.filePath`),
    changeType: changeType as ButChangeType,
  }
}

function decodeCommit(value: unknown, path: string): ButCommit {
  const o = obj(value, path)
  return {
    cliId: str(o.cliId, `${path}.cliId`),
    changeId:
      o.changeId === undefined || o.changeId === null ? null : str(o.changeId, `${path}.changeId`),
    commitId: str(o.commitId, `${path}.commitId`),
    createdAt: str(o.createdAt, `${path}.createdAt`),
    message: str(o.message, `${path}.message`),
    authorName: str(o.authorName, `${path}.authorName`),
    authorEmail: str(o.authorEmail, `${path}.authorEmail`),
    conflicted: optBool(o.conflicted, `${path}.conflicted`),
  }
}

function decodeBranch(value: unknown, path: string): ButBranch {
  const o = obj(value, path)
  return {
    cliId: str(o.cliId, `${path}.cliId`),
    name: str(o.name, `${path}.name`),
    commits: arr(o.commits, `${path}.commits`).map((c, i) =>
      decodeCommit(c, `${path}.commits[${i}]`)
    ),
    upstreamCommits: arr(o.upstreamCommits, `${path}.upstreamCommits`).map((c, i) =>
      decodeCommit(c, `${path}.upstreamCommits[${i}]`)
    ),
    branchStatus: str(o.branchStatus, `${path}.branchStatus`),
  }
}

export function decodeButStatus(value: unknown): ButStatus {
  const o = obj(value, 'status')
  const upstream = obj(o.upstreamState, 'status.upstreamState')
  return {
    uncommittedChanges: arr(o.uncommittedChanges, 'status.uncommittedChanges').map((c, i) =>
      decodeChange(c, `status.uncommittedChanges[${i}]`)
    ),
    stacks: arr(o.stacks, 'status.stacks').map((s, i) => {
      const so = obj(s, `status.stacks[${i}]`)
      return {
        cliId: str(so.cliId, `status.stacks[${i}].cliId`),
        assignedChanges: arr(so.assignedChanges, `status.stacks[${i}].assignedChanges`).map(
          (c, j) => decodeChange(c, `status.stacks[${i}].assignedChanges[${j}]`)
        ),
        branches: arr(so.branches, `status.stacks[${i}].branches`).map((b, j) =>
          decodeBranch(b, `status.stacks[${i}].branches[${j}]`)
        ),
      }
    }),
    mergeBase: decodeCommit(o.mergeBase, 'status.mergeBase'),
    upstreamBehind: num(upstream.behind, 'status.upstreamState.behind'),
  }
}

export type ButCommitResult = Readonly<{
  commitId: string
  changeId: string | null
  branch: string
}>
/**
 * `branch` names the branch only when the commit created it. Otherwise 0.23.2 leaves it out and
 * 0.23.6 sends null, and it is the one we asked for.
 */
export function decodeButCommitResult(value: unknown, requestedBranch: string): ButCommitResult {
  const o = obj(value, 'commit')
  return {
    commitId: str(o.commitId, 'commit.commitId'),
    changeId:
      o.changeId === undefined || o.changeId === null ? null : str(o.changeId, 'commit.changeId'),
    branch:
      o.branch === undefined || o.branch === null
        ? requestedBranch
        : str(o.branch, 'commit.branch'),
  }
}

function decodeButBranchNew(value: unknown): Readonly<{ branch: string }> {
  return { branch: str(obj(value, 'branchNew').branch, 'branchNew.branch') }
}

export type ButAppliedHead = Readonly<{
  name: string
  lastCommitAt: number | null
  mergesCleanly: boolean | null
}>
export function decodeButBranchList(
  value: unknown
): Readonly<{ applied: readonly ButAppliedHead[] }> {
  const o = obj(value, 'branchList')
  const applied: ButAppliedHead[] = []
  arr(o.appliedStacks, 'branchList.appliedStacks').forEach((s, i) => {
    arr(
      obj(s, `branchList.appliedStacks[${i}]`).heads,
      `branchList.appliedStacks[${i}].heads`
    ).forEach((h, j) => {
      const p = `branchList.appliedStacks[${i}].heads[${j}]`
      const head = obj(h, p)
      applied.push({
        name: str(head.name, `${p}.name`),
        lastCommitAt:
          head.lastCommitAt === null ? null : num(head.lastCommitAt, `${p}.lastCommitAt`),
        mergesCleanly: optBool(head.mergesCleanly, `${p}.mergesCleanly`),
      })
    })
  })
  return { applied }
}

/** `but 0.23.2` → `0.23.2`. */
export function parseButVersion(output: string): string {
  const match = /^but (\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\s*$/m.exec(output.trim())
  if (!match?.[1])
    throw new ButCliError('but_bad_json', `unrecognised version output: ${output.slice(0, 80)}`)
  return match[1]
}

const versionParts = (v: string) =>
  v
    .split(/[-+]/)[0]!
    .split('.')
    .map((p) => Number.parseInt(p, 10) || 0)

/** -1 / 0 / 1 for dotted numeric versions; pre-release suffixes are ignored. */
export function compareVersions(left: string, right: string): number {
  const parts = versionParts
  const a = parts(left)
  const b = parts(right)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (d !== 0) return d < 0 ? -1 : 1
  }
  return 0
}

// --- client ------------------------------------------------------------------------------------

/** Branch names Adea passes to `but`: git-ref-safe, never an option. */
const BRANCH_NAME = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,200}(?<![./])$/

function assertBranchName(name: string): string {
  if (!BRANCH_NAME.test(name) || name.endsWith('.lock'))
    throw new ButCliError('but_invalid_argument', `invalid branch name: ${name}`)
  return name
}

/** A repo-relative path Adea passes after `--`: never absolute, never escaping, never an option. */
function safePath(path: string): string {
  if (
    path.length === 0 ||
    path.startsWith('-') ||
    path.startsWith('/') ||
    path.split('/').includes('..')
  )
    throw new ButCliError('but_invalid_argument', `invalid repo-relative path: ${path}`)
  return path
}

export type ButCli = Readonly<{
  binary: string
  version(): Promise<string>
  status(repo: string): Promise<ButStatus>
  branchList(repo: string): Promise<Readonly<{ applied: readonly ButAppliedHead[] }>>
  branchNew(repo: string, name: string): Promise<Readonly<{ branch: string }>>
  /** Commits exactly `paths` (repo-relative) to `branch`, creating it when missing. */
  commit(
    repo: string,
    branch: string,
    message: string,
    paths: readonly string[]
  ): Promise<ButCommitResult>
  /** Opens the GitButler app on `repo` (`but gui <repo>`). */
  openGui(repo: string): Promise<void>
  /**
   * Turns GitButler's usage metrics off (`but config metrics disable`). The setting lives in
   * GitButler's own settings file, so it also applies to the GitButler app. Adea calls this only
   * after the person picks Turn off (#319).
   */
  disableMetrics(): Promise<void>
}>

export function createButCli(
  input: Readonly<{
    binary: string
    run?: ButRun
    timeoutMs?: number
    /** Extra environment for every call (tests point `HOME` at a scratch folder so `but` keeps
     *  its project storage out of the user's GitButler app). */
    env?: Record<string, string | undefined>
  }>
): ButCli {
  const run = input.run ?? runBut
  const timeoutMs = input.timeoutMs ?? BUT_CALL_TIMEOUT_MS

  async function call(cwd: string, args: readonly string[]): Promise<string> {
    const result = await run(input.binary, args, {
      cwd,
      timeoutMs,
      ...(input.env ? { env: input.env } : {}),
    })
    if (result.exitCode !== 0) {
      const stderr = result.stderr.trim()
      if (/No git repository found/i.test(stderr))
        throw new ButCliError('but_not_a_repo', `${cwd} is not a git repository`, stderr)
      throw new ButCliError('but_failed', `but ${args[0]} failed (exit ${result.exitCode})`, stderr)
    }
    return result.stdout
  }

  async function json(cwd: string, args: readonly string[]): Promise<unknown> {
    // `--json` is global and goes first, so it never lands after a `--` path separator.
    const out = await call(cwd, ['--json', ...args])
    try {
      return JSON.parse(out) as unknown
    } catch {
      throw new ButCliError('but_bad_json', `but ${args[0]} did not return JSON`)
    }
  }

  return {
    binary: input.binary,
    version: async () => parseButVersion(await call(process.cwd(), ['--version'])),
    status: async (repo) => decodeButStatus(await json(repo, ['status'])),
    branchList: async (repo) => decodeButBranchList(await json(repo, ['branch', 'list'])),
    branchNew: async (repo, name) =>
      decodeButBranchNew(await json(repo, ['branch', 'new', assertBranchName(name)])),
    commit: async (repo, branch, message, paths) => {
      if (paths.length === 0) throw new ButCliError('but_invalid_argument', 'nothing to commit')
      const files = paths.map(safePath)
      return decodeButCommitResult(
        await json(repo, ['commit', '-b', assertBranchName(branch), '-m', message, '--', ...files]),
        branch
      )
    },
    openGui: async (repo) => {
      await call(repo, ['gui', repo])
    },
    disableMetrics: async () => {
      // Needs no repository; the home folder keeps it out of any project.
      await call(homedir(), ['config', 'metrics', 'disable'])
    },
  }
}
